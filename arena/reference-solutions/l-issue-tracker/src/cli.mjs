import { readFileSync } from "node:fs";
import { openTracker, TrackerError } from "./store.mjs";
import { exportIssues, importIssues } from "./transfer.mjs";

function parseIdArg(raw) {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  return Number(raw);
}

function parseIntList(raw) {
  if (raw === "") return [];
  const out = [];
  for (const part of raw.split(",")) {
    if (!/^[1-9]\d*$/.test(part.trim())) return null;
    out.push(Number(part.trim()));
  }
  return out;
}

function run() {
  const argv = process.argv.slice(2);
  let dir = null;
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--dir" && dir === null && rest.length === 0) {
      dir = argv[i + 1] ?? null;
      i += 1;
    } else {
      rest.push(argv[i]);
    }
  }
  if (!dir || rest.length === 0) {
    console.error("usage: cli.mjs --dir <path> <command> [args...]");
    process.exit(2);
  }

  const [cmd, ...args] = rest;
  const tracker = openTracker(dir);

  if (cmd === "create") {
    const input = { labels: [], blocked_by: [] };
    for (let i = 0; i < args.length; i += 1) {
      const f = args[i];
      const v = args[i + 1];
      if (v === undefined) {
        console.error(`missing value for ${f}`);
        process.exit(2);
      }
      if (f === "--title") input.title = v;
      else if (f === "--body") input.body = v;
      else if (f === "--status") input.status = v;
      else if (f === "--priority") input.priority = v;
      else if (f === "--assignee") input.assignee = v;
      else if (f === "--label") input.labels.push(v);
      else if (f === "--blocked-by") {
        const id = parseIdArg(v);
        if (id === null) {
          console.error(`invalid --blocked-by id: ${v}`);
          process.exit(2);
        }
        input.blocked_by.push(id);
      } else {
        console.error(`unknown flag: ${f}`);
        process.exit(2);
      }
      i += 1;
    }
    if (input.title === undefined) {
      console.error("--title is required");
      process.exit(2);
    }
    const issue = tracker.create(input);
    process.stdout.write(`${JSON.stringify(issue)}\n`);
    return;
  }

  if (cmd === "get") {
    if (args.length !== 1) {
      console.error("usage: get <id>");
      process.exit(2);
    }
    const id = parseIdArg(args[0]);
    if (id === null) {
      console.error(`invalid id: ${args[0]}`);
      process.exit(2);
    }
    const issue = tracker.get(id);
    if (!issue) {
      console.error(`Issue ${id} not found`);
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify(issue)}\n`);
    return;
  }

  if (cmd === "update") {
    if (args.length < 1) {
      console.error("usage: update <id> [flags...]");
      process.exit(2);
    }
    const id = parseIdArg(args[0]);
    if (id === null) {
      console.error(`invalid id: ${args[0]}`);
      process.exit(2);
    }
    const patch = {};
    for (let i = 1; i < args.length; i += 1) {
      const f = args[i];
      const v = args[i + 1];
      if (v === undefined) {
        console.error(`missing value for ${f}`);
        process.exit(2);
      }
      if (f === "--title") patch.title = v;
      else if (f === "--body") patch.body = v;
      else if (f === "--status") patch.status = v;
      else if (f === "--priority") patch.priority = v;
      else if (f === "--assignee") patch.assignee = v === "none" ? null : v;
      else if (f === "--labels") patch.labels = v === "" ? [] : v.split(",");
      else if (f === "--blocked-by") {
        const list = parseIntList(v);
        if (list === null) {
          console.error(`invalid --blocked-by list: ${v}`);
          process.exit(2);
        }
        patch.blocked_by = list;
      } else {
        console.error(`unknown flag: ${f}`);
        process.exit(2);
      }
      i += 1;
    }
    const updated = tracker.update(id, patch);
    process.stdout.write(`${JSON.stringify(updated)}\n`);
    return;
  }

  if (cmd === "delete") {
    if (args.length !== 1) {
      console.error("usage: delete <id>");
      process.exit(2);
    }
    const id = parseIdArg(args[0]);
    if (id === null) {
      console.error(`invalid id: ${args[0]}`);
      process.exit(2);
    }
    const deleted = tracker.delete(id);
    if (!deleted) {
      console.error(`Issue ${id} not found`);
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify({ deleted: true })}\n`);
    return;
  }

  if (cmd === "comment") {
    if (args.length < 1) {
      console.error("usage: comment <id> --author <str> --body <str>");
      process.exit(2);
    }
    const id = parseIdArg(args[0]);
    if (id === null) {
      console.error(`invalid id: ${args[0]}`);
      process.exit(2);
    }
    let author;
    let body;
    for (let i = 1; i < args.length; i += 1) {
      const f = args[i];
      const v = args[i + 1];
      if (v === undefined) {
        console.error(`missing value for ${f}`);
        process.exit(2);
      }
      if (f === "--author") author = v;
      else if (f === "--body") body = v;
      else {
        console.error(`unknown flag: ${f}`);
        process.exit(2);
      }
      i += 1;
    }
    if (author === undefined || body === undefined) {
      console.error("--author and --body are required");
      process.exit(2);
    }
    const comment = tracker.addComment(id, { author, body });
    process.stdout.write(`${JSON.stringify(comment)}\n`);
    return;
  }

  if (cmd === "list") {
    const opts = {};
    for (let i = 0; i < args.length; i += 1) {
      const f = args[i];
      const v = args[i + 1];
      if (v === undefined) {
        console.error(`missing value for ${f}`);
        process.exit(2);
      }
      if (f === "--query") opts.query = v;
      else if (f === "--sort") opts.sort = v;
      else if (f === "--order") opts.order = v;
      else if (f === "--limit") {
        if (!/^\d+$/.test(v)) {
          console.error(`invalid --limit: ${v}`);
          process.exit(2);
        }
        opts.limit = Number(v);
      } else if (f === "--offset") {
        if (!/^\d+$/.test(v)) {
          console.error(`invalid --offset: ${v}`);
          process.exit(2);
        }
        opts.offset = Number(v);
      } else {
        console.error(`unknown flag: ${f}`);
        process.exit(2);
      }
      i += 1;
    }
    process.stdout.write(`${JSON.stringify(tracker.list(opts))}\n`);
    return;
  }

  if (cmd === "stats") {
    if (args.length !== 0) {
      console.error("usage: stats");
      process.exit(2);
    }
    process.stdout.write(`${JSON.stringify(tracker.stats())}\n`);
    return;
  }

  if (cmd === "export") {
    const opts = { format: "json" };
    for (let i = 0; i < args.length; i += 1) {
      const f = args[i];
      const v = args[i + 1];
      if (v === undefined) {
        console.error(`missing value for ${f}`);
        process.exit(2);
      }
      if (f === "--format") opts.format = v;
      else if (f === "--query") opts.query = v;
      else {
        console.error(`unknown flag: ${f}`);
        process.exit(2);
      }
      i += 1;
    }
    process.stdout.write(exportIssues(tracker, opts));
    return;
  }

  if (cmd === "import") {
    let format = "json";
    let mode = "append";
    let file = null;
    for (let i = 0; i < args.length; i += 1) {
      const f = args[i];
      if (f === "--format") {
        format = args[++i];
        if (!format) {
          console.error("missing value for --format");
          process.exit(2);
        }
      } else if (f === "--mode") {
        mode = args[++i];
        if (!mode) {
          console.error("missing value for --mode");
          process.exit(2);
        }
      } else if (f !== "-" && f.startsWith("-")) {
        console.error(`unknown flag: ${f}`);
        process.exit(2);
      } else if (file === null) {
        file = f;
      } else {
        console.error(`unexpected argument: ${f}`);
        process.exit(2);
      }
    }
    if (file === null) {
      console.error("usage: import [--format json|jsonl|csv] [--mode append|replace] <file|->");
      process.exit(2);
    }
    let text;
    try {
      text = file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8");
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }
    const result = importIssues(tracker, text, { format, mode });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  console.error(`unknown command: ${cmd}`);
  process.exit(2);
}

try {
  run();
} catch (err) {
  if (err instanceof TrackerError) {
    console.error(err.message);
    process.exit(1);
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}
