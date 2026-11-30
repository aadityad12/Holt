import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const fixture = (name: string): string =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

/**
 * The time budget of a test that runs child processes. A test starts its
 * children (READY_TIMEOUT_MS, in parallel), waits for them to finish
 * (EXIT_TIMEOUT_MS), and then cleans up (kill and reap, well inside
 * CLEANUP_MARGIN_MS). The three must fit in the test timeout, or vitest would
 * give up in the middle of a wait and skip the cleanup that kills the children.
 */
/** How long a child may take to print its ready line. Includes starting tsx. */
export const READY_TIMEOUT_MS = 8_000;
/** How long children that were told to finish may take to exit. */
export const EXIT_TIMEOUT_MS = 8_000;
/** Time kept back for killing and reaping children after a failed wait. */
export const CLEANUP_MARGIN_MS = 5_000;
/** The vitest timeout for a test that uses children. */
export const CHILD_TEST_TIMEOUT_MS = 30_000;

export const fixtureTimeout = { timeout: EXIT_TIMEOUT_MS, killSignal: "SIGKILL" } as const;

/** Leaves a socket file behind by exiting without closing the listener. */
export function leaveStaleSocket(path: string): void {
  execFileSync(
    process.execPath,
    [
      "-e",
      "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))",
      path,
    ],
    fixtureTimeout,
  );
}

/** Rejects with `message` if `work` is still pending after `ms`. The timer never outlives the call. */
export async function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${message} within ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export interface Child {
  stdout: () => string;
  stderr: () => string;
  /** The exit code. null when the child was killed by a signal. */
  exited: Promise<number | null>;
  waitForOutput: (text: string) => Promise<void>;
  /** Writes one line to the child's stdin. Ignored once the child has gone. */
  send: (line: string) => void;
  /** Kills the child if it still runs, and waits until it is gone. */
  dispose: () => Promise<void>;
}

/**
 * Starts a child process and resolves once it printed `readyText`. Rejects if
 * the child cannot be spawned, exits (or is killed by a signal) before that,
 * or takes longer than READY_TIMEOUT_MS. A child that failed to become ready
 * is killed and reaped before the rejection.
 */
export async function startChild(
  script: string,
  args: string[],
  withTsx: boolean,
  readyText: string,
  readyTimeoutMs = READY_TIMEOUT_MS,
): Promise<Child> {
  const child = spawn(
    process.execPath,
    [...(withTsx ? ["--import", "tsx"] : []), script, ...args],
    {
      env: { PATH: process.env["PATH"] ?? "" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  let spawnError: Error | undefined;
  let finished = false;
  const waiters: (() => void)[] = [];
  const wakeAll = (): void => {
    for (const wake of waiters.splice(0)) {
      wake();
    }
  };
  // A child that exits first must not turn a late write into an unhandled error.
  child.stdin.on("error", () => undefined);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    wakeAll();
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((resolve) => {
    // "close" fires after exit and after stdio has drained. It fires with a
    // null code when a signal ended the child, and after a failed spawn.
    child.on("close", (code) => {
      finished = true;
      wakeAll();
      resolve(code);
    });
    child.on("error", (error) => {
      spawnError = error;
      finished = true;
      wakeAll();
      resolve(null);
    });
  });

  const waitForOutput = async (text: string): Promise<void> => {
    const deadline = Date.now() + readyTimeoutMs;
    while (!stdout.includes(text)) {
      if (spawnError !== undefined) {
        throw new Error(`child could not start: ${spawnError.message}`);
      }
      if (finished) {
        throw new Error(`child exited before printing ${text}: ${stderr}`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`child did not print ${text} within ${readyTimeoutMs} ms: ${stderr}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  const send = (line: string): void => {
    if (!finished) {
      child.stdin.write(`${line}\n`);
    }
  };
  const dispose = async (): Promise<void> => {
    if (!finished) {
      child.kill("SIGKILL");
    }
    await withDeadline(exited, CLEANUP_MARGIN_MS, "child did not close after SIGKILL");
  };

  const handle: Child = {
    stdout: () => stdout,
    stderr: () => stderr,
    exited,
    waitForOutput,
    send,
    dispose,
  };
  try {
    await waitForOutput(readyText);
  } catch (error) {
    await dispose();
    throw error;
  }
  return handle;
}
