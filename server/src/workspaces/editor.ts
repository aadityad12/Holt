/**
 * The files of a clone, for the owner's editor. `agentctl` runs as `agent`, the user the files
 * belong to, and follows no symlink. A save replaces one file, and only the version the owner
 * has seen, so neither side loses what the other wrote. No shell is involved.
 */
import { spawn } from "node:child_process";
import {
  fileContentSchema,
  fileListSchema,
  fileVersionSchema,
  MAX_EDIT_BYTES,
  saveFileResponseSchema,
  type FileContent,
  type FileList,
  type SaveFileResponse,
} from "@holt/shared";
import { z } from "zod";
import { redactText } from "../redact.js";
import { AGENTCTL_PATH, SUDO_PATH } from "./agentctl.js";

const TIMEOUT_MS = 60_000;
/** A list of 20,000 long paths, or 1 MiB of text that JSON escapes. */
const MAX_OUTPUT_BYTES = 24 * 1024 * 1024;

export class EditorError extends Error {
  override readonly name = "EditorError";
}

const gone = z.strictObject({ state: z.literal("clone_missing") });
export type CloneGone = z.infer<typeof gone>;

/** Runs `agentctl` with these arguments, gives it `input`, and answers what it prints. */
export type RunAgentctl = (args: readonly string[], input?: Buffer) => Promise<string>;

export const runAgentctl: RunAgentctl = (args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn(SUDO_PATH, ["-n", "-u", "agent", AGENTCTL_PATH, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin" },
      timeout: TIMEOUT_MS,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) child.kill("SIGTERM");
      else chunks.push(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    // It may end before it has read everything: its exit status says why.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else {
        const line = stderr.trim().split("\n").at(-1) ?? "";
        reject(new EditorError(redactText(line).slice(0, 300) || "agentctl did not finish"));
      }
    });
  });

export interface FileEditor {
  list(dir: string): Promise<FileList | CloneGone>;
  read(dir: string, path: string): Promise<FileContent | CloneGone>;
  save(
    dir: string,
    path: string,
    version: string,
    text: string,
  ): Promise<SaveFileResponse | CloneGone>;
}

const rawContent = z.union([
  z.strictObject({ state: z.literal("ok"), version: fileVersionSchema, text: z.string() }),
  z.strictObject({ state: z.enum(["missing", "binary", "too_large", "not_file"]) }),
  gone,
]);

const HOLDS_SECRET = "It holds something that looks like a secret, which Holt hides.";

export function createFileEditor(run: RunAgentctl = runAgentctl): FileEditor {
  const ask = async <T>(schema: z.ZodType<T>, args: readonly string[], input?: Buffer) => {
    if (!args[1]?.startsWith("/")) throw new EditorError("bad directory");
    return schema.parse(JSON.parse(await run(args, input)));
  };
  const read = async (dir: string, path: string): Promise<FileContent | CloneGone> => {
    const found = await ask(rawContent, ["file-read", dir, path]);
    if (found.state !== "ok") return found;
    // Saving a text with a secret left out would destroy it, so such a file is only shown.
    const text = redactText(found.text);
    return fileContentSchema.parse({
      ...found,
      text,
      read_only: text === found.text ? null : HOLDS_SECRET,
    });
  };
  return {
    read,
    async list(dir) {
      const found = await ask(z.union([fileListSchema, gone]), ["file-list", dir]);
      return found.state === "ok"
        ? { ...found, paths: found.paths.filter((path) => redactText(path) === path) }
        : found;
    },
    async save(dir, path, version, text) {
      const data = Buffer.from(text, "utf8");
      if (data.length > MAX_EDIT_BYTES) return { state: "too_large" };
      const before = await read(dir, path);
      if (before.state !== "ok") return before;
      if (before.version !== version || before.read_only !== null) return { state: "conflict" };
      return ask(
        z.union([saveFileResponseSchema, gone]),
        ["file-write", dir, path, version, String(data.length)],
        data,
      );
    },
  };
}
