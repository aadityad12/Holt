/**
 * The demo's only listener: 127.0.0.1 and one port, in front of Holt's real app.
 *
 * Holt itself sits behind Tailscale, which only forwards its own name, and checks the
 * `Origin` of every request against `public_origin`. Here any local program or web page can
 * reach the port, so the listener first refuses a `Host` that is not this address (another
 * name that resolves here, as in DNS rebinding) and then hands the request to Holt's own
 * rules. A browser on this address sends this address as its `Origin`; that one origin is
 * spelled as Holt's configured one, and every other origin reaches the rules as it was sent,
 * so they refuse it.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { HoltApp } from "../../server/src/http.js";

export const LOOPBACK = "127.0.0.1";
/** The path of the link the demo prints, which signs a browser in. */
export const SIGN_IN_PREFIX = "/demo/sign-in/";

export interface DemoListenerOptions {
  app: HoltApp;
  /** `public_origin` of the demo's config. */
  publicOrigin: string;
  /** 0 for any free port. */
  port: number;
  /** Pairs one browser and returns its session cookie (`name=value`). */
  signIn: () => Promise<string>;
}

export interface DemoListener {
  server: Server;
  /** `http://127.0.0.1:<port>` */
  origin: string;
  /** The link that signs a browser in. */
  signInUrl: string;
  close: () => Promise<void>;
}

const FORBIDDEN_BODY = '{"error":"forbidden"}';

function refuse(response: ServerResponse): void {
  response.writeHead(403, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "content-length": FORBIDDEN_BODY.length,
  });
  response.end(FORBIDDEN_BODY);
}

function refuseUpgrade(socket: Duplex): void {
  socket.end(
    `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${FORBIDDEN_BODY.length}\r\nConnection: close\r\n\r\n${FORBIDDEN_BODY}`,
  );
}

export async function startDemoListener(options: DemoListenerOptions): Promise<DemoListener> {
  const token = randomBytes(24).toString("base64url");
  let host = "";
  let origin = "";

  /** False when the request may not reach Holt. Otherwise it is made ready for Holt's rules. */
  const admit = (request: IncomingMessage): boolean => {
    if (request.headers.host !== host) return false;
    // Holt reads the tailnet peer from this header; nothing here may claim to be one.
    delete request.headers["x-forwarded-for"];
    if (request.headers.origin === origin) request.headers.origin = options.publicOrigin;
    return true;
  };

  const server = createServer((request, response) => {
    if (!admit(request)) {
      refuse(response);
      return;
    }
    const path = (request.url ?? "").split("?", 1)[0];
    if (path === `${SIGN_IN_PREFIX}${token}` && request.method === "GET") {
      options.signIn().then(
        (cookie) => {
          response.writeHead(303, {
            location: "/",
            "set-cookie": cookie,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          });
          response.end();
        },
        () => {
          response.writeHead(500).end();
        },
      );
      return;
    }
    options.app.routing(request, response);
  });
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!admit(request)) {
      refuseUpgrade(socket);
      return;
    }
    options.app.server.emit("upgrade", request, socket, head);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: LOOPBACK, port: options.port }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  host = `${LOOPBACK}:${port}`;
  origin = `http://${host}`;
  return {
    server,
    origin,
    signInUrl: `${origin}${SIGN_IN_PREFIX}${token}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
