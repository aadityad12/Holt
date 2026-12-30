/**
 * The local browser listener (docs/operations.md, "Use a browser on this
 * computer") in a real Chromium: Holt's own app and listener from server/dist,
 * a certificate for holt.internal, and the kernel's client UID with this
 * test's own UID as the owner. Chromium maps holt.internal:844 to the test
 * port, so Host and Origin are exactly what the owner's browser sends.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect, test } from "@playwright/test";

/** Loaded when the test runs and typed from the source, so that a typecheck needs no build. */
async function built<T>(module: string): Promise<T> {
  return (await import(new URL(`../../server/dist/${module}.js`, import.meta.url).href)) as T;
}
const { createAudit } = await built<typeof import("../../server/src/audit.js")>("audit");
const { createPairingCode } =
  await built<typeof import("../../server/src/auth/pairing.js")>("auth/pairing");
const { openDatabase } = await built<typeof import("../../server/src/db.js")>("db");
const { buildApp } = await built<typeof import("../../server/src/http.js")>("http");
const { InboxService } =
  await built<typeof import("../../server/src/inbox/service.js")>("inbox/service");
const { createLocalBrowserListeners } =
  await built<typeof import("../../server/src/local-browser.js")>("local-browser");
const { createLogger } = await built<typeof import("../../server/src/logger.js")>("logger");
const { migrate } = await built<typeof import("../../server/src/migrate.js")>("migrate");
const { TerminalHub } =
  await built<typeof import("../../server/src/terminal/hub.js")>("terminal/hub");

const ORIGIN = "https://holt.internal:844";
const SESSION = "holt-0a1b2c3d";

function certificate(dir: string): { cert: Buffer; key: Buffer } {
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"],
      ...[
        "-days",
        "1",
        "-subj",
        "/CN=holt.internal",
        "-addext",
        "subjectAltName=DNS:holt.internal",
      ],
      ...["-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")],
    ],
    { stdio: "ignore" },
  );
  return { cert: readFileSync(join(dir, "cert.pem")), key: readFileSync(join(dir, "key.pem")) };
}

test("the owner pairs, loads the app, opens a WebSocket and writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "holt-local-browser-"));
  mkdirSync(join(dir, "data"), { mode: 0o700 });
  const tls = certificate(dir);
  const db = openDatabase(join(dir, "data"));
  migrate(db);
  const logger = createLogger("error");
  const audit = createAudit({ db, logger });
  const session = { id: SESSION, status: "running", tmux_name: SESSION, mode: "pair" };
  const pty = {
    onData: () => undefined,
    onExit: () => undefined,
    write: () => undefined,
    resize: () => undefined,
    kill: () => undefined,
  };
  const app = buildApp({
    db,
    logger,
    webDistDir: join(import.meta.dirname, "..", "dist"),
    signIn: {
      publicOrigin: "https://holt.example.ts.net",
      identity: { check: async () => ({ ok: false, peer: "", reason: "own_node" }) },
      audit,
      localBrowserEnabled: true,
    },
    inbox: InboxService.open({
      db,
      audit,
      sessions: {
        providers: () => [],
        models: () => [],
        hasCapacity: () => false,
        run: () => Promise.reject(new Error("no providers")),
      },
    })!,
    terminal: {
      hub: new TerminalHub({
        factory: { spawn: async () => pty },
        sessions: {
          get: (id: string) => (id === SESSION ? session : undefined),
          attachViewer: async () => ({ ok: true, session }),
          detachViewer: () => undefined,
        } as unknown as ConstructorParameters<typeof TerminalHub>[0]["sessions"],
        capture: async () => "",
        audit,
        ringBytes: 4096,
        maxViewers: 5,
      }),
    },
  });
  await app.ready();
  // The real kernel lookup, with this process's UID as the owner's.
  const [server] = createLocalBrowserListeners(app, { ownerUid: process.getuid!(), tls }, audit);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const port = (server!.address() as AddressInfo).port;
  const spki = createHash("sha256")
    .update(createPublicKey(tls.cert).export({ type: "spki", format: "der" }))
    .digest("base64");
  const browser = await chromium.launch({
    args: [
      `--host-resolver-rules=MAP holt.internal:844 127.0.0.1:${port}`,
      `--ignore-certificate-errors-spki-list=${spki}`,
    ],
  });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/`);
    await expect(page).toHaveURL(`${ORIGIN}/pair`);
    await page.fill("#code", createPairingCode(db, audit, "admin:test", {}).code);
    await page.click("button[type=submit]");
    await expect(page).toHaveURL(`${ORIGIN}/`);
    const cookie = (await context.cookies(ORIGIN)).find(
      (entry) => entry.name === "__Host-holt_session",
    );
    expect(cookie).toMatchObject({ secure: true, httpOnly: true, sameSite: "Lax", path: "/" });

    await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();
    expect(
      await page.evaluate(async () => (await navigator.serviceWorker.ready).active?.scriptURL),
    ).toBe(`${ORIGIN}/sw.js`);
    expect(
      await page.evaluate(
        (id) =>
          new Promise<string>((resolve) => {
            const socket = new WebSocket(`wss://holt.internal:844/ws/terminal/${id}`);
            socket.onmessage = (event) => {
              resolve(JSON.parse(String(event.data)).type as string);
              socket.close();
            };
            socket.onclose = () => resolve("closed");
          }),
        SESSION,
      ),
    ).toBe("hello");
    expect(
      await page.evaluate(async () => {
        const response = await fetch("/api/inbox", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "a made-up note" }),
        });
        return response.status;
      }),
    ).toBe(201);
    expect(db.prepare("SELECT count(*) AS n FROM inbox_items").get()).toEqual({ n: 1 });

    // A second browser starts without a cookie and should get back to the shared chat.
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
    const chat = `/work/${SESSION}/chat`;
    await phone.goto(ORIGIN + chat);
    await expect(phone).toHaveURL(`${ORIGIN}/pair?next=${encodeURIComponent(chat)}`);
    const code = createPairingCode(db, audit, "admin:test", {}).code;
    await phone.getByLabel("Pairing code").fill(code);
    await phone.getByRole("button", { name: "Pair" }).click();
    await expect(phone).toHaveURL(ORIGIN + chat);
    await phone.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server!.close(resolve));
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
