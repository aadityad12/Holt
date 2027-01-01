import { readFileSync } from "node:fs";
import { loadLedgerFromText } from "./ledger.mjs";
import { buildBalanceReport, exportTransactionsCsv, monthlySummary } from "./report.mjs";

function parseArgs(argv) {
  if (argv.length < 2) {
    return {
      error:
        "usage: cli.mjs <balances|summary|csv> <journal-file> [--currency CODE] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--tag TAG] [--payer NAME]",
    };
  }
  const [command, file, ...rest] = argv;
  if (command !== "balances" && command !== "summary" && command !== "csv") {
    return { error: `unknown command: ${command}` };
  }
  let currency = "USD";
  const filters = {};
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (flag === "--currency") {
      if (!value) return { error: "--currency requires a value" };
      currency = value;
      i += 1;
    } else if (flag === "--from") {
      if (!value) return { error: "--from requires a value" };
      filters.from = value;
      i += 1;
    } else if (flag === "--to") {
      if (!value) return { error: "--to requires a value" };
      filters.to = value;
      i += 1;
    } else if (flag === "--tag") {
      if (!value) return { error: "--tag requires a value" };
      filters.tag = value;
      i += 1;
    } else if (flag === "--payer") {
      if (!value) return { error: "--payer requires a value" };
      filters.payer = value;
      i += 1;
    } else {
      return { error: `unknown flag: ${flag}` };
    }
  }
  return { command, file, currency, filters };
}

const args = parseArgs(process.argv.slice(2));
if (args.error) {
  console.error(args.error);
  process.exit(2);
}

let text;
try {
  text = readFileSync(args.file, "utf8");
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}

try {
  const ledger = loadLedgerFromText(text);
  if (args.command === "balances") {
    const report = buildBalanceReport(ledger, args.currency, args.filters);
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else if (args.command === "summary") {
    const summary = monthlySummary(ledger, args.currency, args.filters);
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } else {
    process.stdout.write(exportTransactionsCsv(ledger, args.currency, args.filters));
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
