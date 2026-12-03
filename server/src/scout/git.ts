import { spawn } from "node:child_process";

export interface GitRunOptions {
  /** The whole environment of the process. Nothing is inherited. */
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Aborting stops the command. */
  signal: AbortSignal;
  /** The program to run. Defaults to `git` found on `env.PATH`. */
  command?: string;
  /** How long after SIGTERM the process group gets SIGKILL. */
  killGraceMs?: number;
}

/** Runs one git command and returns its standard output. */
export type GitRunner = (args: readonly string[], options: GitRunOptions) => Promise<string>;

/** The most output kept per stream. The commands Holt runs print little. */
const MAX_OUTPUT_CHARS = 16 * 1024;

/**
 * Runs git with an argument array, never through a shell. The command gets its
 * own process group, so a timeout or an abort also stops the helpers git
 * starts (git-remote-https, askpass). The promise settles only once they are gone.
 */
export const runGit: GitRunner = (args, options) =>
  new Promise((resolve, reject) => {
    const { env, timeoutMs, signal, command = "git", killGraceMs = 2_000 } = options;
    if (signal.aborted) {
      reject(new Error("git was aborted"));
      return;
    }
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let stopped: "timed out" | "was aborted" | undefined;
    let spawnError: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-MAX_OUTPUT_CHARS);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_OUTPUT_CHARS);
    });
    const killGroup = (name: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined) {
          process.kill(-child.pid, name);
        }
      } catch {
        // The group has already gone.
      }
    };
    const stop = (reason: "timed out" | "was aborted"): void => {
      if (stopped !== undefined) {
        return;
      }
      stopped = reason;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => {
        killGroup("SIGKILL");
      }, killGraceMs);
    };
    const onAbort = (): void => {
      stop("was aborted");
    };
    const timer = setTimeout(() => {
      stop("timed out");
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (code, killedBy) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", onAbort);
      if (stopped !== undefined) {
        reject(new Error(`git ${stopped}`));
      } else if (spawnError !== undefined) {
        reject(new Error(`git could not run: ${spawnError.message}`));
      } else if (code !== 0) {
        reject(new Error(`git exited with ${code ?? killedBy}: ${stderr.trim()}`));
      } else {
        resolve(stdout);
      }
    });
  });
