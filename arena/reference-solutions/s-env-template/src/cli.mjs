import { readFileSync } from "node:fs";
import { parseEnv, validateEnv } from "./env.mjs";

function parseArgs(argv) {
  let envPath = null;
  let schemaPath = null;
  let strict = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--env") {
      envPath = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--schema") {
      schemaPath = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--strict") {
      strict = true;
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }

  if (!envPath || !schemaPath) {
    return { error: "usage: cli.mjs --env <path> --schema <path> [--strict]" };
  }
  return { envPath, schemaPath, strict };
}

const args = parseArgs(process.argv.slice(2));
if (args.error) {
  console.error(args.error);
  process.exit(2);
}

let envText;
let schema;
try {
  envText = readFileSync(args.envPath, "utf8");
  schema = JSON.parse(readFileSync(args.schemaPath, "utf8"));
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error("schema must be a JSON object");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

const parsed = parseEnv(envText);
const validated = validateEnv(parsed.values, schema, { strict: args.strict });

if (parsed.errors.length > 0 || !validated.ok) {
  for (const err of parsed.errors) {
    console.error(`line ${err.line}: ${err.message}`);
  }
  for (const err of validated.errors) {
    console.error(`${err.key}: ${err.message}`);
  }
  process.exit(1);
}

const sorted = {};
for (const key of Object.keys(validated.resolved).sort()) {
  sorted[key] = validated.resolved[key];
}
process.stdout.write(`${JSON.stringify(sorted)}\n`);
