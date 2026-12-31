import {
  balancesInCurrency,
  convertTransactions,
  memberSpending,
  queryTransactions,
  settlementsInCurrency,
} from "./ledger.mjs";
import { formatAmount, getCurrency } from "./money.mjs";

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function monthlySummary(ledger, targetCurrency, filters = {}) {
  const target = getCurrency(targetCurrency).code;
  const filtered = queryTransactions(ledger, filters);
  const converted = convertTransactions(filtered, target, ledger.rates);

  const byMonth = new Map();
  for (const tx of converted) {
    const month = tx.date.slice(0, 7);
    let bucket = byMonth.get(month);
    if (!bucket) {
      bucket = { month, count: 0, total: 0, byTag: {} };
      byMonth.set(month, bucket);
    }
    bucket.count += 1;
    bucket.total += tx.amount;
    const tags = tx.tags.length > 0 ? tx.tags : ["untagged"];
    for (const tag of tags) {
      bucket.byTag[tag] = (bucket.byTag[tag] ?? 0) + tx.amount;
    }
  }

  return [...byMonth.values()]
    .sort((a, b) => cmpStr(a.month, b.month))
    .map((bucket) => {
      const sortedTags = {};
      for (const k of Object.keys(bucket.byTag).sort(cmpStr)) {
        sortedTags[k] = bucket.byTag[k];
      }
      return {
        month: bucket.month,
        currency: target,
        count: bucket.count,
        total: bucket.total,
        formatted_total: formatAmount(bucket.total, target),
        by_tag: sortedTags,
      };
    });
}

export function buildBalanceReport(ledger, targetCurrency, filters = {}) {
  const target = getCurrency(targetCurrency).code;
  const balances = balancesInCurrency(ledger, target, filters);
  const spending = memberSpending(ledger, target, filters);
  const settlements = settlementsInCurrency(ledger, target, filters);

  const formattedBalances = {};
  for (const [person, amount] of Object.entries(balances)) {
    formattedBalances[person] = formatAmount(amount, target);
  }
  const formattedSpending = {};
  for (const [person, amount] of Object.entries(spending)) {
    formattedSpending[person] = formatAmount(amount, target);
  }

  return {
    currency: target,
    balances,
    formatted_balances: formattedBalances,
    spending,
    formatted_spending: formattedSpending,
    settlements: settlements.map((s) => ({
      ...s,
      formatted_amount: formatAmount(s.amount, target),
    })),
  };
}

function csvEscape(value) {
  const str = String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

export function exportTransactionsCsv(ledger, targetCurrency, filters = {}) {
  const target = getCurrency(targetCurrency).code;
  const filtered = queryTransactions(ledger, filters)
    .slice()
    .sort((a, b) => cmpStr(a.date, b.date));
  const converted = convertTransactions(filtered, target, ledger.rates);

  const rows = [
    "date,payer,description,original_amount,original_currency,converted_amount,currency,tags",
  ];
  for (const tx of converted) {
    rows.push(
      [
        tx.date,
        tx.payer,
        tx.description,
        formatAmount(tx.originalAmount, tx.originalCurrency),
        tx.originalCurrency,
        formatAmount(tx.amount, target),
        target,
        tx.tags.join(";"),
      ]
        .map(csvEscape)
        .join(","),
    );
  }
  return `${rows.join("\n")}\n`;
}
