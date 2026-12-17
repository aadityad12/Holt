/**
 * Runs `ownerctl publish` as the owner: `sudo -n -u <owner> <ownerctl> publish`
 * with the request as JSON on standard input. No shell, and no argument comes
 * from the request.
 */
import { spawn } from "node:child_process";
import { SUDO_PATH } from "../workspaces/agentctl.js";

/** Forking, pushing and opening the pull request, with waits for GitHub. */
export const OWNERCTL_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export interface OwnerctlCall {
  /** The Linux user to run as. */
  user: string;
  /** The installed `ownerctl`. */
  path: string;
  /** The JSON request. */
  stdin: string;
}

/** Resolves with what `ownerctl` printed. It prints JSON for a refusal too. */
export type OwnerctlRunner = (call: OwnerctlCall) => Promise<string>;

export class OwnerctlError extends Error {
  override readonly name = "OwnerctlError";
}

export type SpawnLike = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] },
) => ReturnType<typeof spawn>;

export function createOwnerctlRunner(
  options: { spawn?: SpawnLike; timeoutMs?: number } = {},
): OwnerctlRunner {
  const start: SpawnLike = options.spawn ?? ((file, args, o) => spawn(file, args, o));
  const timeoutMs = options.timeoutMs ?? OWNERCTL_TIMEOUT_MS;
  return ({ user, path, stdin }) =>
    new Promise<string>((resolve, reject) => {
      const child = start(SUDO_PATH, ["-n", "-u", user, path, "publish"], {
        env: { PATH: "/usr/bin:/bin" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (action: () => void): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        action();
      };
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish(() => {
          reject(new OwnerctlError("ownerctl did not finish in time"));
        });
      }, timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) {
          child.kill("SIGTERM");
          finish(() => {
            reject(new OwnerctlError("ownerctl printed too much"));
          });
          return;
        }
        out.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (err.length < 64) err.push(chunk);
      });
      child.on("error", (error) => {
        finish(() => {
          reject(new OwnerctlError(`ownerctl could not be run: ${error.message}`));
        });
      });
      child.on("close", () => {
        finish(() => {
          const printed = Buffer.concat(out).toString("utf8");
          if (printed.trim() !== "") {
            resolve(printed);
            return;
          }
          const lines = Buffer.concat(err).toString("utf8").split("\n");
          const line = lines.filter((text) => text.trim() !== "").at(-1) ?? "no answer";
          reject(new OwnerctlError(`ownerctl failed: ${line}`));
        });
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(stdin);
    });
}
