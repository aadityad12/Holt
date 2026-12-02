import type { IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalIp,
  createTailnetIdentity,
  forwardedPeer,
  LOCALAPI_HOST,
  WHOIS_CACHE_MS,
} from "../src/identity/tailscale.js";
import {
  BOX_ID,
  OWNER_LOGIN,
  startFakeLocalApi,
  whoisBody,
  type FakeLocalApi,
  type FakeLocalApiOptions,
} from "./fake-localapi.js";
import { makeTempDir } from "./helpers.js";

const PHONE = "100.64.0.2";
const LAPTOP = "100.64.0.3";

async function withFake(
  options: FakeLocalApiOptions,
  test: (fake: FakeLocalApi) => Promise<void>,
): Promise<void> {
  const fake = await startFakeLocalApi(options);
  try {
    await test(fake);
  } finally {
    await fake.close();
  }
}

function from(ip: string, extra: IncomingHttpHeaders = {}): IncomingHttpHeaders {
  return { "x-forwarded-for": ip, ...extra };
}

describe("forwardedPeer", () => {
  it.each([
    ["100.64.0.2", "100.64.0.2"],
    [" 100.64.0.2 ", "100.64.0.2"],
    ["fd7a:115c:a1e0::2", "fd7a:115c:a1e0::2"],
    ["FD7A:115C:A1E0:0:0:0:0:2", "fd7a:115c:a1e0::2"],
  ])("accepts exactly one address %j", (value, expected) => {
    expect(forwardedPeer({ "x-forwarded-for": value })).toBe(expected);
  });

  it("reports a missing or empty header", () => {
    expect(forwardedPeer({})).toBe("missing");
    expect(forwardedPeer({ "x-forwarded-for": "" })).toBe("missing");
  });

  it.each([
    "100.64.0.2, 100.64.0.3",
    "100.64.0.2,100.64.0.3",
    "100.64.0.2:443",
    "[fd7a::2]:443",
    "fe80::1%eth0",
    "unknown",
    "100.64.0",
    "100.64.0.256",
    "0100.64.0.2",
    "localhost",
    "100.64.0.2\u0000",
    "x".repeat(100),
  ])("refuses %j", (value) => {
    expect(forwardedPeer({ "x-forwarded-for": value })).toBe("bad");
  });

  it("refuses two header lines, which Node joins into a list", () => {
    expect(forwardedPeer({ "x-forwarded-for": "100.64.0.2, 100.64.0.2" })).toBe("bad");
    // A raw array (from a custom parser) is refused too.
    expect(
      forwardedPeer({ "x-forwarded-for": ["100.64.0.2"] } as unknown as IncomingHttpHeaders),
    ).toBe("bad");
  });

  it("canonicalIp returns undefined for anything but one address", () => {
    expect(canonicalIp("1.2.3.4")).toBe("1.2.3.4");
    expect(canonicalIp("::1")).toBe("::1");
    expect(canonicalIp("1.2.3.4/32")).toBeUndefined();
  });

  it("canonicalIp turns IPv4-mapped IPv6 addresses into the IPv4 address", () => {
    for (const mapped of [
      "::ffff:100.64.0.1",
      "::FFFF:100.64.0.1",
      "::ffff:6440:1",
      "0:0:0:0:0:ffff:6440:0001",
    ]) {
      expect(canonicalIp(mapped), mapped).toBe("100.64.0.1");
    }
    expect(canonicalIp("::ffff:255.255.255.255")).toBe("255.255.255.255");
    expect(canonicalIp("::ffff:0.0.0.0")).toBe("0.0.0.0");
    // Other addresses that look similar stay as they are.
    expect(canonicalIp("::fffe:6440:1")).toBe("::fffe:6440:1");
    expect(canonicalIp("64:ff9b::6440:1")).toBe("64:ff9b::6440:1");
  });
});

describe("the tailnet identity check, against a fake LocalAPI", () => {
  const nodes = {
    [`${PHONE}:0`]: whoisBody(OWNER_LOGIN),
    [`${LAPTOP}:0`]: whoisBody("someone-else@example.com", { stableId: "nOTHER" }),
    "100.64.0.4:0": whoisBody("tagged-devices", { tags: ["tag:server"], stableId: "nTAG" }),
    "100.64.0.5:0": whoisBody(undefined, { stableId: "nNOUSER" }),
    "100.64.0.6:0": whoisBody(OWNER_LOGIN, { tags: ["tag:ci"], stableId: "nTAGGEDOWNER" }),
    "100.64.0.7:0": whoisBody(OWNER_LOGIN, { stableId: BOX_ID }),
    "100.64.0.8:0": whoisBody(OWNER_LOGIN, {
      stableId: "nROUTER",
      primaryRoutes: ["192.168.1.0/24"],
    }),
    "100.64.0.9:0": whoisBody(OWNER_LOGIN, { stableId: "nEMPTYROUTES", primaryRoutes: [] }),
    "[fd7a:115c:a1e0::2]:0": whoisBody(OWNER_LOGIN),
    "100.64.0.10:0": whoisBody(OWNER_LOGIN, {
      stableId: "nNORMAL",
      node: {
        Addresses: ["100.64.0.10/32", "fd7a:115c:a1e0::a/128"],
        AllowedIPs: ["fd7a:115c:a1e0:0::a/128", "100.64.0.10/32"],
      },
    }),
    "100.64.0.11:0": whoisBody(OWNER_LOGIN, {
      stableId: "nBACKUP",
      node: { Addresses: ["100.64.0.11/32"], AllowedIPs: ["100.64.0.11/32", "192.168.1.0/24"] },
    }),
    "100.64.0.12:0": whoisBody(OWNER_LOGIN, {
      stableId: "nEXIT",
      node: { Addresses: ["100.64.0.12/32"], AllowedIPs: ["100.64.0.12/32", "0.0.0.0/0", "::/0"] },
    }),
  };

  it("allows the owner's login, compared without regard to case", async () => {
    await withFake({ nodes }, async (fake) => {
      for (const ownerLogin of [OWNER_LOGIN, "Owner@Example.COM"]) {
        const identity = createTailnetIdentity({ ownerLogin, socketPath: fake.socketPath });
        expect(await identity.check(from(PHONE))).toEqual({ ok: true, peer: PHONE });
        expect(await identity.check(from("fd7a:115c:a1e0::2"))).toEqual({
          ok: true,
          peer: "fd7a:115c:a1e0::2",
        });
      }
      expect(fake.whoisAddrs()).toContain(`${PHONE}:0`);
      expect(fake.whoisAddrs()).toContain("[fd7a:115c:a1e0::2]:0");
    });
  });

  it("sends the Host the LocalAPI requires and no Origin or Referer", async () => {
    await withFake({ nodes }, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
      });
      await identity.check(from(PHONE, { origin: "https://evil.example", referer: "x" }));
      expect(fake.requests.length).toBeGreaterThan(0);
      for (const request of fake.requests) {
        expect(request.headers.host).toBe(LOCALAPI_HOST);
        expect(request.headers.origin).toBeUndefined();
        expect(request.headers.referer).toBeUndefined();
      }
    });
  });

  it.each([
    ["another login", LAPTOP, "wrong_login"],
    ["a tagged node", "100.64.0.4", "no_user"],
    ["a node without a user", "100.64.0.5", "no_user"],
    ["a tagged node that reports the owner's login", "100.64.0.6", "no_user"],
    ["an address whois does not know", "100.64.0.99", "unknown_peer"],
    ["the box's own address", "100.64.0.1", "own_node"],
    ["the box's own IPv6 address", "fd7a:115c:a1e0:0::1", "own_node"],
    ["an address whois says is the box's own node", "100.64.0.7", "own_node"],
    ["a subnet router or exit node (PrimaryRoutes)", "100.64.0.8", "routing_node"],
    ["a backup subnet router (AllowedIPs beyond its addresses)", "100.64.0.11", "routing_node"],
    ["an exit node (AllowedIPs holds 0.0.0.0/0)", "100.64.0.12", "routing_node"],
    ["the box's own IPv4 address spelled IPv4-mapped", "::ffff:100.64.0.1", "own_node"],
    ["the box's own IPv4 address spelled as hex groups", "::ffff:6440:1", "own_node"],
    ["the box's own IPv4 address in upper-case mapped form", "::FFFF:6440:0001", "own_node"],
  ])("refuses %s", async (_label, ip, reason) => {
    await withFake({ nodes }, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
      });
      const verdict = await identity.check(from(ip));
      expect(verdict).toMatchObject({ ok: false, reason });
    });
  });

  it("allows a node whose PrimaryRoutes is empty, and the owner's phone spelled IPv4-mapped", async () => {
    await withFake({ nodes }, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
      });
      expect(await identity.check(from("100.64.0.9"))).toEqual({ ok: true, peer: "100.64.0.9" });
      // AllowedIPs equal to Addresses (IPv6 spelled differently) is an ordinary node.
      expect(await identity.check(from("100.64.0.10"))).toEqual({ ok: true, peer: "100.64.0.10" });
      // The mapped spelling is looked up, and reported, as the plain IPv4 address.
      expect(await identity.check(from("::ffff:100.64.0.2"))).toEqual({ ok: true, peer: PHONE });
      expect(fake.whoisAddrs()).toEqual(["100.64.0.9:0", "100.64.0.10:0", `${PHONE}:0`]);
    });
  });

  it("preserves address family and rejects non-host prefixes in Addresses and AllowedIPs", async () => {
    const cases = {
      // An IPv6 /32 prefix on an IPv4-mapped address must never compare equal to an IPv4 /32 host route.
      mappedPrefix: whoisBody(OWNER_LOGIN, {
        node: {
          Addresses: [`${PHONE}/32`],
          AllowedIPs: [`::ffff:${PHONE}/32`],
        },
      }),
      // A subnet or default route placed inside Addresses must never exempt the same route in AllowedIPs.
      subnetInAddresses: whoisBody(OWNER_LOGIN, {
        node: {
          Addresses: [`${PHONE}/32`, "192.168.1.0/24"],
          AllowedIPs: [`${PHONE}/32`, "192.168.1.0/24"],
        },
      }),
      defaultRouteInAddresses: whoisBody(OWNER_LOGIN, {
        node: {
          Addresses: [`${PHONE}/32`, "0.0.0.0/0"],
          AllowedIPs: [`${PHONE}/32`, "0.0.0.0/0"],
        },
      }),
    };
    for (const [label, body] of Object.entries(cases)) {
      await withFake({ nodes: { [`${PHONE}:0`]: body } }, async (fake) => {
        const identity = createTailnetIdentity({
          ownerLogin: OWNER_LOGIN,
          socketPath: fake.socketPath,
        });
        expect(await identity.check(from(PHONE)), label).toMatchObject({
          ok: false,
          reason: "routing_node",
        });
      });
    }
  });

  it("unmaps IPv4-mapped addresses on the box's own side as well", async () => {
    await withFake(
      { nodes, self: { ID: BOX_ID, TailscaleIPs: ["::ffff:100.64.0.1", "fd7a:115c:a1e0::1"] } },
      async (fake) => {
        const identity = createTailnetIdentity({
          ownerLogin: OWNER_LOGIN,
          socketPath: fake.socketPath,
        });
        expect(await identity.check(from("100.64.0.1"))).toMatchObject({ reason: "own_node" });
        expect(await identity.check(from("::ffff:6440:1"))).toMatchObject({ reason: "own_node" });
        expect(fake.whoisAddrs()).toEqual([]);
      },
    );
  });

  it("trims the configured owner login", async () => {
    await withFake({ nodes }, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: `  ${OWNER_LOGIN}\n`,
        socketPath: fake.socketPath,
      });
      expect((await identity.check(from(PHONE))).ok).toBe(true);
      const blank = createTailnetIdentity({ ownerLogin: "  ", socketPath: fake.socketPath });
      expect(await blank.check(from(PHONE))).toMatchObject({ reason: "no_owner" });
    });
  });

  it("does not ask whois about the box's own addresses", async () => {
    await withFake({ nodes }, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
      });
      expect(await identity.check(from("100.64.0.1"))).toMatchObject({ reason: "own_node" });
      expect(fake.whoisAddrs()).toEqual([]);
    });
  });

  it("refuses a missing or malformed X-Forwarded-For without asking the LocalAPI", async () => {
    await withFake({ nodes }, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
      });
      expect(await identity.check({})).toEqual({ ok: false, reason: "no_peer", peer: "" });
      expect(await identity.check(from(`${PHONE}, ${PHONE}`))).toEqual({
        ok: false,
        reason: "bad_peer",
        peer: "",
      });
      expect(await identity.check(from(`${PHONE}:1234`))).toMatchObject({ reason: "bad_peer" });
      expect(fake.requests).toEqual([]);
    });
  });

  it("never trusts the Tailscale-User-* headers", async () => {
    await withFake({ nodes }, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
      });
      const forged = {
        "tailscale-user-login": OWNER_LOGIN,
        "tailscale-user-name": "Owner",
        "tailscale-user-profile-pic": "x",
      };
      expect(await identity.check(from(LAPTOP, forged))).toMatchObject({
        reason: "wrong_login",
      });
      expect(await identity.check(forged)).toMatchObject({ reason: "no_peer" });
    });
  });

  it("refuses everyone when no owner login is configured", async () => {
    await withFake({ nodes }, async (fake) => {
      const identity = createTailnetIdentity({ ownerLogin: "", socketPath: fake.socketPath });
      expect(await identity.check(from(PHONE))).toEqual({
        ok: false,
        reason: "no_owner",
        peer: PHONE,
      });
    });
  });

  it.each([
    ["whois answers 500", { nodes: { [`${PHONE}:0`]: 500 } }],
    ["whois answers 403", { nodes: { [`${PHONE}:0`]: 403 } }],
    ["whois answers text that is not JSON", { nodes: { [`${PHONE}:0`]: "garbage" } }],
    ["whois answers JSON without a Node", { nodes: { [`${PHONE}:0`]: { UserProfile: {} } } }],
    ["whois never answers", { nodes: { [`${PHONE}:0`]: "hang" } }],
    [
      "whois answers a Node without a StableID",
      { nodes: { [`${PHONE}:0`]: whoisBody(OWNER_LOGIN, { node: { StableID: undefined } }) } },
    ],
    [
      "whois answers an empty StableID",
      { nodes: { [`${PHONE}:0`]: whoisBody(OWNER_LOGIN, { stableId: "" }) } },
    ],
    [
      "whois answers a StableID that is not a string",
      { nodes: { [`${PHONE}:0`]: whoisBody(OWNER_LOGIN, { stableId: 7 }) } },
    ],
    [
      "whois answers Tags that is not a list",
      { nodes: { [`${PHONE}:0`]: whoisBody(OWNER_LOGIN, { tags: "tag:server" }) } },
    ],
    [
      "whois answers Tags with something that is not a string",
      { nodes: { [`${PHONE}:0`]: whoisBody(OWNER_LOGIN, { tags: ["tag:ci", 7] }) } },
    ],
    [
      "whois answers PrimaryRoutes that is not a list",
      { nodes: { [`${PHONE}:0`]: whoisBody(OWNER_LOGIN, { primaryRoutes: "10.0.0.0/8" }) } },
    ],
    [
      "whois answers AllowedIPs that is not a list",
      { nodes: { [`${PHONE}:0`]: whoisBody(OWNER_LOGIN, { node: { AllowedIPs: "0.0.0.0/0" } }) } },
    ],
    [
      "whois answers AllowedIPs with something that is not a string",
      {
        nodes: {
          [`${PHONE}:0`]: whoisBody(OWNER_LOGIN, { node: { AllowedIPs: ["100.64.0.2/32", 7] } }),
        },
      },
    ],
    ["status answers no ID", { self: { TailscaleIPs: ["100.64.0.1"] }, nodes }],
    ["status answers an empty ID", { self: { ID: "", TailscaleIPs: ["100.64.0.1"] }, nodes }],
    [
      "status answers an ID that is not a string",
      { self: { ID: 5, TailscaleIPs: ["100.64.0.1"] }, nodes },
    ],
    ["whois answers a body cut short", { nodes: { [`${PHONE}:0`]: "truncated" } }],
    ["status answers 500", { status: 500, nodes }],
    ["status never answers", { status: "hang", nodes }],
    ["status answers no addresses", { self: { TailscaleIPs: [] }, nodes }],
    ["status answers a bad address", { self: { TailscaleIPs: ["nope"] }, nodes }],
  ] as const)("refuses when %s", async (_label, options) => {
    await withFake(options as FakeLocalApiOptions, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
        timeoutMs: 200,
      });
      expect(await identity.check(from(PHONE))).toEqual({
        ok: false,
        reason: "lookup_failed",
        peer: PHONE,
      });
    });
  });

  it("refuses a response cut short at once, without waiting for the timeout", async () => {
    await withFake({ nodes: { [`${PHONE}:0`]: "truncated" } }, async (fake) => {
      // The default timeout is 2 seconds; the dropped connection must not wait for it.
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
      });
      const started = Date.now();
      expect(await identity.check(from(PHONE))).toMatchObject({ reason: "lookup_failed" });
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });

  it("accepts a Node whose Tags is null, as Go writes an empty list", async () => {
    await withFake(
      { nodes: { [`${PHONE}:0`]: whoisBody(OWNER_LOGIN, { tags: null, primaryRoutes: null }) } },
      async (fake) => {
        const identity = createTailnetIdentity({
          ownerLogin: OWNER_LOGIN,
          socketPath: fake.socketPath,
        });
        expect((await identity.check(from(PHONE))).ok).toBe(true);
      },
    );
  });

  it("refuses when the LocalAPI socket does not exist", async () => {
    const identity = createTailnetIdentity({
      ownerLogin: OWNER_LOGIN,
      socketPath: join(makeTempDir(), "missing.sock"),
    });
    expect(await identity.check(from(PHONE))).toMatchObject({ reason: "lookup_failed" });
  });

  it("caches whois answers for at most 30 seconds", async () => {
    await withFake({ nodes }, async (fake) => {
      let clock = 1_000_000;
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
        now: () => clock,
        // Asking for longer is lowered to the 30 second limit.
        cacheMs: 10 * WHOIS_CACHE_MS,
      });
      expect((await identity.check(from(PHONE))).ok).toBe(true);
      clock += WHOIS_CACHE_MS - 1;
      expect((await identity.check(from(PHONE))).ok).toBe(true);
      expect(fake.whoisAddrs()).toEqual([`${PHONE}:0`]);

      // The owner's device changes hands: after 30 seconds the new answer counts.
      fake.options.nodes = { ...nodes, [`${PHONE}:0`]: whoisBody("someone-else@example.com") };
      clock += 1;
      expect(await identity.check(from(PHONE))).toMatchObject({ reason: "wrong_login" });
      expect(fake.whoisAddrs()).toEqual([`${PHONE}:0`, `${PHONE}:0`]);
    });
  });

  it("asks once for concurrent requests from one address", async () => {
    await withFake({ nodes }, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
      });
      const verdicts = await Promise.all(
        Array.from({ length: 5 }, () => identity.check(from(PHONE))),
      );
      expect(verdicts.every((verdict) => verdict.ok)).toBe(true);
      expect(fake.whoisAddrs()).toEqual([`${PHONE}:0`]);
    });
  });

  it("keeps a bounded number of answers, dropping the oldest", async () => {
    await withFake({ nodes }, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
        cacheMax: 2,
      });
      await identity.check(from(PHONE));
      await identity.check(from(LAPTOP));
      await identity.check(from("100.64.0.4"));
      await identity.check(from(LAPTOP));
      await identity.check(from(PHONE));
      expect(fake.whoisAddrs()).toEqual([
        `${PHONE}:0`,
        `${LAPTOP}:0`,
        "100.64.0.4:0",
        `${PHONE}:0`,
      ]);
    });
  });

  it("does not cache a failed lookup", async () => {
    await withFake({ nodes: { [`${PHONE}:0`]: 500 } }, async (fake) => {
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
      });
      expect(await identity.check(from(PHONE))).toMatchObject({ reason: "lookup_failed" });
      fake.options.nodes = { [`${PHONE}:0`]: whoisBody(OWNER_LOGIN) };
      expect((await identity.check(from(PHONE))).ok).toBe(true);
    });
  });

  it("caches the box's own addresses for at most 30 seconds", async () => {
    await withFake({ nodes }, async (fake) => {
      let clock = 5_000_000;
      const identity = createTailnetIdentity({
        ownerLogin: OWNER_LOGIN,
        socketPath: fake.socketPath,
        now: () => clock,
      });
      const statusCalls = (): number =>
        fake.requests.filter((entry) => entry.path.startsWith("/localapi/v0/status")).length;
      await identity.check(from(PHONE));
      await identity.check(from(LAPTOP));
      expect(statusCalls()).toBe(1);
      clock += WHOIS_CACHE_MS;
      await identity.check(from(PHONE));
      expect(statusCalls()).toBe(2);
    });
  });
});
