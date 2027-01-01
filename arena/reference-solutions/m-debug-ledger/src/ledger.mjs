import { convertAmount, getCurrency } from "./money.mjs";
import { isValidIsoDate, parseJournal } from "./parser.mjs";
import { computeNetBalances, computeTransactionShares, settleBalances } from "./splits.mjs";

function daysInMonth(year, month1Based) {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

export function addMonths(isoDate, monthOffset) {
  if (!isValidIsoDate(isoDate)) {
    throw new RangeError(`Invalid ISO date: ${isoDate}`);
  }
  if (!Number.isInteger(monthOffset)) {
    throw new TypeError("monthOffset must be an integer");
  }
  const [year, month, day] = isoDate.split("-").map(Number);
  const totalMonths = year * 12 + (month - 1) + monthOffset;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const clampedDay = Math.min(day, daysInMonth(targetYear, targetMonth));
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

export function expandRecurring(recurringRules) {
  const expanded = [];
  for (const rule of recurringRules) {
    for (let i = 0; i < rule.months; i += 1) {
      expanded.push({
        date: addMonths(rule.date, i),
        payer: rule.payer,
        amount: rule.amount,
        currency: rule.currency,
        description: rule.description,
        split: rule.split,
        tags: [...rule.tags],
      });
    }
  }
  return expanded;
}

export function createLedger(parsedJournal) {
  const rates = [...(parsedJournal.rates ?? [])];
  const baseTransactions = [...(parsedJournal.transactions ?? [])];
  const recurringTransactions = expandRecurring(parsedJournal.recurring ?? []);
  const allTransactions = [...baseTransactions, ...recurringTransactions];

  const accountSet = new Set(parsedJournal.accounts ?? []);
  for (const tx of allTransactions) {
    accountSet.add(tx.payer);
    if (tx.split.kind === "equal") {
      for (const p of tx.split.participants) accountSet.add(p);
    } else if (tx.split.kind === "weight") {
      for (const p of Object.keys(tx.split.weights)) accountSet.add(p);
    } else if (tx.split.kind === "percent") {
      for (const p of Object.keys(tx.split.percents)) accountSet.add(p);
    }
  }

  return {
    accounts: [...accountSet].sort(),
    rates,
    transactions: allTransactions,
  };
}

export function loadLedgerFromText(text) {
  return createLedger(parseJournal(text));
}

export function queryTransactions(ledger, filters = {}) {
  const { from, to, payer, tag, currency } = filters;
  if (from !== undefined && !isValidIsoDate(from)) {
    throw new RangeError(`Invalid from date: ${from}`);
  }
  if (to !== undefined && !isValidIsoDate(to)) {
    throw new RangeError(`Invalid to date: ${to}`);
  }
  const currencyCode = currency !== undefined ? getCurrency(currency).code : undefined;
  const tagLower = tag !== undefined ? tag.toLowerCase() : undefined;

  const matched = [];
  for (const tx of ledger.transactions) {
    if (from !== undefined && tx.date < from) continue;
    if (to !== undefined && tx.date > to) continue;
    if (payer !== undefined && tx.payer !== payer) continue;
    if (currencyCode !== undefined && tx.currency !== currencyCode) continue;
    if (tagLower !== undefined && !tx.tags.includes(tagLower)) continue;
    matched.push(tx);
  }
  return matched;
}

export function convertTransactions(transactions, targetCurrency, rates) {
  const target = getCurrency(targetCurrency).code;
  return transactions.map((tx) => ({
    ...tx,
    amount: convertAmount(tx.amount, tx.currency, target, rates, tx.date),
    currency: target,
    originalAmount: tx.amount,
    originalCurrency: tx.currency,
  }));
}

export function balancesInCurrency(ledger, targetCurrency, filters = {}) {
  const filtered = queryTransactions(ledger, filters);
  const converted = convertTransactions(filtered, targetCurrency, ledger.rates);
  return computeNetBalances(converted);
}

export function settlementsInCurrency(ledger, targetCurrency, filters = {}) {
  const balances = balancesInCurrency(ledger, targetCurrency, filters);
  return settleBalances(balances);
}

export function memberSpending(ledger, targetCurrency, filters = {}) {
  const filtered = queryTransactions(ledger, filters);
  const converted = convertTransactions(filtered, targetCurrency, ledger.rates);
  const spent = {};
  for (const tx of converted) {
    const shares = computeTransactionShares(tx);
    for (const [person, share] of Object.entries(shares)) {
      spent[person] = (spent[person] ?? 0) + share;
    }
  }
  const sorted = {};
  for (const person of Object.keys(spent).sort()) {
    sorted[person] = spent[person];
  }
  return sorted;
}
