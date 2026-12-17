import { isSessionId } from "@holt/shared";
import { AGENTCTL_PATH, SUDO_PATH } from "../workspaces/agentctl.js";

/** One pseudo-terminal: the process on its far side prints bytes and reads input. */
export interface PtyHandle {
  /** Output, as raw bytes: never decoded, so a character cut by a chunk survives. */
  onData(listener: (data: Uint8Array) => void): void;
  /** The process ended. Called once. */
  onExit(listener: (exitCode: number | null) => void): void;
  write(data: Uint8Array | string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface PtySpawnOptions {
  /** `holt-` and eight hex digits: the tmux session to attach to. */
  name: string;
  cols: number;
  rows: number;
}

/** Starts the attach of a tmux session. Tests inject a fake. */
export interface PtyFactory {
  spawn(options: PtySpawnOptions): Promise<PtyHandle>;
}

/** What the real factory needs from node-pty, so a test can name it. */
export interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name: string;
      cols: number;
      rows: number;
      cwd: string;
      env: Record<string, string>;
      encoding: null;
    },
  ): {
    onData(listener: (data: Buffer | string) => void): unknown;
    onExit(listener: (event: { exitCode: number }) => void): unknown;
    write(data: string | Buffer): void;
    resize(cols: number, rows: number): void;
    kill(signal?: string): void;
    destroy?(): void;
  };
}

const ATTACH_ENV: Readonly<Record<string, string>> = {
  PATH: "/usr/bin:/bin",
  TERM: "xterm-256color",
  LANG: "C.UTF-8",
};

async function loadNodePty(): Promise<NodePtyModule> {
  const imported = (await import("node-pty")) as unknown as NodePtyModule & {
    default?: NodePtyModule;
  };
  return typeof imported.spawn === "function" ? imported : (imported.default ?? imported);
}

/**
 * Runs one program in a new pseudo-terminal made by node-pty, with a fixed
 * environment that takes nothing from the server's. node-pty is a native module
 * and is loaded when the first terminal opens, so a server without it still
 * runs everything else.
 */
export async function spawnInPty(
  command: { file: string; args: string[] },
  size: { cols: number; rows: number },
  load: () => Promise<NodePtyModule> = loadNodePty,
): Promise<PtyHandle> {
  const pty = await load();
  const child = pty.spawn(command.file, command.args, {
    name: "xterm-256color",
    cols: size.cols,
    rows: size.rows,
    cwd: "/",
    env: { ...ATTACH_ENV },
    // Raw bytes, not strings: the history is a byte buffer.
    encoding: null,
  });
  return {
    onData(listener) {
      child.onData((data) => {
        listener(typeof data === "string" ? Buffer.from(data, "utf8") : data);
      });
    },
    onExit(listener) {
      child.onExit((event) => {
        listener(event.exitCode);
      });
    },
    write: (data) => {
      child.write(typeof data === "string" ? data : Buffer.from(data));
    },
    resize: (c, r) => {
      child.resize(c, r);
    },
    kill: () => {
      if (child.destroy !== undefined) child.destroy();
      else child.kill();
    },
  };
}

/**
 * The real factory: `sudo -n -u agent agentctl attach <name>` in a PTY, so the
 * tmux client runs as `agent`, never as `holt`.
 */
export function createNodePtyFactory(
  options: { load?: () => Promise<NodePtyModule> } = {},
): PtyFactory {
  return {
    async spawn({ name, cols, rows }) {
      if (!isSessionId(name)) {
        throw new Error("bad session name");
      }
      return spawnInPty(
        { file: SUDO_PATH, args: ["-n", "-u", "agent", AGENTCTL_PATH, "attach", name] },
        { cols, rows },
        options.load,
      );
    },
  };
}
