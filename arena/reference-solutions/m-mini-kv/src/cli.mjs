import { openStore } from "./store.mjs";
import { CorruptionError } from "./wal.mjs";

function parseArgs(argv) {
  let dir = null;
  const positional = [];
  let ttlMs;
  let prefix;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir") {
      dir = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--ttl-ms") {
      ttlMs = argv[i + 1];
      i += 1;
    } else if (arg === "--prefix") {
      prefix = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--")) {
      return { error: `unknown flag: ${arg}` };
    } else {
      positional.push(arg);
    }
  }

  if (!dir || positional.length === 0) {
    return { error: "usage: cli.mjs --dir <path> <set|get|del|list|compact|stats> [args...]" };
  }
  return { dir, command: positional[0], rest: positional.slice(1), ttlMs, prefix };
}

const args = parseArgs(process.argv.slice(2));
if (args.error) {
  console.error(args.error);
  process.exit(2);
}

let store;
try {
  store = openStore(args.dir);
} catch (error) {
  if (error instanceof CorruptionError) {
    console.error(error.message);
    process.exit(1);
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

try {
  if (args.command === "set") {
    if (args.rest.length !== 2) {
      console.error("usage: set <key> <jsonValue> [--ttl-ms <ms>]");
      process.exit(2);
    }
    const [key, rawValue] = args.rest;
    let value;
    try {
      value = JSON.parse(rawValue);
    } catch {
      console.error("invalid JSON value");
      process.exit(2);
    }
    const opts = {};
    if (args.ttlMs !== undefined) {
      const parsedTtl = Number(args.ttlMs);
      if (!Number.isFinite(parsedTtl) || parsedTtl <= 0) {
        console.error("invalid --ttl-ms");
        process.exit(2);
      }
      opts.ttlMs = parsedTtl;
    }
    const res = store.set(key, value, opts);
    process.stdout.write(`${JSON.stringify({ ok: true, ...res })}\n`);
  } else if (args.command === "get") {
    if (args.rest.length !== 1) {
      console.error("usage: get <key>");
      process.exit(2);
    }
    const value = store.get(args.rest[0]);
    if (value === undefined) {
      process.stdout.write(`${JSON.stringify({ found: false })}\n`);
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify({ found: true, value })}\n`);
  } else if (args.command === "del") {
    if (args.rest.length !== 1) {
      console.error("usage: del <key>");
      process.exit(2);
    }
    const deleted = store.delete(args.rest[0]);
    process.stdout.write(`${JSON.stringify({ deleted })}\n`);
  } else if (args.command === "list") {
    if (args.rest.length !== 0) {
      console.error("usage: list [--prefix <str>]");
      process.exit(2);
    }
    const keys = store.list(args.prefix !== undefined ? { prefix: args.prefix } : {});
    process.stdout.write(`${JSON.stringify({ keys })}\n`);
  } else if (args.command === "compact") {
    if (args.rest.length !== 0) {
      console.error("usage: compact");
      process.exit(2);
    }
    const res = store.compact();
    process.stdout.write(`${JSON.stringify(res)}\n`);
  } else if (args.command === "stats") {
    if (args.rest.length !== 0) {
      console.error("usage: stats");
      process.exit(2);
    }
    process.stdout.write(`${JSON.stringify(store.stats())}\n`);
  } else {
    console.error(`unknown command: ${args.command}`);
    process.exit(2);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
