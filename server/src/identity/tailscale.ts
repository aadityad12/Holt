import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import type { IdentityCheck, IdentityRefusal, IdentityVerdict } from "./identity.js";

/**
 * The owner identity check for Holt behind `tailscale serve`. This is the only
 * file in server/src that knows about Tailscale (see docs/operations.md,
 * "Sign-in").
 *
 * `tailscale serve` proxies each HTTPS request on the tailnet to the web
 * socket and sets `X-Forwarded-For` to the address of the node that sent it.
 * That header is trusted only because nothing but tailscaled can connect to
 * the socket (mode 0600, owned by holt; tailscaled runs as root). The check
 * then asks tailscaled's LocalAPI who that node belongs to:
 *
 *   GET /localapi/v0/whois?addr=<ip>:0   (port 0: look the node up by address)
 *   GET /localapi/v0/status?peers=false  (this box's own addresses)
 *
 * A request is allowed only when:
 *   - `X-Forwarded-For` holds exactly one IP address (one header line, no
 *     list, no port, no zone, nothing else), because tailscale serve sets it
 *     to exactly one;
 *   - that address is not one of this box's own tailnet addresses (a local
 *     process calling the box's own tailnet name would otherwise reach the
 *     server as the owner), and whois does not name this box's own node;
 *   - whois knows the node, it is not tagged, it has a user, and it is not a
 *     subnet router or exit node (a non-empty `PrimaryRoutes`, or `AllowedIPs`
 *     beyond its own `Addresses`, which a backup router has), because such a
 *     node can forward traffic of other LAN hosts under its own tailnet
 *     address, so the owner's login would vouch for hosts that are not the
 *     owner's devices (tag them; see docs/operations.md);
 *   - the user's login equals `owner.tailscale_login`, compared without
 *     regard to letter case. An empty configured login refuses everyone.
 *
 * The `Tailscale-User-Login`, `Tailscale-User-Name` and
 * `Tailscale-User-Profile-Pic` headers are never read: a client can send them.
 *
 * Every failure (a timeout, a refused connection, a response cut short, an
 * unexpected status, a body that is not JSON, too big or not shaped as
 * expected) refuses the request. Whois answers (also "no
 * such node") are cached for at most WHOIS_CACHE_MS, in a cache of at most
 * WHOIS_CACHE_MAX entries; failures are not cached. The box's own addresses are
 * cached for the same time.
 */

export const DEFAULT_LOCALAPI_SOCKET = "/var/run/tailscale/tailscaled.sock";

/** The Host header the LocalAPI requires (it refuses other hosts). */
export const LOCALAPI_HOST = "local-tailscaled.sock";

/** How long a whois answer or the own-node addresses may be reused. */
export const WHOIS_CACHE_MS = 30_000;
/** The most whois answers kept. The oldest is dropped first. */
export const WHOIS_CACHE_MAX = 512;
/** How long one LocalAPI call may take before the request is refused. */
export const LOCALAPI_TIMEOUT_MS = 2_000;
/** The largest LocalAPI response body read. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

/** The login whois reports for tagged nodes, which belong to no person. */
const TAGGED_DEVICES_LOGIN = "tagged-devices";

export interface TailnetIdentityOptions {
  /** `owner.tailscale_login` from the config. Empty refuses everyone. */
  ownerLogin: string;
  /** The LocalAPI socket. Defaults to DEFAULT_LOCALAPI_SOCKET. Tests use a fake. */
  socketPath?: string;
  timeoutMs?: number;
  cacheMs?: number;
  cacheMax?: number;
  /** The clock, in milliseconds. Defaults to Date.now. */
  now?: () => number;
}

/** What whois said about one address, reduced to the fields the check uses. */
type WhoisAnswer =
  | { known: false }
  | {
      known: true;
      login: string | undefined;
      tagged: boolean;
      /** True when the node announces routes for other hosts (a subnet router or exit node). */
      routes: boolean;
      stableId: string;
    };

interface OwnNode {
  addresses: ReadonlySet<string>;
  stableId: string;
}

class LocalApiError extends Error {}

const IPV4_MAPPED = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

/** The IPv4 address an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`, as compressed) stands for. */
function unmapIpv4(ipv6: string): string | undefined {
  const match = IPV4_MAPPED.exec(ipv6);
  if (match === null) {
    return undefined;
  }
  const high = Number.parseInt(match[1] ?? "", 16);
  const low = Number.parseInt(match[2] ?? "", 16);
  return `${String(high >> 8)}.${String(high & 0xff)}.${String(low >> 8)}.${String(low & 0xff)}`;
}

/**
 * The canonical text of an IP address, or undefined when `text` is not exactly
 * one plain IPv4 or IPv6 address. IPv6 is lowercased and compressed, so two
 * spellings of one address compare equal, and an IPv4-mapped IPv6 address
 * (`::ffff:100.64.0.1` or `::ffff:6440:1`) becomes the IPv4 address it maps, so
 * that every spelling of one node's address compares equal.
 */
export function canonicalIp(text: string): string | undefined {
  if (!/^[0-9A-Fa-f:.]{2,45}$/.test(text)) {
    return undefined;
  }
  const family = isIP(text);
  if (family === 4) {
    return text;
  }
  if (family === 6) {
    try {
      const compressed = new URL(`http://[${text}]/`).hostname.slice(1, -1);
      return unmapIpv4(compressed) ?? compressed;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * The peer address from `X-Forwarded-For`: "missing" when there is none, "bad"
 * when it is not exactly one IP address. Node joins repeated header lines with
 * ", ", so two lines are refused like a list.
 */
export function forwardedPeer(headers: IncomingHttpHeaders): string | "missing" | "bad" {
  const raw: unknown = headers["x-forwarded-for"];
  if (raw === undefined || raw === "") {
    return "missing";
  }
  if (typeof raw !== "string") {
    return "bad";
  }
  return canonicalIp(raw.trim()) ?? "bad";
}

function addressForWhois(ip: string): string {
  return ip.includes(":") ? `[${ip}]:0` : `${ip}:0`;
}

/** GET `path` from the LocalAPI. Resolves with the status and parsed JSON body. */
function localApiGet(
  socketPath: string,
  path: string,
  timeoutMs: number,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        callback();
      }
    };
    const timer = setTimeout(() => {
      finish(() => reject(new LocalApiError("timeout")));
      req.destroy();
    }, timeoutMs);
    const req = httpRequest(
      {
        socketPath,
        path,
        method: "GET",
        // No Origin or Referer: the LocalAPI refuses requests that carry one.
        headers: { host: LOCALAPI_HOST, accept: "application/json" },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            finish(() => reject(new LocalApiError("too_large")));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", () => {
          finish(() => reject(new LocalApiError("response")));
        });
        // A response cut short ends with "close" and no "end": fail now instead
        // of waiting for the timeout. After a complete one, "close" changes nothing.
        res.on("close", () => {
          finish(() => reject(new LocalApiError("response")));
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            finish(() => resolve({ status, body: undefined }));
            return;
          }
          let body: unknown;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          } catch {
            finish(() => reject(new LocalApiError("not_json")));
            return;
          }
          finish(() => resolve({ status, body }));
        });
      },
    );
    req.on("error", () => {
      finish(() => reject(new LocalApiError("connect")));
    });
    req.end();
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A required non-empty string. Anything else is a shape error, which refuses the request. */
function requiredString(value: unknown): string {
  const text = optionalString(value);
  if (text === undefined) {
    throw new LocalApiError("shape");
  }
  return text;
}

/** An optional list of values: absent (or null, which Go writes for an empty list) is empty. */
function optionalList(value: unknown): unknown[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new LocalApiError("shape");
  }
  return value;
}

/**
 * A canonical host prefix (`<ipv4>/32` or `<ipv6>/128`, with a bare address
 * treated as a host route), preserving address family without unmapping
 * IPv4-mapped IPv6 addresses. Non-host CIDR prefixes return undefined so a
 * subnet or default route can never be exempted as a node's own address.
 */
function canonicalHostPrefix(text: string): string | undefined {
  const [address = "", length, ...rest] = text.split("/");
  if (rest.length > 0 || !/^[0-9A-Fa-f:.]{2,45}$/.test(address)) {
    return undefined;
  }
  const family = isIP(address);
  if (family !== 4 && family !== 6) {
    return undefined;
  }
  const hostBits = family === 4 ? 32 : 128;
  if (length !== undefined) {
    if (!/^\d{1,3}$/.test(length) || Number(length) !== hostBits) {
      return undefined;
    }
  }
  if (family === 4) {
    return `${address}/32`;
  }
  try {
    const compressed = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    return `${compressed}/128`;
  } catch {
    return undefined;
  }
}

function parseWhois(body: unknown): WhoisAnswer {
  const root = record(body);
  const node = record(root?.["Node"]);
  if (root === undefined || node === undefined) {
    throw new LocalApiError("shape");
  }
  const tags = optionalList(node["Tags"]);
  if (!tags.every((tag) => typeof tag === "string")) {
    throw new LocalApiError("shape");
  }
  const routes = optionalList(node["PrimaryRoutes"]);
  const allowed = optionalList(node["AllowedIPs"]);
  const addresses = optionalList(node["Addresses"]);
  if (!allowed.every((entry) => typeof entry === "string")) {
    throw new LocalApiError("shape");
  }
  // A backup subnet router or exit node has no PrimaryRoutes (another node
  // holds them) but is still allowed to carry routes: its AllowedIPs list
  // prefixes beyond its own valid host addresses.
  const own = new Set<string>();
  for (const entry of addresses) {
    if (typeof entry === "string") {
      const host = canonicalHostPrefix(entry);
      if (host !== undefined) {
        own.add(host);
      }
    }
  }
  const carriesRoutes = allowed.some((entry) => {
    const host = canonicalHostPrefix(entry as string);
    return host === undefined || !own.has(host);
  });
  const login = optionalString(record(root["UserProfile"])?.["LoginName"]);
  return {
    known: true,
    login,
    tagged: tags.length > 0,
    routes: routes.length > 0 || carriesRoutes,
    stableId: requiredString(node["StableID"]),
  };
}

function parseStatus(body: unknown): OwnNode {
  const self = record(record(body)?.["Self"]);
  const ips = self?.["TailscaleIPs"];
  if (self === undefined || !Array.isArray(ips) || ips.length === 0) {
    throw new LocalApiError("shape");
  }
  const addresses = new Set<string>();
  for (const ip of ips) {
    const canonical = typeof ip === "string" ? canonicalIp(ip) : undefined;
    if (canonical === undefined) {
      throw new LocalApiError("shape");
    }
    addresses.add(canonical);
  }
  return { addresses, stableId: requiredString(self["ID"]) };
}

/** The identity check for requests that arrive through `tailscale serve`. */
export function createTailnetIdentity(options: TailnetIdentityOptions): IdentityCheck {
  const socketPath = options.socketPath ?? DEFAULT_LOCALAPI_SOCKET;
  const timeoutMs = options.timeoutMs ?? LOCALAPI_TIMEOUT_MS;
  const cacheMs = Math.min(options.cacheMs ?? WHOIS_CACHE_MS, WHOIS_CACHE_MS);
  const cacheMax = Math.max(1, options.cacheMax ?? WHOIS_CACHE_MAX);
  const now = options.now ?? Date.now;
  const ownerLogin = options.ownerLogin.trim().toLowerCase();

  const whoisCache = new Map<string, { answer: WhoisAnswer; at: number }>();
  const whoisInFlight = new Map<string, Promise<WhoisAnswer>>();
  let ownNode: { value: OwnNode; at: number } | undefined;
  let ownNodeInFlight: Promise<OwnNode> | undefined;

  const fresh = (at: number): boolean => {
    const age = now() - at;
    return age >= 0 && age < cacheMs;
  };

  const loadOwnNode = (): Promise<OwnNode> => {
    if (ownNode !== undefined && fresh(ownNode.at)) {
      return Promise.resolve(ownNode.value);
    }
    ownNodeInFlight ??= localApiGet(socketPath, "/localapi/v0/status?peers=false", timeoutMs)
      .then(({ status, body }) => {
        if (status !== 200) {
          throw new LocalApiError("status");
        }
        const value = parseStatus(body);
        ownNode = { value, at: now() };
        return value;
      })
      .finally(() => {
        ownNodeInFlight = undefined;
      });
    return ownNodeInFlight;
  };

  const whois = (ip: string): Promise<WhoisAnswer> => {
    const cached = whoisCache.get(ip);
    if (cached !== undefined) {
      if (fresh(cached.at)) {
        return Promise.resolve(cached.answer);
      }
      whoisCache.delete(ip);
    }
    let pending = whoisInFlight.get(ip);
    if (pending === undefined) {
      const path = `/localapi/v0/whois?addr=${encodeURIComponent(addressForWhois(ip))}`;
      pending = localApiGet(socketPath, path, timeoutMs)
        .then(({ status, body }) => {
          let answer: WhoisAnswer;
          if (status === 404) {
            answer = { known: false };
          } else if (status === 200) {
            answer = parseWhois(body);
          } else {
            throw new LocalApiError("status");
          }
          if (whoisCache.size >= cacheMax) {
            const oldest = whoisCache.keys().next();
            if (oldest.done !== true) {
              whoisCache.delete(oldest.value);
            }
          }
          whoisCache.set(ip, { answer, at: now() });
          return answer;
        })
        .finally(() => {
          whoisInFlight.delete(ip);
        });
      whoisInFlight.set(ip, pending);
    }
    return pending;
  };

  const refuse = (reason: IdentityRefusal, peer: string): IdentityVerdict => ({
    ok: false,
    reason,
    peer,
  });

  return {
    check: async (headers) => {
      const forwarded = forwardedPeer(headers);
      if (forwarded === "missing") {
        return refuse("no_peer", "");
      }
      if (forwarded === "bad") {
        return refuse("bad_peer", "");
      }
      const peer = forwarded;
      if (ownerLogin === "") {
        return refuse("no_owner", peer);
      }
      try {
        const self = await loadOwnNode();
        if (self.addresses.has(peer)) {
          return refuse("own_node", peer);
        }
        const answer = await whois(peer);
        if (!answer.known) {
          return refuse("unknown_peer", peer);
        }
        if (answer.stableId === self.stableId) {
          return refuse("own_node", peer);
        }
        if (
          answer.tagged ||
          answer.login === undefined ||
          answer.login.toLowerCase() === TAGGED_DEVICES_LOGIN
        ) {
          return refuse("no_user", peer);
        }
        if (answer.routes) {
          return refuse("routing_node", peer);
        }
        if (answer.login.toLowerCase() !== ownerLogin) {
          return refuse("wrong_login", peer);
        }
        return { ok: true, peer };
      } catch {
        return refuse("lookup_failed", peer);
      }
    },
  };
}
