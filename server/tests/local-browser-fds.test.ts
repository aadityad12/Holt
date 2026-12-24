import { spawn } from "node:child_process";
import { createServer, type AddressInfo, type Server } from "node:net";
import { describe, expect, it } from "vitest";
import { CHILD_TEST_TIMEOUT_MS, fixture, withDeadline } from "./child-helper.js";
import { closeServer } from "../src/sockets.js";

interface Report {
  ports: number[];
  sockets: string[];
  flags: string[];
  children: Record<"inherited" | "spawned" | "pty", string>;
}

const O_CLOEXEC = 0o2000000;

async function listening(host: string): Promise<{ server: Server; fd: number; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen({ host, port: 0, ipv6Only: true }, resolve));
  const fd = (server as Server & { _handle: { fd: number } })._handle.fd;
  return { server, fd, port: (server.address() as AddressInfo).port };
}

/** Starts the fixture as systemd starts Holt: the sockets on 3 and 4, and LISTEN_PID its own PID. */
async function runAsSystemdWould(): Promise<{ report: Report; ports: number[] }> {
  const sockets = [await listening("127.0.0.1"), await listening("::1")];
  try {
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        'export LISTEN_PID=$$ LISTEN_FDS=2 LISTEN_FDNAMES=holt-local:holt-local; exec "$@"',
        "sh",
        process.execPath,
        "--import",
        "tsx",
        fixture("local-browser-fds-child.ts"),
      ],
      {
        env: { PATH: process.env["PATH"] ?? "" },
        stdio: ["ignore", "pipe", "pipe", sockets[0]!.fd, sockets[1]!.fd],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const code = await withDeadline(
      new Promise<number | null>((resolve) => child.on("close", resolve)),
      20_000,
      "the fixture did not finish",
    ).finally(() => child.kill("SIGKILL"));
    expect(code, stderr).toBe(0);
    return { report: JSON.parse(stdout) as Report, ports: sockets.map(({ port }) => port) };
  } finally {
    await Promise.all(sockets.map(({ server }) => closeServer(server)));
  }
}

describe("the local browser sockets from systemd", () => {
  it(
    "are close-on-exec, and no child holds them or sees the LISTEN_* variables",
    async () => {
      const { report, ports } = await runAsSystemdWould();
      // The fixture really served the inherited sockets.
      expect(report.ports).toEqual(ports);
      for (const socket of report.sockets) expect(socket).toMatch(/^socket:\[\d+\]$/);
      for (const flags of report.flags) expect(Number.parseInt(flags, 8) & O_CLOEXEC).not.toBe(0);

      for (const [name, output] of Object.entries(report.children)) {
        // The report ran: it listed the child's own descriptors and environment.
        expect(output, name).toContain("PATH=");
        expect(output, name).toMatch(/ 0 -> /);
        for (const socket of report.sockets) expect(output, name).not.toContain(socket);
        expect(output, name).not.toMatch(/^LISTEN_/m);
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );
});
