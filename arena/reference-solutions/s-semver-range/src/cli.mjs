import { maxSatisfying } from "./semver.mjs";

const args = process.argv.slice(2);
if (args.length < 2) {
  console.error("usage: cli.mjs <range> <v1> [v2 ...]");
  process.exit(2);
}

const [range, ...versions] = args;
let best;
try {
  best = maxSatisfying(versions, range);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

if (best === null) {
  console.error("no match");
  process.exit(1);
}

process.stdout.write(`${best}\n`);
