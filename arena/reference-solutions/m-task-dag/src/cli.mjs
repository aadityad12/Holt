import { readFileSync } from "node:fs";
import { buildGraph, computeStages, criticalPath, GraphError, selectSubgraph } from "./graph.mjs";

function parseArgs(argv) {
  if (argv.length < 2) {
    return {
      error: "usage: cli.mjs <validate|plan|critical-path> <graph.json> [--target <id>]...",
    };
  }
  const [command, file, ...rest] = argv;
  if (command !== "validate" && command !== "plan" && command !== "critical-path") {
    return { error: `unknown command: ${command}` };
  }
  const targets = [];
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--target") {
      const target = rest[i + 1];
      if (!target) return { error: "--target requires a value" };
      targets.push(target);
      i += 1;
    } else {
      return { error: `unknown argument: ${rest[i]}` };
    }
  }
  return { command, file, targets };
}

const args = parseArgs(process.argv.slice(2));
if (args.error) {
  console.error(args.error);
  process.exit(2);
}

let raw;
try {
  raw = JSON.parse(readFileSync(args.file, "utf8"));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

try {
  let graph = buildGraph(raw);
  if (args.targets.length > 0) {
    graph = selectSubgraph(graph, args.targets);
  }
  if (args.command === "validate") {
    process.stdout.write(`${JSON.stringify({ ok: true, task_count: graph.tasks.size })}\n`);
  } else if (args.command === "plan") {
    process.stdout.write(`${JSON.stringify({ stages: computeStages(graph) })}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(criticalPath(graph))}\n`);
  }
} catch (error) {
  if (error instanceof GraphError) {
    process.stderr.write(
      `${JSON.stringify({ error: error.message, code: error.code, details: error.details ?? null })}\n`,
    );
    process.exit(1);
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
