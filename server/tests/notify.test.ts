import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultExec, notifyReady, type ExecFn } from "../src/notify.js";
import { startServer } from "../src/runtime.js";
import { createLogCapture, getOverSocket, makeConfig, makeTempDir } from "./helpers.js";

describe("notifyReady", () => {
  it("runs systemd-notify --ready for this process when NOTIFY_SOCKET is set", async () => {
    const exec = vi.fn<ExecFn>(() => Promise.resolve());
    await notifyReady({ NOTIFY_SOCKET: "/run/systemd/notify" }, { warn: vi.fn() }, exec);
    expect(exec).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/systemd-notify",
      ["--ready", `--pid=${process.pid}`],
      5000,
      "/run/systemd/notify",
    );
  });

  it.each([{}, { NOTIFY_SOCKET: "" }])("does nothing when NOTIFY_SOCKET is %j", async (env) => {
    const exec = vi.fn<ExecFn>(() => Promise.resolve());
    await notifyReady(env, { warn: vi.fn() }, exec);
    expect(exec).not.toHaveBeenCalled();
  });

  it("logs a warning and does not throw when systemd-notify fails", async () => {
    const warn = vi.fn();
    const exec: ExecFn = () => Promise.reject(new Error("spawn failed"));
    await expect(notifyReady({ NOTIFY_SOCKET: "/x" }, { warn }, exec)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toContain("could not tell systemd");
  });

  it("defaultExec rejects when the program is missing", async () => {
    await expect(defaultExec("/nonexistent/holt-notify", [], 1000, "/x")).rejects.toThrow();
  });

  it("kills and reaps a notifier that ignores SIGTERM when its timeout expires", async () => {
    const file = join(makeTempDir(), "pid");
    const args = ["-c", 'trap "" TERM; echo $$ > "$1"; exec sleep 3', "sh", file];
    await expect(defaultExec("/bin/sh", args, 500, "/x")).rejects.toMatchObject({
      signal: "SIGKILL",
    });
    const pid = Number(readFileSync(file, "utf8").trim());
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });
});

describe("startServer and systemd readiness", () => {
  it("notifies only after the web socket answers, and returns once it has", async () => {
    const root = makeTempDir();
    const config = makeConfig(root);
    let healthzAtNotify: string | undefined;
    const notifyExec = vi.fn<ExecFn>(async () => {
      healthzAtNotify = (await getOverSocket(config.listen.web_socket, "/healthz")).body;
    });
    const server = await startServer(config, {
      env: { NOTIFY_SOCKET: "/run/systemd/notify" },
      logStream: createLogCapture().stream,
      notifyExec,
    });
    try {
      expect(notifyExec).toHaveBeenCalledTimes(1);
      expect(notifyExec.mock.calls[0]?.[1]).toEqual(["--ready", `--pid=${process.pid}`]);
      expect(healthzAtNotify).toBe('{"ok":true}');
    } finally {
      await server.close();
    }
  });

  it("notifies after the development TCP listener is up as well", async () => {
    const root = makeTempDir();
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const config = makeConfig(root, {
      listen: {
        web_socket: join(root, "web.sock"),
        agent_socket: join(root, "agent.sock"),
        dev_tcp: `127.0.0.1:${port}`,
      },
    });
    let tcpAtNotify: string | undefined;
    const server = await startServer(config, {
      env: { HOLT_DEV: "1", NOTIFY_SOCKET: "/run/systemd/notify" },
      logStream: createLogCapture().stream,
      notifyExec: async () => {
        tcpAtNotify = await (await fetch(`http://127.0.0.1:${port}/healthz`)).text();
      },
    });
    try {
      expect(tcpAtNotify).toBe('{"ok":true}');
    } finally {
      await server.close();
    }
  });

  it("does not notify when NOTIFY_SOCKET is unset", async () => {
    const notifyExec = vi.fn<ExecFn>(() => Promise.resolve());
    const server = await startServer(makeConfig(makeTempDir()), {
      env: {},
      logStream: createLogCapture().stream,
      notifyExec,
    });
    await server.close();
    expect(notifyExec).not.toHaveBeenCalled();
  });

  it("does not notify when start-up fails", async () => {
    const root = makeTempDir();
    const config = makeConfig(root, { data_dir: join(root, "absent") });
    const notifyExec = vi.fn<ExecFn>(() => Promise.resolve());
    await expect(
      startServer(config, {
        env: { NOTIFY_SOCKET: "/x" },
        logStream: createLogCapture().stream,
        notifyExec,
      }),
    ).rejects.toThrow();
    expect(notifyExec).not.toHaveBeenCalled();
  });

  it("keeps serving and logs a warning when the notification fails", async () => {
    const config = makeConfig(makeTempDir());
    const logs = createLogCapture();
    const server = await startServer(config, {
      env: { NOTIFY_SOCKET: "/x" },
      logStream: logs.stream,
      notifyExec: () => Promise.reject(new Error("no systemd-notify")),
    });
    try {
      expect((await getOverSocket(config.listen.web_socket, "/healthz")).status).toBe(200);
      const warning = logs
        .entries()
        .find((entry) => String(entry["msg"]).includes("could not tell systemd"));
      expect(warning).toBeDefined();
    } finally {
      await server.close();
    }
  });
});
