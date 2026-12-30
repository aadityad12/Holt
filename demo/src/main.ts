/**
 * `pnpm demo`: builds the web app, starts Holt with made-up data on 127.0.0.1 and prints the
 * one link to open. Ctrl+C stops it and removes everything it made. See docs/demo.md.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

function fail(message: string): never {
  process.stderr.write(`holt demo: ${message}\n`);
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "0" },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: true,
});
if (values.help) {
  process.stdout.write(
    [
      "Usage: pnpm demo [--port <port>]",
      "",
      "Builds the web app and starts Holt with made-up data on 127.0.0.1,",
      "then prints the one link to open. Nothing leaves this computer.",
      "",
      "Options:",
      "  --port <port>  Port to listen on, 0-65535. The default, 0, picks any free port.",
      "  -h, --help     Show this help and exit, without building or starting anything.",
      "",
      "Press Ctrl+C to stop the demo. Its data is removed when it stops.",
      "",
    ].join("\n"),
  );
  process.exit(0);
}
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) fail("--port must be a port number");
const { startDemo, userProblem } = await import("./demo.js");
const { buildDemoWeb } = await import("./web-build.js");
const problem = userProblem(userInfo());
if (problem !== undefined) fail(problem);

const webDir = mkdtempSync(join(tmpdir(), "holt-demo-web-"));
const removeWeb = () => rmSync(webDir, { recursive: true, force: true });
process.on("exit", removeWeb);

process.stdout.write("Building the web app…\n");
try {
  await buildDemoWeb(webDir);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

let demo: Awaited<ReturnType<typeof startDemo>>;
try {
  demo = await startDemo({ webDistDir: webDir, port });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  process.stdout.write("\nStopping the demo and removing its data…\n");
  demo.close().then(
    () => process.exit(0),
    (error: unknown) => fail(`could not stop cleanly: ${String(error)}`),
  );
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

process.stdout.write(
  [
    "",
    "Holt is running with made-up data. Nothing it does leaves this computer.",
    "",
    `  Open ${demo.signInUrl}`,
    "",
    "Press Ctrl+C to stop it. Its data is removed when it stops.",
    "",
  ].join("\n"),
);
