import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { join } from "node:path";
import { closeServer, listenOnUnixSocket } from "../src/sockets.js";
import { makeTempDir } from "./helpers.js";

/** What the fake answers for one peer address: a whois body, a status code, or never. */
export type FakeAnswer = Record<string, unknown> | number | "hang" | "garbage" | "truncated";

export interface FakeLocalApiOptions {
  /** `Self` of /localapi/v0/status. */
  self?: { ID?: unknown; TailscaleIPs: unknown[] };
  /** Status answer override: a status code, "hang" or "garbage". */
  status?: number | "hang" | "garbage" | "truncated";
  /** Whois answers by the `addr` parameter, such as "100.64.0.2:0". Others get 404. */
  nodes?: Record<string, FakeAnswer>;
}

export interface FakeLocalApi {
  socketPath: string;
  /** Every request the fake received. */
  requests: { path: string; headers: IncomingHttpHeaders }[];
  /** Whois requests only, by `addr`. */
  whoisAddrs: () => string[];
  options: FakeLocalApiOptions;
  close: () => Promise<void>;
}

export const OWNER_LOGIN = "owner@example.com";
export const BOX_IPS = ["100.64.0.1", "fd7a:115c:a1e0::1"];
export const BOX_ID = "nBOX";

/** A whois body as tailscaled returns it, cut to the fields Holt reads and a few more. */
export function whoisBody(
  login: string | undefined,
  {
    tags,
    stableId = "nPHONE",
    primaryRoutes,
    node: extra = {},
  }: {
    tags?: unknown;
    stableId?: unknown;
    primaryRoutes?: unknown;
    /** Fields merged into `Node` last, to model a malformed one. */
    node?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  return {
    Node: {
      ID: 7,
      StableID: stableId,
      Name: "phone.example.ts.net.",
      Addresses: ["100.64.0.2/32"],
      ...(tags === undefined ? {} : { Tags: tags }),
      ...(primaryRoutes === undefined ? {} : { PrimaryRoutes: primaryRoutes }),
      ...extra,
    },
    ...(login === undefined
      ? {}
      : { UserProfile: { ID: 1, LoginName: login, DisplayName: "Owner" } }),
    CapMap: {},
  };
}

/**
 * A fake tailscaled LocalAPI on a temp Unix socket. Like the real one, it
 * answers 403 unless the Host header is local-tailscaled.sock and there is no
 * Origin or Referer.
 */
export async function startFakeLocalApi(options: FakeLocalApiOptions = {}): Promise<FakeLocalApi> {
  const socketPath = join(makeTempDir(), "tailscaled.sock");
  const requests: FakeLocalApi["requests"] = [];
  const hanging = new Set<() => void>();
  const server: Server = createServer((request, response) => {
    const path = request.url ?? "";
    requests.push({ path, headers: request.headers });
    const answer = (value: FakeAnswer): void => {
      if (value === "hang") {
        hanging.add(() => response.destroy());
        return;
      }
      if (value === "truncated") {
        // Promises a long body, sends part of it and drops the connection.
        response.writeHead(200, { "content-type": "application/json", "content-length": "5000" });
        response.write('{"Node":');
        setTimeout(() => response.destroy(), 10);
        return;
      }
      if (value === "garbage") {
        response.writeHead(200, { "content-type": "application/json" }).end("{not json");
        return;
      }
      if (typeof value === "number") {
        response.writeHead(value).end("error text");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    };
    if (
      request.headers.host !== "local-tailscaled.sock" ||
      request.headers.origin !== undefined ||
      request.headers.referer !== undefined
    ) {
      answer(403);
      return;
    }
    const url = new URL(path, "http://local-tailscaled.sock");
    if (url.pathname === "/localapi/v0/status") {
      const status = options.status;
      answer(
        status ?? {
          BackendState: "Running",
          Self: options.self ?? { ID: BOX_ID, TailscaleIPs: BOX_IPS },
        },
      );
      return;
    }
    if (url.pathname === "/localapi/v0/whois") {
      const addr = url.searchParams.get("addr") ?? "";
      const value = options.nodes?.[addr];
      answer(value ?? 404);
      return;
    }
    answer(404);
  });
  await listenOnUnixSocket(server, socketPath);
  return {
    socketPath,
    requests,
    options,
    whoisAddrs: () =>
      requests
        .filter((entry) => entry.path.startsWith("/localapi/v0/whois"))
        .map(
          (entry) =>
            new URL(entry.path, "http://local-tailscaled.sock").searchParams.get("addr") ?? "",
        ),
    close: async () => {
      for (const stop of hanging) {
        stop();
      }
      server.closeAllConnections();
      await closeServer(server);
    },
  };
}
