/**
 * Holt's calls into the tmux sessions, through the one sudo rule that lets
 * `holt` run `agentctl` as `agent`. No shell is involved: every call is an
 * argument list, and what the session runs goes to `agentctl start` as JSON on
 * its standard input.
 */
import { execFile } from "node:child_process";
import { isSessionId } from "@holt/shared";
import { z } from "zod";
import { redactText } from "../redact.js";
import { AGENTCTL_PATH, AgentctlError, SUDO_PATH } from "../workspaces/agentctl.js";

export const START_TIMEOUT_MS = 30_000;
export const CONTROL_TIMEOUT_MS = 30_000;
export const CAPTURE_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_CHARS = 300;

/** A tmux session as `agentctl list` and `agentctl status` report it. */
const sessionInfoSchema = z.object({
  name: z.string().refine(isSessionId),
  /** `missing` only in the answer of `status`. */
  state: z.enum(["running", "dead", "missing"]),
  /** What the agent exited with; null while it runs, or when tmux did not say. */
  exit_code: z.number().int().nullable(),
});

const listSchema = z.object({
  sessions: z.array(sessionInfoSchema.refine((info) => info.state !== "missing")),
});

export type TmuxSessionInfo = z.infer<typeof sessionInfoSchema>;

export interface StartRequest {
  /** `holt-<8 hex digits>`: the session's id and the name of its tmux session. */
  id: string;
  /** The clone the agent works in. */
  dir: string;
  provider: string;
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
}

/** What the sessions code needs from `agentctl`. Tests inject a fake. */
export interface SessionRunner {
  start(request: StartRequest): Promise<void>;
  /** Ends the tmux session. Fine when it is already gone. */
  stop(id: string): Promise<void>;
  list(): Promise<TmuxSessionInfo[]>;
  /** The session, or `missing` when tmux has none of that name. */
  status(id: string): Promise<TmuxSessionInfo>;
  /** The pane's text with its colors, up to 2000 lines back. */
  capture(id: string): Promise<string>;
}

export type SessionExecFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; input?: string },
) => Promise<{ stdout: string }>;

const runFile: SessionExecFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...args],
      {
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        env: options.env,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error === null) {
          resolve({ stdout });
        } else {
          reject(error);
        }
      },
    );
    // The child may exit before it reads all of its input.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
  });

/** The last line agentctl wrote, which says what went wrong. */
function reason(error: unknown): string {
  const { stderr, killed } = error as { stderr?: unknown; killed?: unknown };
  if (killed === true) {
    return "it did not finish in time";
  }
  const lines = typeof stderr === "string" ? stderr.split("\n") : [];
  const line = lines.filter((text) => text !== "" && !text.startsWith("usage:")).at(-1);
  const message = line ?? (error instanceof Error ? error.message : String(error));
  return redactText(message)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_ERROR_CHARS);
}

export function createSessionRunner(options: { execFile?: SessionExecFn } = {}): SessionRunner {
  const exec = options.execFile ?? runFile;

  async function run(args: readonly string[], timeout: number, input?: string): Promise<string> {
    try {
      const { stdout } = await exec(SUDO_PATH, ["-n", "-u", "agent", AGENTCTL_PATH, ...args], {
        timeout,
        maxBuffer: MAX_OUTPUT_BYTES,
        env: { PATH: "/usr/bin:/bin" },
        ...(input === undefined ? {} : { input }),
      });
      return stdout;
    } catch (error) {
      throw new AgentctlError(`agentctl ${args[0] ?? ""} failed: ${reason(error)}`, {
        cause: error,
      });
    }
  }

  function json(printed: string, what: string): unknown {
    try {
      return JSON.parse(printed);
    } catch {
      throw new AgentctlError(`agentctl ${what} did not print JSON`);
    }
  }

  function named(id: string): string {
    if (!isSessionId(id)) {
      throw new AgentctlError("bad session name");
    }
    return id;
  }

  return {
    async start(request) {
      const name = named(request.id);
      const body = JSON.stringify({ argv: request.argv, env: request.env });
      await run(["start", name, request.dir, request.provider], START_TIMEOUT_MS, body);
    },
    async stop(id) {
      await run(["stop", named(id)], CONTROL_TIMEOUT_MS);
    },
    async list() {
      const parsed = listSchema.safeParse(json(await run(["list"], CONTROL_TIMEOUT_MS), "list"));
      if (!parsed.success) {
        throw new AgentctlError("agentctl list did not print a list of sessions");
      }
      return parsed.data.sessions;
    },
    async status(id) {
      const name = named(id);
      const parsed = sessionInfoSchema.safeParse(
        json(await run(["status", name], CONTROL_TIMEOUT_MS), "status"),
      );
      if (!parsed.success || parsed.data.name !== name) {
        throw new AgentctlError("agentctl status did not print a session");
      }
      return parsed.data;
    },
    capture(id) {
      return run(["capture", named(id)], CAPTURE_TIMEOUT_MS);
    },
  };
}
