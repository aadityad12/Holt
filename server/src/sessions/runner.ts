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
/** Matches agentctl's cap on a raw transcript. */
export const EXPORT_MAX_BYTES = 32 * 1024 * 1024;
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
  /**
   * The raw transcript as text, or null when agentctl has none.
   * `id` is `holt-` plus eight hex digits, or the eight digits alone.
   */
  exportTranscript(id: string): Promise<string | null>;
  /** Removes the raw transcript. Fine when it is already gone. */
  deleteTranscript(id: string): Promise<void>;
}

/** agentctl exits 3 when `export-transcript` has no file. That is not a failure. */
class TranscriptMissing extends Error {
  override readonly name = "TranscriptMissing";
}

export type SessionExecFn = (
  file: string,
  args: readonly string[],
  options: {
    timeout: number;
    maxBuffer: number;
    env: NodeJS.ProcessEnv;
    input?: string;
    raw?: boolean;
  },
) => Promise<{ stdout: string | Buffer }>;

const runFile: SessionExecFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...args],
      {
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        env: options.env,
        encoding: "buffer",
      },
      (error, stdout) => {
        if (error === null) {
          resolve({ stdout: options.raw === true ? stdout : stdout.toString("utf8") });
        } else {
          reject(error);
        }
      },
    );
    // The child may exit before it reads all of its input.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
  });

/** Eight lower-case hex digits: the transcript's name, from a session id or alone. */
export function transcriptId(id: string): string {
  const id8 = id.startsWith("holt-") ? id.slice("holt-".length) : id;
  if (!/^[0-9a-f]{8}$/.test(id8)) {
    throw new AgentctlError("bad session id");
  }
  return id8;
}

function commandStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number") {
    return status;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" ? code : undefined;
}

/** The last line agentctl wrote, which says what went wrong. */
function reason(error: unknown): string {
  const { stderr, killed } = error as { stderr?: unknown; killed?: unknown };
  if (killed === true) {
    return "it did not finish in time";
  }
  const text = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : stderr;
  const lines = typeof text === "string" ? text.split("\n") : [];
  const line = lines.filter((text) => text !== "" && !text.startsWith("usage:")).at(-1);
  const message = line ?? (error instanceof Error ? error.message : String(error));
  return redactText(message)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_ERROR_CHARS);
}

export function createSessionRunner(options: { execFile?: SessionExecFn } = {}): SessionRunner {
  const exec = options.execFile ?? runFile;

  async function run(
    args: readonly string[],
    timeout: number,
    input?: string,
    maxBuffer = MAX_OUTPUT_BYTES,
    raw = false,
  ): Promise<string> {
    try {
      const { stdout } = await exec(SUDO_PATH, ["-n", "-u", "agent", AGENTCTL_PATH, ...args], {
        timeout,
        maxBuffer,
        raw,
        env: { PATH: "/usr/bin:/bin" },
        ...(input === undefined ? {} : { input }),
      });
      return typeof stdout === "string" ? stdout : stdout.toString("utf8");
    } catch (error) {
      if (commandStatus(error) === 3) {
        throw new TranscriptMissing();
      }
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
    async exportTranscript(id) {
      try {
        return await run(
          ["export-transcript", transcriptId(id)],
          CONTROL_TIMEOUT_MS,
          undefined,
          EXPORT_MAX_BYTES,
          true,
        );
      } catch (error) {
        if (error instanceof TranscriptMissing) {
          return null;
        }
        throw error;
      }
    },
    async deleteTranscript(id) {
      await run(["delete-transcript", transcriptId(id)], CONTROL_TIMEOUT_MS);
    },
  };
}
