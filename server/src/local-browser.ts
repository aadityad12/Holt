import { execFileSync } from "node:child_process";
import { X509Certificate, createPrivateKey } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { createServer, type Server } from "node:https";
import type { Socket } from "node:net";
import { join } from "node:path";
import { createSecureContext, type SecureContextOptions } from "node:tls";
import type { AuditFn } from "./audit.js";
import { RefusalAudit } from "./auth/rules.js";
import {
  ConfigError,
  LOCAL_BROWSER_HOST,
  LOCAL_BROWSER_HOSTNAME,
  LOCAL_BROWSER_PORT,
  publishOwnerUser,
  type HoltConfig,
} from "./config.js";
import { rejectClientError, type HoltApp } from "./http.js";
import {
  LOOPBACK_ADDRESSES,
  localBrowserRequests,
  lookupLoopbackClientUid,
  type ClientUidLookup,
} from "./identity/loopback.js";
import {
  CONTENT_SECURITY_POLICY,
  FIXED_HEADERS,
  rawSecurityHeaderLines,
} from "./security-headers.js";

interface BrowserSettings {
  ownerUid: number;
  tls: SecureContextOptions;
}

function unixUid(user: string): number {
  const text = execFileSync("/usr/bin/id", ["-u", "--", user], {
    encoding: "utf8",
    timeout: 2000,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  const uid = Number(text);
  if (!/^\d{1,10}$/.test(text) || uid >= 0xffffffff) throw new Error("invalid uid");
  return uid;
}

/** Where provision.sh keeps the local certificate, its key and the authority. */
export const LOCAL_BROWSER_TLS_DIR = "/etc/holt/local-browser";

/** Ubuntu's first login UID. Below it are root and system users; 65534 is nobody. */
const FIRST_LOGIN_UID = 1000;
const NOBODY_UID = 65534;

/** Shared by start-up and holt-admin check. The CLI does not receive systemd's descriptors. */
export function checkLocalBrowser(
  config: HoltConfig,
  options: { tlsDir?: string; uidOf?: (user: string) => number } = {},
): BrowserSettings {
  const { tlsDir = LOCAL_BROWSER_TLS_DIR, uidOf = unixUid } = options;
  let ownerUid: number;
  try {
    ownerUid = uidOf(publishOwnerUser(config));
    if (
      ownerUid < FIRST_LOGIN_UID ||
      ownerUid === NOBODY_UID ||
      ownerUid === uidOf("agent") ||
      ownerUid === uidOf("holt")
    ) {
      throw new Error("reserved uid");
    }
  } catch {
    throw new ConfigError([
      "local_browser: the owner must be a login user with a UID of 1000 or more, other than nobody, agent and holt",
    ]);
  }
  try {
    const minimum = readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8").trim();
    if (!/^\d+$/.test(minimum) || Number(minimum) <= LOCAL_BROWSER_PORT) {
      throw new Error("unprivileged port");
    }
  } catch {
    throw new ConfigError([`local_browser: TCP port ${LOCAL_BROWSER_PORT} must be privileged`]);
  }
  try {
    for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) closeSync(openSync(file, "r"));
  } catch {
    throw new ConfigError(["local_browser: cannot read the Linux IPv4 and IPv6 TCP tables"]);
  }
  try {
    const ca = new X509Certificate(readFileSync(join(tlsDir, "ca.crt")));
    const cert = readFileSync(join(tlsDir, "server.crt"));
    const key = readFileSync(join(tlsDir, "server.key"));
    const leaf = new X509Certificate(cert);
    if (
      leaf.checkHost(LOCAL_BROWSER_HOSTNAME, { subject: "never", wildcards: false }) ===
        undefined ||
      !ca.ca ||
      !leaf.checkIssued(ca) ||
      !leaf.verify(ca.publicKey) ||
      !leaf.checkPrivateKey(createPrivateKey(key)) ||
      Date.now() < Date.parse(leaf.validFrom) ||
      Date.now() >= Date.parse(leaf.validTo) ||
      Date.now() < Date.parse(ca.validFrom) ||
      Date.now() >= Date.parse(ca.validTo)
    ) {
      throw new Error("invalid certificate");
    }
    const tls = { cert, key };
    createSecureContext(tls);
    return { ownerUid, tls };
  } catch {
    throw new ConfigError([
      `local_browser: missing or invalid TLS files in ${tlsDir}; run provision.sh`,
    ]);
  }
}

const LISTEN_VARIABLES = ["LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"] as const;

/**
 * Moves systemd's socket variables out of `env`, as sd_listen_fds(1) does, so
 * that no child takes descriptors 3 and 4 for its own. Node already marks
 * inherited descriptors close-on-exec at start-up (local-browser-fds.test.ts).
 */
export function takeListenVariables(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const taken: NodeJS.ProcessEnv = {};
  for (const name of LISTEN_VARIABLES) {
    taken[name] = env[name];
    delete env[name];
  }
  return taken;
}

/** Only PID 1 supplies these descriptors to the service. Never bind the port from Node. */
export function localBrowserFds(env: NodeJS.ProcessEnv): readonly number[] {
  if (
    env["LISTEN_PID"] !== String(process.pid) ||
    env["LISTEN_FDS"] !== "2" ||
    env["LISTEN_FDNAMES"] !== "holt-local:holt-local"
  ) {
    throw new ConfigError(["local_browser: start holt-local.socket before starting Holt"]);
  }
  return [3, 4];
}

export function createLocalBrowserListeners(
  app: HoltApp,
  settings: BrowserSettings,
  audit: AuditFn,
  lookup: ClientUidLookup = lookupLoopbackClientUid,
): Server[] {
  const refusals = new RefusalAudit(audit);
  const lastAdmission = new Map<string, number>();

  const hasLocalHost = (request: IncomingMessage): boolean => {
    const hosts = request.headersDistinct.host;
    if (hosts?.length === 1 && hosts[0] === LOCAL_BROWSER_HOST) {
      localBrowserRequests.add(request);
      return true;
    }
    refusals.record({
      check: "identity",
      reason: "local_host",
      peer: request.socket.remoteAddress ?? "",
      method: "HTTP",
      route: "(local browser)",
    });
    return false;
  };

  // Each descriptor is a separately bound AF_INET or AF_INET6 loopback socket.
  return LOOPBACK_ADDRESSES.map(() => {
    const server = createServer({ ...settings.tls, handshakeTimeout: 3000 }, (request, reply) => {
      if (hasLocalHost(request)) {
        app.routing(request, reply);
      } else {
        reply.writeHead(403, {
          ...FIXED_HEADERS,
          "content-security-policy": CONTENT_SECURITY_POLICY,
          "cache-control": "no-store",
          "content-type": "application/json",
        });
        reply.end('{"error":"forbidden"}');
      }
    });
    server.prependListener("connection", (socket: Socket) => {
      let uid: number | undefined;
      try {
        uid = lookup(socket);
      } catch {
        // An unavailable or unreadable kernel table is a refusal.
      }
      const peer = socket.remoteAddress ?? "";
      if (uid === undefined || uid === 0 || uid !== settings.ownerUid) {
        socket.destroy();
        refusals.record({
          check: "identity",
          reason: uid === undefined ? "local_unverified" : "local_uid",
          peer,
          method: "CONNECT",
          route: "(local browser)",
        });
        return;
      }
      const now = Date.now();
      const last = lastAdmission.get(peer);
      if (last === undefined || now - last >= 60_000 || now < last) {
        lastAdmission.set(peer, now);
        audit({ actor: "system", action: "local_browser.admitted", result: "ok", peer });
      }
    });
    server.on("upgrade", (request, socket, head: Buffer) => {
      if (!hasLocalHost(request)) {
        socket.end(
          `HTTP/1.1 403 Forbidden\r\n${rawSecurityHeaderLines()}Connection: close\r\n\r\n`,
        );
      } else if (!app.server.emit("upgrade", request, socket, head)) {
        socket.destroy();
      }
    });
    server.on("clientError", (error, socket) => {
      rejectClientError(app.log, error, socket);
    });
    return server;
  });
}

export async function listenOnLocalBrowser(server: Server, fd: number): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    const onError = (): void =>
      reject(new ConfigError(["local_browser: cannot use holt-local.socket"]));
    server.once("error", onError);
    server.listen({ fd }, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (
    address === null ||
    typeof address === "string" ||
    address.port !== LOCAL_BROWSER_PORT ||
    (address.address !== LOOPBACK_ADDRESSES[0] && address.address !== LOOPBACK_ADDRESSES[1])
  ) {
    throw new ConfigError([
      "local_browser: holt-local.socket must listen on the two loopback addresses",
    ]);
  }
  return address.address;
}
