import { describe, expect, it, vi } from "vitest";
import { createNodePtyFactory, type NodePtyModule } from "../src/terminal/pty.js";
import { AGENTCTL_PATH, SUDO_PATH } from "../src/workspaces/agentctl.js";
import { SESSION } from "./terminal-helpers.js";

describe("createNodePtyFactory", () => {
  it("rejects anything that is not a session id", async () => {
    const load = vi.fn<() => Promise<NodePtyModule>>();
    const factory = createNodePtyFactory({ load });
    await expect(factory.spawn({ name: "../bad", cols: 80, rows: 24 })).rejects.toThrow(
      "bad session name",
    );
    expect(load).not.toHaveBeenCalled();
  });

  it("destroys the PTY master when supported", async () => {
    const child = {
      onData: vi.fn(),
      onExit: vi.fn(),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      destroy: vi.fn(),
    };
    const factory = createNodePtyFactory({ load: async () => ({ spawn: () => child }) });
    const pty = await factory.spawn({ name: SESSION, cols: 80, rows: 24 });
    pty.kill();
    expect(child.destroy).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("spawns sudo -n -u agent agentctl attach <session> with raw bytes and forwards events", async () => {
    let dataCb: ((data: Buffer | string) => void) | undefined;
    let exitCb: ((event: { exitCode: number }) => void) | undefined;
    const child = {
      onData: vi.fn((cb: (data: Buffer | string) => void) => {
        dataCb = cb;
      }),
      onExit: vi.fn((cb: (event: { exitCode: number }) => void) => {
        exitCb = cb;
      }),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
    };
    const spawn = vi.fn(() => child);
    const factory = createNodePtyFactory({
      load: async () => ({ spawn }),
    });

    const pty = await factory.spawn({ name: SESSION, cols: 100, rows: 32 });
    expect(spawn).toHaveBeenCalledWith(
      SUDO_PATH,
      ["-n", "-u", "agent", AGENTCTL_PATH, "attach", SESSION],
      {
        name: "xterm-256color",
        cols: 100,
        rows: 32,
        cwd: "/",
        env: {
          PATH: "/usr/bin:/bin",
          TERM: "xterm-256color",
          LANG: "C.UTF-8",
        },
        encoding: null,
      },
    );

    const received: Uint8Array[] = [];
    const exits: Array<number | null> = [];
    pty.onData((chunk) => received.push(chunk));
    pty.onExit((code) => exits.push(code));

    dataCb?.(Buffer.from([0x61, 0x62]));
    dataCb?.("cd");
    expect(received.map((b) => Buffer.from(b).toString("utf8"))).toEqual(["ab", "cd"]);

    pty.write("hello");
    pty.write(new Uint8Array([0x03]));
    expect(child.write).toHaveBeenNthCalledWith(1, "hello");
    expect(child.write).toHaveBeenNthCalledWith(2, Buffer.from([0x03]));

    pty.resize(120, 40);
    expect(child.resize).toHaveBeenCalledWith(120, 40);

    pty.kill();
    expect(child.kill).toHaveBeenCalledTimes(1);

    exitCb?.({ exitCode: 0 });
    expect(exits).toEqual([0]);
  });
});
