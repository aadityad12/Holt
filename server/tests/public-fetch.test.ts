/** Reading a public page: what is never opened, and the limits (#123). No test uses the network. */
import { createServer, request as httpRequest, type RequestListener, type Server } from "node:http";
import type { RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPublicFetch,
  isPublicAddress,
  PublicFetchError,
  type PublicFetchDeps,
} from "../src/public-fetch.js";

const PUBLIC = "93.184.215.14";
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

/**
 * A made-up web: `hosts` says what each name resolves to, and every connection that Holt opens
 * ends at `site`, a server on this machine, once the options it was opened with are noted.
 */
async function web(
  site: RequestListener,
  hosts: Record<string, string[]> = { "jobs.example": [PUBLIC] },
  over: PublicFetchDeps = {},
) {
  const server = createServer(site);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const opened: RequestOptions[] = [];
  const resolve = vi.fn(async (host: string) =>
    (hosts[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
  );
  const read = createPublicFetch({
    resolve,
    request: (options, onResponse) => {
      opened.push(options);
      const { method, path, headers, signal } = options;
      return httpRequest(
        { host: "127.0.0.1", port, method, path, headers: headers ?? {}, signal, agent: false },
        onResponse,
      );
    },
    ...over,
  });
  return { read, opened, resolve };
}
const page =
  (body: string | Buffer, headers: Record<string, string> = {}): RequestListener =>
  (_, response) =>
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers }).end(body);
const redirect =
  (location: string): RequestListener =>
  (_, response) =>
    response.writeHead(302, { location }).end();
const LIMITS = { maxBytes: 1000 };
const refusedFor = (reason: string) => ({ reason });

describe("a public address", () => {
  it.each([
    "0.0.0.1",
    "10.1.2.3",
    // Carrier-grade NAT, where the owner's other devices are.
    "100.64.0.1",
    "100.100.100.100",
    "100.127.255.254",
    "127.0.0.1",
    "127.8.8.8",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.170",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:100.64.0.1",
    // Even when the IPv4 address in it is public: nothing public is reached this way.
    "::ffff:93.184.215.14",
    "::127.0.0.1",
    "64:ff9b::7f00:1",
    "64:ff9b:1::a00:1",
    "100::1",
    "2001::1",
    "2001:db8::1",
    "2002:7f00:1::",
    "3fff::1",
    "fc00::1",
    "fd7a:115c:a1e0::1",
    "fe80::1",
    "fec0::1",
    "ff02::1",
    "not an address",
    "",
  ])("is not %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([PUBLIC, "8.8.8.8", "100.63.255.255", "100.128.0.1", "172.32.0.1", "2606:4700::1111"])(
    "is %s",
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );

  it("is none of this machine's own, whatever they are", () => {
    const own = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []);
    expect(own.length).toBeGreaterThan(0);
    for (const { address } of own) expect(isPublicAddress(address), address).toBe(false);
  });

  it("is none in a public network that this machine is in", async () => {
    vi.resetModules();
    vi.doMock("node:os", () => ({
      networkInterfaces: () => ({
        wan: [
          { address: "93.184.215.20", cidr: "93.184.215.20/24", family: "IPv4" },
          { address: "2606:4700:1::5", cidr: "2606:4700:1::5/64", family: "IPv6" },
        ],
      }),
    }));
    try {
      const { isPublicAddress: check } = await import("../src/public-fetch.js");
      expect(check(PUBLIC)).toBe(false);
      expect(check("2606:4700:1::9")).toBe(false);
      expect(check("93.184.216.1")).toBe(true);
      expect(check("2606:4700:2::9")).toBe(true);
    } finally {
      vi.doUnmock("node:os");
      vi.resetModules();
    }
  });
});

describe("reading a page", () => {
  it("connects to the address it checked, with the name only for the certificate", async () => {
    const seen: unknown[] = [];
    const { read, opened, resolve } = await web((request, response) => {
      seen.push([request.method, request.url, request.headers]);
      page("<p>Olive")(request, response);
    });
    expect(await read("https://jobs.example/a?b=1#c", LIMITS)).toEqual({
      url: "https://jobs.example/a?b=1#c",
      type: "text/html",
      text: "<p>Olive",
    });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(opened).toMatchObject([
      { host: PUBLIC, family: 4, port: 443, servername: "jobs.example", path: "/a?b=1" },
    ]);
    // Nothing turns the check of the certificate off.
    expect(opened[0]).not.toHaveProperty("rejectUnauthorized");
    expect(opened[0]).not.toHaveProperty("lookup");
    const [[method, , headers]] = seen as [[string, string, Record<string, string>]];
    expect(method).toBe("GET");
    expect(headers["host"]).toBe("jobs.example");
    for (const name of ["cookie", "authorization", "referer", "origin"]) {
      expect(headers).not.toHaveProperty(name);
    }
  });

  it.each([
    "http://jobs.example/",
    "https://jobs.example:8443/",
    "https://me:secret@jobs.example/",
    "https://127.0.0.1/",
    "https://0x7f.1/",
    "https://2130706433/",
    `https://${PUBLIC}/`,
    "https://[::1]/",
    "https://[::ffff:100.64.0.1]/",
    "https://localhost/",
    "https://holt/",
    "file:///etc/passwd",
    "ftp://jobs.example/",
    "nonsense",
  ])("never opens or looks up %s", async (address) => {
    const { read, opened, resolve } = await web(page("no"));
    await expect(read(address, LIMITS)).rejects.toMatchObject(refusedFor("refused"));
    expect(resolve).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it.each([
    [["127.0.0.1"]],
    [["100.100.1.2"]],
    [["fd7a:115c:a1e0::1"]],
    [["::ffff:10.0.0.1"]],
    // One bad address among good ones.
    [[PUBLIC, "192.168.1.1"]],
    [["2606:4700::1111", "fe80::1"]],
  ])("refuses a name that resolves to %j", async (addresses) => {
    const { read, opened } = await web(page("no"), { "jobs.example": addresses });
    await expect(read("https://jobs.example/", LIMITS)).rejects.toMatchObject(
      refusedFor("refused"),
    );
    expect(opened).toEqual([]);
  });

  it("checks every redirect again, and follows a public one", async () => {
    const hosts = {
      "jobs.example": [PUBLIC],
      "new.example": ["8.8.4.4"],
      "inside.example": ["100.100.1.2"],
    };
    const { read, opened, resolve } = await web((request, response) => {
      const to: Record<string, string> = {
        "/moved": "https://new.example/here",
        "/near": "/here",
        "/inside": "https://inside.example/",
        "/plain": "http://jobs.example/here",
        "/literal": "https://127.0.0.1/",
        "/port": "https://jobs.example:22/",
      };
      const location = to[request.url ?? ""];
      if (location === undefined) page("here")(request, response);
      else redirect(location)(request, response);
    }, hosts);
    expect((await read("https://jobs.example/moved", LIMITS)).url).toBe("https://new.example/here");
    expect(opened.map(({ host, servername }) => [host, servername])).toEqual([
      [PUBLIC, "jobs.example"],
      ["8.8.4.4", "new.example"],
    ]);
    expect((await read("https://jobs.example/near", LIMITS)).url).toBe("https://jobs.example/here");
    // The name is looked up again for each step: a step is only as good as its own check.
    expect(resolve).toHaveBeenCalledTimes(4);

    for (const path of ["inside", "plain", "literal", "port"]) {
      const before = opened.length;
      await expect(read(`https://jobs.example/${path}`, LIMITS), path).rejects.toMatchObject(
        refusedFor("refused"),
      );
      expect(opened.length - before, path).toBe(1);
    }
  });

  it("gives up after five redirects", async () => {
    const { read, opened } = await web(redirect("https://jobs.example/again"));
    await expect(read("https://jobs.example/", LIMITS)).rejects.toMatchObject(
      refusedFor("unreachable"),
    );
    expect(opened).toHaveLength(6);
  });

  it("stops at the size limit, also of an answer that unpacks to more", async () => {
    const big = await web(page("a".repeat(1001)));
    await expect(big.read("https://jobs.example/", LIMITS)).rejects.toMatchObject(
      refusedFor("too_large"),
    );
    const bomb = await web(page(gzipSync("a".repeat(5_000_000)), { "content-encoding": "gzip" }));
    await expect(bomb.read("https://jobs.example/", LIMITS)).rejects.toMatchObject(
      refusedFor("too_large"),
    );
    const fine = await web(page(gzipSync("a".repeat(1000)), { "content-encoding": "gzip" }));
    expect((await fine.read("https://jobs.example/", LIMITS)).text).toBe("a".repeat(1000));
  });

  it("stops in time, whether the name, the answer or the page never ends", async () => {
    const never: RequestListener = () => undefined;
    const slow: RequestListener = (_, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.write("a");
    };
    const hosts = { "jobs.example": [PUBLIC] };
    const stuck = () => new Promise<never>(() => undefined);
    for (const [site, over] of [
      [never, {}],
      [slow, {}],
      [page("fine"), { resolve: stuck }],
    ] as const) {
      const { read } = await web(site, hosts, { ...over, timeoutMs: 60 });
      await expect(read("https://jobs.example/", LIMITS)).rejects.toMatchObject(
        refusedFor("unreachable"),
      );
    }
  });

  it("stops when Holt does", async () => {
    const stop = new AbortController();
    const { read } = await web(() => stop.abort());
    await expect(
      read("https://jobs.example/", { ...LIMITS, signal: stop.signal }),
    ).rejects.toMatchObject(refusedFor("unreachable"));
  });

  it.each([
    ["an error", (_, response) => response.writeHead(404, { "content-type": "text/html" }).end()],
    ["a file", page("%PDF", { "content-type": "application/pdf" })],
    ["no type", (_, response) => response.writeHead(200).end("text")],
    ["another packing", page("x", { "content-encoding": "br" })],
    ["a broken archive", page("not gzip", { "content-encoding": "gzip" })],
    ["a connection that breaks", (request) => request.socket.destroy()],
  ] as [string, RequestListener][])("takes %s for no page", async (_, site) => {
    const { read } = await web(site);
    const error: unknown = await read("https://jobs.example/x", LIMITS).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PublicFetchError);
    // The message says what happened, and never where.
    expect(error).toMatchObject({ reason: "unreachable", message: "page not read: unreachable" });
  });

  it("does not find a name that has no address", async () => {
    const { read } = await web(page("no"), {});
    await expect(read("https://gone.example/", LIMITS)).rejects.toMatchObject(
      refusedFor("unreachable"),
    );
  });

  it("reads a page in the letters it says it is in", async () => {
    const latin = await web(
      page(Buffer.from([0x63, 0x61, 0x66, 0xe9]), {
        "content-type": 'text/plain; charset="iso-8859-1"',
      }),
    );
    expect((await latin.read("https://jobs.example/", LIMITS)).text).toBe("café");
    const odd = await web(page("café", { "content-type": "text/html; charset=made-up" }));
    expect((await odd.read("https://jobs.example/", LIMITS)).text).toBe("café");
  });
});
