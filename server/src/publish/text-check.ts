import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { publishTextResponseSchema, type PublishTextResponse } from "@holt/shared";

/** The isolated interpreter does not honor PYTHONPATH. Insert the trusted checkout explicitly. */
const RUN_CHECK =
  "import runpy,sys; sys.path.insert(0,sys.argv.pop(1)); sys.argv[0]='scout'; runpy.run_module('scout',run_name='__main__',alter_sys=True)";
const MAX_OUTPUT = 64 * 1024;

export class TextCheckError extends Error {
  override readonly name = "TextCheckError";
}

/**
 * Run the checker from a trusted, administrator-controlled checkout. The caller
 * must never choose the directory from a request. Refuse malformed output and
 * execution errors rather than treating them as a successful check.
 */
export async function checkPublishText(
  directory: string,
  title: string | null,
  body: string,
  disclosure: string | null,
): Promise<PublishTextResponse> {
  if (
    !isAbsolute(directory) ||
    directory.includes("\0") ||
    (title !== null && (title.length > 256 || title.includes("\0"))) ||
    body.length > 60_000 ||
    body.includes("\0") ||
    (disclosure !== null && (disclosure.includes("\0") || disclosure.length > 60_000))
  ) {
    throw new TextCheckError("invalid text check input");
  }
  // `--title=` is an empty title. act.py treats a missing title as "use the saved one",
  // and rejects an empty one, so the flag is omitted when there is nothing to check.
  const args = ["-I", "-c", RUN_CHECK, directory, "check-text", "--json"];
  if (title !== null) args.push(`--title=${title}`);
  if (disclosure !== null) args.push(`--disclosure=${disclosure}`);
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/bin/python3",
      args,
      { timeout: 10_000, maxBuffer: MAX_OUTPUT, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } },
      (error, stdout) => {
        const code = error === null ? 0 : error.code;
        if (code !== 0 && code !== 1) {
          reject(new TextCheckError("text checker failed"));
          return;
        }
        try {
          const parsed = publishTextResponseSchema.parse(JSON.parse(stdout));
          if (parsed.ok !== (code === 0) || parsed.ok !== (parsed.problems.length === 0)) {
            throw new Error("inconsistent result");
          }
          resolve(parsed);
        } catch {
          reject(new TextCheckError("text checker returned an invalid result"));
        }
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(body);
  });
}
