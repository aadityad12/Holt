import { readFileSync } from "node:fs";
import { processDocument } from "./processor.mjs";

function parseArgs(argv) {
  let file = null;
  let baseUrl;
  let toc = false;
  const vars = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base-url") {
      baseUrl = argv[i + 1];
      if (!baseUrl) return { error: "--base-url requires a value" };
      i += 1;
    } else if (arg === "--toc") {
      toc = true;
    } else if (arg === "--var") {
      const pair = argv[i + 1];
      if (!pair || !pair.includes("=")) return { error: "--var requires key=value" };
      const eq = pair.indexOf("=");
      vars[pair.slice(0, eq)] = pair.slice(eq + 1);
      i += 1;
    } else if (arg !== "-" && arg.startsWith("-")) {
      return { error: `unknown flag: ${arg}` };
    } else if (file === null) {
      file = arg;
    } else {
      return { error: `unexpected argument: ${arg}` };
    }
  }

  if (file === null) {
    return { error: "usage: cli.mjs <file|-> [--base-url URL] [--toc] [--var key=val]..." };
  }
  return { file, baseUrl, toc, vars };
}

const args = parseArgs(process.argv.slice(2));
if (args.error) {
  console.error(args.error);
  process.exit(2);
}

let raw;
try {
  raw = args.file === "-" ? readFileSync(0, "utf8") : readFileSync(args.file, "utf8");
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}

const result = processDocument(raw, {
  ...(args.baseUrl !== undefined ? { baseUrl: args.baseUrl } : {}),
  toc: args.toc,
  vars: args.vars,
});
process.stdout.write(`${JSON.stringify(result)}\n`);
