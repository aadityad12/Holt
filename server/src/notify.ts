import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Where systemd-notify is installed. The unit runs with a fixed environment, so no PATH lookup. */
const SYSTEMD_NOTIFY = "/usr/bin/systemd-notify";

/** How long systemd-notify may take before it is killed. It only sends one datagram. */
const NOTIFY_TIMEOUT_MS = 5_000;

/**
 * Runs `file` with `args`. Rejects when it fails or runs past `timeoutMs`.
 * Injected in tests.
 */
export type ExecFn = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
  socket: string,
) => Promise<void>;

export const defaultExec: ExecFn = async (file, args, timeoutMs, socket) => {
  await execFileAsync(file, args, {
    env: { NOTIFY_SOCKET: socket },
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
};

/** Notify systemd after binding the listeners. A helper failure leaves the listeners serving. */
export async function notifyReady(
  env: NodeJS.ProcessEnv,
  log: { warn: (fields: object, message: string) => void },
  exec: ExecFn = defaultExec,
): Promise<void> {
  const socket = env["NOTIFY_SOCKET"];
  if (socket === undefined || socket === "") {
    return;
  }
  try {
    await exec(SYSTEMD_NOTIFY, ["--ready", `--pid=${process.pid}`], NOTIFY_TIMEOUT_MS, socket);
  } catch (error) {
    log.warn(
      { err: error },
      "could not tell systemd the server is ready; systemctl start may report a timeout",
    );
  }
}
