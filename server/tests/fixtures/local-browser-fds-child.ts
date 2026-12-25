// Run by local-browser-fds.test.ts the way systemd starts Holt: two listening
// sockets on descriptors 3 and 4 and the LISTEN_* variables. It serves them as
// Holt does, starts children the ways Holt does, and prints one JSON line with
// what each child could see.
import { execFile, spawn } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import type { HoltApp } from "../../src/http.js";
import {
  createLocalBrowserListeners,
  localBrowserFds,
  takeListenVariables,
} from "../../src/local-browser.js";
import { spawnInPty } from "../../src/terminal/pty.js";

// What each child prints: its open descriptors and its environment.
const REPORT = "ls -l /proc/self/fd; env";

const fds = localBrowserFds(takeListenVariables(process.env));
const servers = createLocalBrowserListeners(
  {} as HoltApp,
  { ownerUid: -1, tls: {} },
  () => ({ ok: false }),
  () => undefined,
);
await Promise.all(
  servers.map(
    (server, index) =>
      new Promise<void>((resolve) => server.listen({ fd: fds[index] }, () => resolve())),
  ),
);

const pty = (): Promise<string> =>
  spawnInPty({ file: "/bin/sh", args: ["-c", REPORT] }, { cols: 200, rows: 50 }).then(
    (handle) =>
      new Promise<string>((resolve) => {
        let output = "";
        handle.onData((data) => {
          output += Buffer.from(data).toString("utf8");
        });
        // node-pty can report the exit before the last output arrives.
        handle.onExit(() => setTimeout(() => resolve(output), 200));
      }),
  );

const children = {
  // execFile with no env, as checkLocalBrowser runs /usr/bin/id: the server's own environment.
  inherited: (await promisify(execFile)("/bin/sh", ["-c", REPORT])).stdout,
  // A fixed environment, as agentctl.ts and chat/process.ts spawn sudo.
  spawned: await new Promise<string>((resolve) => {
    let output = "";
    const child = spawn("/bin/sh", ["-c", REPORT], { env: { PATH: "/usr/bin:/bin" } });
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("close", () => resolve(output));
  }),
  pty: await pty(),
};

process.stdout.write(
  `${JSON.stringify({
    ports: servers.map((server) => (server.address() as AddressInfo).port),
    sockets: fds.map((fd) => readlinkSync(`/proc/self/fd/${fd}`)),
    flags: fds.map(
      (fd) => /^flags:\s+(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1],
    ),
    children,
  })}\n`,
);
for (const server of servers) server.close();
