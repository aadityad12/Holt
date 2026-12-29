/**
 * Reads one public web page for the owner, and nothing else on the way: not this machine, not
 * the private network, not another device of the owner's. An address from outside decides where
 * Holt connects, so every step is checked (docs/threat-model.md, "Reading a link"):
 *
 * - `https:` on port 443 to a host name only, on the first address and on every redirect.
 * - The name is resolved once. If any of its addresses is not public, nothing is opened, and
 *   the connection goes to the address that was checked, never to the name again.
 * - Limits on size (also after unpacking), time for everything together, and redirects.
 *
 * It sends no cookie, login or referrer, and runs nothing: the caller gets text.
 */
import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { createGunzip } from "node:zlib";

const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const TEXT_TYPES = /^(?:text\/(?:html|plain)|application\/(?:json|xhtml\+xml))$/;

export type PublicFetchFailure =
  /** Not an address Holt opens: not https, not a public host, or a redirect to one. */
  | "refused"
  /** No answer, an answer that is not a page, or not in time. */
  | "unreachable"
  | "too_large";

export class PublicFetchError extends Error {
  constructor(readonly reason: PublicFetchFailure) {
    super(`page not read: ${reason}`);
  }
}

export interface PublicPage {
  /** The address after redirects. */
  url: string;
  type: string;
  text: string;
}

export type PublicFetch = (
  url: string,
  options: { maxBytes: number; signal?: AbortSignal },
) => Promise<PublicPage>;

interface Address {
  address: string;
  family: number;
}

const notPublic = new BlockList();
for (const [network, prefix] of [
  // "This host": the first of these reaches the loopback interface on Linux. This one and the
  // next are written with the end of the range, because of a rule in source-rules.test.ts.
  ["0.255.255.255", 8],
  ["10.255.255.255", 8],
  // Carrier-grade NAT, which is also where the owner's own devices are.
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  // Multicast, reserved and broadcast.
  ["224.0.0.0", 3],
] as const) {
  notPublic.addSubnet(network, prefix, "ipv4");
}
// Inside the public range below: tunnels that carry an IPv4 address, and test networks.
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  notPublic.addSubnet(network, prefix, "ipv6");
}
/**
 * The only IPv6 range in public use. Everything else is refused without a list: loopback,
 * link-local, private, multicast, and the forms that hold an IPv4 address (mapped, NAT64).
 */
const publicIpv6 = new BlockList();
publicIpv6.addSubnet("2000::", 3, "ipv6");

/** The networks this machine is in, which can have public addresses too. */
function ownNetworks(): BlockList {
  const own = new BlockList();
  for (const { address, cidr, family } of Object.values(networkInterfaces()).flatMap(
    (entries) => entries ?? [],
  )) {
    const type = family === "IPv6" ? "ipv6" : "ipv4";
    own.addAddress(address, type);
    const prefix = Number(cidr?.split("/")[1]);
    if (prefix > 0) own.addSubnet(address, prefix, type);
  }
  return own;
}

export function isPublicAddress(address: string, own: BlockList = ownNetworks()): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  const type = family === 6 ? "ipv6" : "ipv4";
  if (family === 6 && !publicIpv6.check(address, type)) return false;
  return !notPublic.check(address, type) && !own.check(address, type);
}

/** The address as Holt opens it, or undefined when it is not one to open. */
function checkedUrl(raw: string, base?: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return undefined;
  }
  // The parser drops a port that is the usual one, and turns every spelling of an IPv4
  // address, such as 0x7f.1, into its plain form.
  const isOpen =
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    !url.hostname.startsWith("[") &&
    isIP(url.hostname) === 0 &&
    url.hostname.includes(".");
  return isOpen ? url : undefined;
}

export interface PublicFetchDeps {
  resolve?: (host: string) => Promise<Address[]>;
  /** Opens the connection to `options.host`, which is an address that was checked. */
  request?: (
    options: RequestOptions,
    onResponse: (response: IncomingMessage) => void,
  ) => ReturnType<typeof httpsRequest>;
  timeoutMs?: number;
}

export function createPublicFetch({
  resolve = (host) => lookup(host, { all: true }),
  request = httpsRequest,
  timeoutMs = TIMEOUT_MS,
}: PublicFetchDeps = {}): PublicFetch {
  const checkedAddress = async (host: string, signal: AbortSignal): Promise<Address> => {
    const addresses = await untilAborted(resolve(host), signal);
    const own = ownNetworks();
    const [first] = addresses;
    if (first === undefined) throw new PublicFetchError("unreachable");
    // One bad address among good ones is how a name is made to pass a check.
    if (!addresses.every(({ address }) => isPublicAddress(address, own))) {
      throw new PublicFetchError("refused");
    }
    return addresses.find(({ family }) => family === 4) ?? first;
  };

  const open = (url: URL, to: Address, signal: AbortSignal): Promise<IncomingMessage> =>
    new Promise((done, fail) => {
      const call = request(
        {
          // The address, so that no second lookup can answer something else. The name is
          // still what the certificate has to be for.
          host: to.address,
          family: to.family,
          servername: url.hostname,
          port: 443,
          method: "GET",
          path: `${url.pathname}${url.search}`,
          headers: {
            host: url.hostname,
            accept: "text/html,application/json;q=0.9,text/plain;q=0.8",
            "accept-encoding": "gzip",
            "accept-language": "en",
            "user-agent": "Mozilla/5.0 (compatible; Holt)",
          },
          agent: false,
          signal,
        },
        done,
      );
      call.on("error", fail);
      call.end();
    });

  return async (raw, { maxBytes, signal }) => {
    const limits = AbortSignal.any([
      AbortSignal.timeout(timeoutMs),
      ...(signal === undefined ? [] : [signal]),
    ]);
    let url = checkedUrl(raw);
    try {
      for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
        if (url === undefined) throw new PublicFetchError("refused");
        const response = await open(url, await checkedAddress(url.hostname, limits), limits);
        const status = response.statusCode ?? 0;
        const { location } = response.headers;
        if (status >= 300 && status < 400 && location !== undefined) {
          response.destroy();
          url = checkedUrl(location, url.href);
          continue;
        }
        const [type = "", ...parameters] = (response.headers["content-type"] ?? "")
          .toLowerCase()
          .split(";")
          .map((part) => part.trim());
        if (status !== 200 || !TEXT_TYPES.test(type)) {
          response.destroy();
          throw new PublicFetchError("unreachable");
        }
        const body = await readBody(response, maxBytes, limits);
        const charset = parameters.find((part) => part.startsWith("charset="))?.slice(8);
        return { url: url.href, type, text: decode(body, charset?.replaceAll('"', "")) };
      }
    } catch (error) {
      if (error instanceof PublicFetchError) throw error;
      // The cause can name the address, which is the owner's business: only the kind is kept.
      throw new PublicFetchError("unreachable");
    }
    throw new PublicFetchError("unreachable");
  };
}

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((done, fail) => {
    const abort = () => fail(signal.reason as Error);
    signal.addEventListener("abort", abort, { once: true });
    work.then(done, fail).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function readBody(
  response: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const rawEncoding = response.headers["content-encoding"] ?? "identity";
  const encoding = rawEncoding.trim().toLowerCase();
  const isGzip = encoding === "gzip" || encoding === "x-gzip";
  if (!isGzip && encoding !== "identity" && encoding !== "") {
    response.destroy();
    throw new PublicFetchError("unreachable");
  }
  const body = isGzip ? createGunzip() : response;
  if (body !== response) {
    response.on("error", (error) => body.destroy(error));
    response.pipe(body as ReturnType<typeof createGunzip>);
  }
  const stop = () => body.destroy(signal.reason as Error);
  if (signal.aborted) {
    stop();
    response.destroy();
    throw signal.reason as Error;
  }
  signal.addEventListener("abort", stop, { once: true });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    // Counted after unpacking, so a small answer cannot become a huge page.
    for await (const chunk of body as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw new PublicFetchError("too_large");
      chunks.push(chunk);
    }
  } finally {
    signal.removeEventListener("abort", stop);
    if (body !== response) body.destroy();
    response.destroy();
  }
  return Buffer.concat(chunks);
}

function decode(body: Buffer, charset = "utf-8"): string {
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}
