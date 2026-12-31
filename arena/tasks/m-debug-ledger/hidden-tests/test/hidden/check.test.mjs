import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const MONEY_URL = pathToFileURL(join(ROOT, "src/money.mjs")).href;
const SPLITS_URL = pathToFileURL(join(ROOT, "src/splits.mjs")).href;
const LEDGER_URL = pathToFileURL(join(ROOT, "src/ledger.mjs")).href;
const REPORT_URL = pathToFileURL(join(ROOT, "src/report.mjs")).href;
const CLI_PATH = join(ROOT, "src/cli.mjs");

const realExit = process.exit;
before(() => {
  process.exit = (code) => {
    throw new Error(`unexpected process.exit(${code})`);
  };
});
after(() => {
  process.exit = realExit;
});

let moneyMod, splitsMod, ledgerMod, reportMod;
const loadMoney = () => (moneyMod ??= import(MONEY_URL));
const loadSplits = () => (splitsMod ??= import(SPLITS_URL));
const loadLedger = () => (ledgerMod ??= import(LEDGER_URL));
const loadReport = () => (reportMod ??= import(REPORT_URL));

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "arena-ledger-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function normalizeZeros(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = v === 0 ? 0 : v;
  }
  return out;
}

test("parseAmount preserves negative sign for sub-unit amounts", async () => {
  const { parseAmount, formatAmount } = await loadMoney();
  assert.equal(parseAmount("-0.50", "USD"), -50);
  assert.equal(parseAmount("-0.01", "USD"), -1);
  assert.equal(parseAmount("-0.99", "EUR"), -99);
  assert.ok(parseAmount("-0.00", "USD") === 0, "expected -0.00 to parse to 0 or -0");
  assert.equal(formatAmount(-50, "USD"), "-0.50");
  assert.equal(formatAmount(-1, "USD"), "-0.01");
});

test("parseAmount and formatAmount handle zero-decimal JPY and reject fractional JPY", async () => {
  const { parseAmount, formatAmount } = await loadMoney();
  assert.equal(parseAmount("1500", "JPY"), 1500);
  assert.equal(parseAmount("-250", "JPY"), -250);
  assert.equal(parseAmount("0", "JPY"), 0);
  assert.equal(formatAmount(1500, "JPY"), "1500");
  assert.equal(formatAmount(-250, "JPY"), "-250");
  assert.throws(() => parseAmount("1500.5", "JPY"), RangeError);
  assert.throws(() => parseAmount("10.00", "JPY"), RangeError);
});

test("convertAmount scales accurately between 2-decimal and 0-decimal currencies", async () => {
  const { convertAmount } = await loadMoney();
  const rates = [{ date: "2026-01-01", from: "USD", to: "JPY", rate: 150 }];
  // 10.00 USD (1000 minor) -> 1500 JPY (1500 minor)
  assert.equal(convertAmount(1000, "USD", "JPY", rates, "2026-01-10"), 1500);
  // 1500 JPY (1500 minor) -> 10.00 USD (1000 minor) via inverse rate
  assert.equal(convertAmount(1500, "JPY", "USD", rates, "2026-01-10"), 1000);
  // -0.50 USD (-50 minor) -> -75 JPY
  assert.equal(convertAmount(-50, "USD", "JPY", rates, "2026-01-10"), -75);
});

test("balances and CSV export handle negative sub-dollar and JPY transactions together", async () => {
  const { loadLedgerFromText } = await loadLedger();
  const { buildBalanceReport, exportTransactionsCsv } = await loadReport();
  const journal = [
    "rate 2026-01-01 USD JPY 150",
    "tx 2026-01-02 alice -0.50 USD FeeRebate split:equal:alice,bob #fee",
    "tx 2026-01-03 bob 1500 JPY Ramen split:equal:alice,bob #food",
  ].join("\n");
  const ledger = loadLedgerFromText(journal);
  const report = buildBalanceReport(ledger, "USD");
  // alice paid -50, share -25 + 500 = 475 -> net -525; bob paid 1000, share -25 + 500 = 475 -> net +525
  assert.deepEqual(report.balances, { alice: -525, bob: 525 });
  const csv = exportTransactionsCsv(ledger, "USD");
  assert.match(csv, /2026-01-02,alice,FeeRebate,-0\.50,USD,-0\.50,USD,fee/);
  assert.match(csv, /2026-01-03,bob,Ramen,1500,JPY,10\.00,USD,food/);
});

test("splitEqual conserves exact positive totals with alphabetical remainder distribution", async () => {
  const { splitEqual } = await loadSplits();
  assert.deepEqual(splitEqual(1000, ["carol", "alice", "bob"]), {
    alice: 334,
    bob: 333,
    carol: 333,
  });
  assert.deepEqual(splitEqual(1001, ["carol", "alice", "bob"]), {
    alice: 334,
    bob: 334,
    carol: 333,
  });
  assert.deepEqual(splitEqual(2, ["d", "b", "c", "a"]), {
    a: 1,
    b: 1,
    c: 0,
    d: 0,
  });
});

test("splitEqual conserves exact negative totals with alphabetical -1 remainder distribution", async () => {
  const { splitEqual } = await loadSplits();
  assert.deepEqual(normalizeZeros(splitEqual(-1000, ["carol", "alice", "bob"])), {
    alice: -334,
    bob: -333,
    carol: -333,
  });
  assert.deepEqual(normalizeZeros(splitEqual(-5, ["b", "a", "c"])), {
    a: -2,
    b: -2,
    c: -1,
  });
  assert.deepEqual(normalizeZeros(splitEqual(-1, ["b", "a", "c"])), {
    a: -1,
    b: 0,
    c: 0,
  });
});

test("splitWeighted and splitPercent conserve exact total via largest-remainder with alphabetical tie-breaking", async () => {
  const { splitWeighted, splitPercent } = await loadSplits();
  // 100 split by weights 1, 1, 1 -> exact 33.333... -> alice gets extra 1
  assert.deepEqual(normalizeZeros(splitWeighted(100, { carol: 1, alice: 1, bob: 1 })), {
    alice: 34,
    bob: 33,
    carol: 33,
  });
  // 100 split by 1:2:4 (total 7): 14.2857, 28.5714, 57.1428 -> sum of trunc = 99, largest frac is b (0.5714)
  assert.deepEqual(normalizeZeros(splitWeighted(100, { a: 1, b: 2, c: 4 })), {
    a: 14,
    b: 29,
    c: 57,
  });
  // Percentage split with negative refund: -1000 * 33.33 / 33.33 / 33.34 -> -333.3, -333.3, -333.4 -> c gets -334
  assert.deepEqual(normalizeZeros(splitPercent(-1000, { a: 33.33, b: 33.33, c: 33.34 })), {
    a: -333,
    b: -333,
    c: -334,
  });
});

test("computeNetBalances sums to zero across uneven equal, weighted, and refund splits", async () => {
  const { computeNetBalances } = await loadSplits();
  const txs = [
    {
      payer: "alice",
      amount: 1000,
      split: { kind: "equal", participants: ["alice", "bob", "carol"] },
    },
    {
      payer: "bob",
      amount: 777,
      split: { kind: "weight", weights: { alice: 2, bob: 3, carol: 5 } },
    },
    {
      payer: "carol",
      amount: -250,
      split: { kind: "equal", participants: ["alice", "bob", "carol"] },
    },
  ];
  const balances = computeNetBalances(txs);
  const netSum = Object.values(balances).reduce((a, b) => a + b, 0);
  assert.equal(netSum, 0);
  // alice: +1000 - (334 + 155 + -84) = 595
  // bob: +777 - (333 + 233 + -83) = 294
  // carol: -250 - (333 + 389 + -83) = -889
  assert.deepEqual(balances, { alice: 595, bob: 294, carol: -889 });
});

test("addMonths and expandRecurring clamp month-end dates in non-leap years", async () => {
  const { addMonths, loadLedgerFromText } = await loadLedger();
  assert.equal(addMonths("2026-01-31", 0), "2026-01-31");
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(addMonths("2026-01-31", 2), "2026-03-31");
  assert.equal(addMonths("2026-01-31", 3), "2026-04-30");
  assert.equal(addMonths("2026-01-31", 13), "2027-02-28");

  const ledger = loadLedgerFromText(
    "recurring 2026-01-31 4 alice 100.00 USD Rent split:equal:alice #rent\n",
  );
  assert.deepEqual(
    ledger.transactions.map((t) => t.date),
    ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"],
  );
});

test("addMonths clamps February 29 in leap years and preserves 29th/30th anchors", async () => {
  const { addMonths } = await loadLedger();
  assert.equal(addMonths("2024-01-31", 1), "2024-02-29");
  assert.equal(addMonths("2024-01-30", 1), "2024-02-29");
  assert.equal(addMonths("2024-01-29", 1), "2024-02-29");
  assert.equal(addMonths("2024-01-29", 13), "2025-02-28");
  assert.equal(addMonths("2024-02-29", 12), "2025-02-28");
});

test("queryTransactions includes exact from/to boundaries and handles unsorted entries", async () => {
  const { loadLedgerFromText, queryTransactions } = await loadLedger();
  const journal = [
    "tx 2026-03-10 alice 30.00 USD Late #x",
    "tx 2026-01-15 alice 10.00 USD ExactTo #x",
    "tx 2026-01-01 alice 5.00 USD ExactFrom #x",
    "tx 2026-01-10 alice 20.00 USD Mid #x",
    "tx 2025-12-31 alice 1.00 USD Before #x",
  ].join("\n");
  const ledger = loadLedgerFromText(journal);
  const res = queryTransactions(ledger, { from: "2026-01-01", to: "2026-01-15" });
  assert.deepEqual(res.map((t) => t.description).sort(), ["ExactFrom", "ExactTo", "Mid"]);
});

test("resolveRate picks latest rate on or before transaction date and rejects future-only rates", async () => {
  const { resolveRate } = await loadMoney();
  const rates = [
    { date: "2026-03-01", from: "EUR", to: "USD", rate: 1.2 },
    { date: "2026-01-01", from: "EUR", to: "USD", rate: 1.05 },
    { date: "2026-02-01", from: "EUR", to: "USD", rate: 1.1 },
  ];

  assert.equal(resolveRate(rates, "EUR", "USD", "2026-01-15"), 1.05);
  assert.equal(resolveRate(rates, "EUR", "USD", "2026-02-01"), 1.1);
  assert.equal(resolveRate(rates, "EUR", "USD", "2026-02-28"), 1.1);
  assert.equal(resolveRate(rates, "EUR", "USD", "2026-04-01"), 1.2);
  assert.throws(() => resolveRate(rates, "EUR", "USD", "2025-12-31"), RangeError);
});

test("resolveRate falls back to inverse rate and prefers direct rate on the same latest date", async () => {
  const { resolveRate } = await loadMoney();
  const rates = [
    { date: "2026-01-01", from: "EUR", to: "USD", rate: 1.25 },
    { date: "2026-02-01", from: "USD", to: "EUR", rate: 0.9 },
    { date: "2026-02-01", from: "EUR", to: "USD", rate: 1.2 },
  ];

  // On 2026-01-15 only EUR->USD (1.25) exists, so USD->EUR uses inverse 1/1.25 = 0.8
  assert.ok(Math.abs(resolveRate(rates, "USD", "EUR", "2026-01-15") - 0.8) < 1e-12);
  // On 2026-02-01 direct USD->EUR (0.9) is preferred over inverse of EUR->USD (1/1.2)
  assert.equal(resolveRate(rates, "USD", "EUR", "2026-02-10"), 0.9);
  assert.equal(resolveRate(rates, "EUR", "USD", "2026-02-10"), 1.2);
});

test("CLI summary and balances apply historical and inverse rates end-to-end", () => {
  withTempDir((dir) => {
    const file = join(dir, "journal.txt");
    writeFileSync(
      file,
      [
        "rate 2026-01-01 EUR USD 1.25",
        "rate 2026-02-01 EUR USD 1.00",
        "tx 2026-01-10 alice 100.00 USD Flight split:equal:alice,bob #travel",
        "tx 2026-02-10 bob 100.00 USD Hotel split:equal:alice,bob #travel",
      ].join("\n"),
    );

    const res = spawnSync(process.execPath, [CLI_PATH, "summary", file, "--currency", "EUR"], {
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const summary = JSON.parse(res.stdout);
    assert.equal(summary.length, 2);
    // Jan: 100 USD / 1.25 = 80.00 EUR (8000 minor)
    assert.equal(summary[0].month, "2026-01");
    assert.equal(summary[0].total, 8000);
    // Feb: 100 USD / 1.00 = 100.00 EUR (10000 minor)
    assert.equal(summary[1].month, "2026-02");
    assert.equal(summary[1].total, 10000);
  });
});

test("existing visible test suite continues to pass", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ["--test", join(ROOT, "test/ledger.test.mjs")], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
});

test("journal parsing, tag/payer filters, and settlement minimization continue to work", async () => {
  const { loadLedgerFromText, queryTransactions } = await loadLedger();
  const { buildBalanceReport } = await loadReport();
  const journal = [
    "; comment line",
    "tx 2026-01-05 alice 60.00 USD Dinner split:equal:alice,bob,carol #Food #Team",
    "tx 2026-01-06 bob 30.00 USD Taxi split:equal:alice,bob,carol #travel",
  ].join("\n");
  const ledger = loadLedgerFromText(journal);
  assert.equal(queryTransactions(ledger, { tag: "FOOD" }).length, 1);
  assert.equal(queryTransactions(ledger, { payer: "bob" }).length, 1);
  const report = buildBalanceReport(ledger, "USD");
  assert.deepEqual(report.balances, { alice: 3000, bob: 0, carol: -3000 });
  assert.deepEqual(report.settlements, [
    { from: "carol", to: "alice", amount: 3000, formatted_amount: "30.00" },
  ]);
});
