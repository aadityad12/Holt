import { readFileSync } from "node:fs";
import { aggregateLogs, formatMarkdown } from "./rollup.mjs";

function parseArgs(argv) {
  let file = null;
  let since;
  let until;
  let service;
  let format = "json";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--since") {
      since = argv[i + 1];
      i += 1;
    } else if (arg === "--until") {
      until = argv[i + 1];
      i += 1;
    } else if (arg === "--service") {
      service = argv[i + 1];
      i += 1;
    } else if (arg === "--format") {
      format = argv[i + 1];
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
    return {
      error:
        "usage: cli.mjs <file|-> [--since ISO] [--until ISO] [--service NAME] [--format json|markdown]",
    };
  }
  if (format !== "json" && format !== "markdown") {
    return { error: `invalid format: ${String(format)}` };
  }
  return { file, since, until, service, format };
}

const args = parseArgs(process.argv.slice(2));
if (args.error) {
  console.error(args.error);
  process.exit(2);
}

let text;
try {
  text = args.file === "-" ? readFileSync(0, "utf8") : readFileSync(args.file, "utf8");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

let report;
try {
  report = aggregateLogs(text, {
    ...(args.since !== undefined ? { since: args.since } : {}),
    ...(args.until !== undefined ? { until: args.until } : {}),
    ...(args.service !== undefined ? { service: args.service } : {}),
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

if (args.format === "markdown") {
  process.stdout.write(formatMarkdown(report));
} else {
  process.stdout.write(`${JSON.stringify(report)}\n`);
}
