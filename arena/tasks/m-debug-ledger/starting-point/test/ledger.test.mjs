import assert from "node:assert/strict";
import test from "node:test";
import { loadLedgerFromText, queryTransactions } from "../src/ledger.mjs";
import { formatAmount, parseAmount } from "../src/money.mjs";
import { buildBalanceReport, exportTransactionsCsv, monthlySummary } from "../src/report.mjs";
import { settleBalances, splitEqual, splitPercent } from "../src/splits.mjs";

const SAMPLE_JOURNAL = [
  "; Household shared ledger",
  "account alice",
  "account bob",
  "account carol",
  "rate 2026-01-01 EUR USD 1.10",
  "tx 2026-01-05 alice 12.00 USD Coffee split:equal:alice,bob,carol #food",
  "tx 2026-01-10 bob 100.00 EUR Groceries split:percent:alice=50,bob=50 #food #home",
  "tx 2026-01-12 alice -12.50 USD Refund split:equal:alice #refund",
  "recurring 2026-01-15 3 carol 60.00 USD Internet split:equal:alice,bob,carol #utilities",
].join("\n");

test("parses and formats USD and EUR amounts", () => {
  assert.equal(parseAmount("12.50", "USD"), 1250);
  assert.equal(parseAmount("-12.50", "USD"), -1250);
  assert.equal(parseAmount("0", "EUR"), 0);
  assert.equal(formatAmount(1250, "USD"), "12.50");
  assert.equal(formatAmount(-1250, "USD"), "-12.50");
});

test("splits divisible expenses equally and by percentage", () => {
  assert.deepEqual(splitEqual(1200, ["alice", "bob", "carol"]), {
    alice: 400,
    bob: 400,
    carol: 400,
  });
  assert.deepEqual(splitPercent(10000, { alice: 50, bob: 50 }), {
    alice: 5000,
    bob: 5000,
  });
});

test("computes balances, settlements, monthly summaries, and CSV export", () => {
  const ledger = loadLedgerFromText(SAMPLE_JOURNAL);
  const filtered = queryTransactions(ledger, { from: "2026-01-01", to: "2026-01-20", tag: "food" });
  assert.equal(filtered.length, 2);

  const report = buildBalanceReport(ledger, "USD", { from: "2026-01-01", to: "2026-01-14" });
  assert.deepEqual(report.balances, {
    alice: -4700,
    bob: 5100,
    carol: -400,
  });
  assert.deepEqual(settleBalances(report.balances), [
    { from: "alice", to: "bob", amount: 4700 },
    { from: "carol", to: "bob", amount: 400 },
  ]);

  const summary = monthlySummary(ledger, "USD", { tag: "utilities" });
  assert.deepEqual(
    summary.map((s) => s.month),
    ["2026-01", "2026-02", "2026-03"],
  );
  assert.equal(summary[0].total, 6000);

  const csv = exportTransactionsCsv(ledger, "USD", { tag: "refund" });
  assert.match(csv, /2026-01-12,alice,Refund,-12\.50,USD,-12\.50,USD,refund/);
});
