import { getCurrency, parseAmount } from "./money.mjs";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(str) {
  if (typeof str !== "string" || !DATE_RE.test(str)) return false;
  const [y, m, d] = str.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseTags(tokens) {
  const tags = [];
  for (const token of tokens) {
    if (token.startsWith("#") && token.length > 1) {
      tags.push(token.slice(1).toLowerCase());
    }
  }
  return [...new Set(tags)].sort();
}

function parseSplitSpec(raw) {
  if (raw.startsWith("equal:")) {
    const members = raw
      .slice("equal:".length)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (members.length === 0) throw new SyntaxError("Empty equal split");
    return { kind: "equal", participants: members };
  }
  if (raw.startsWith("weight:")) {
    const weights = {};
    for (const pair of raw.slice("weight:".length).split(",")) {
      const [name, numStr] = pair.split("=");
      const w = Number(numStr);
      if (!name || !Number.isFinite(w) || w <= 0) {
        throw new SyntaxError(`Invalid weight entry: ${pair}`);
      }
      weights[name.trim()] = w;
    }
    return { kind: "weight", weights };
  }
  if (raw.startsWith("percent:")) {
    const percents = {};
    for (const pair of raw.slice("percent:".length).split(",")) {
      const [name, numStr] = pair.split("=");
      const p = Number(numStr);
      if (!name || !Number.isFinite(p) || p < 0) {
        throw new SyntaxError(`Invalid percent entry: ${pair}`);
      }
      percents[name.trim()] = p;
    }
    return { kind: "percent", percents };
  }
  throw new SyntaxError(`Unknown split directive: ${raw}`);
}

export function parseJournal(text) {
  if (typeof text !== "string") {
    throw new TypeError("Journal text must be a string");
  }
  const accounts = new Set();
  const rates = [];
  const transactions = [];
  const recurring = [];

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const trimmed = lines[i].trim();
    if (trimmed.length === 0 || trimmed.startsWith(";")) continue;

    const parts = trimmed.split(/\s+/);
    const kind = parts[0];

    if (kind === "account") {
      if (parts.length < 2) {
        throw new SyntaxError(`Line ${lineNo}: missing account name`);
      }
      accounts.add(parts[1]);
      continue;
    }

    if (kind === "rate") {
      // rate YYYY-MM-DD FROM TO VALUE
      if (parts.length !== 5) {
        throw new SyntaxError(`Line ${lineNo}: invalid rate entry`);
      }
      const [, date, from, to, rateStr] = parts;
      if (!isValidIsoDate(date)) {
        throw new SyntaxError(`Line ${lineNo}: invalid rate date ${date}`);
      }
      const rate = Number(rateStr);
      if (!Number.isFinite(rate) || rate <= 0) {
        throw new SyntaxError(`Line ${lineNo}: invalid rate value ${rateStr}`);
      }
      rates.push({
        date,
        from: getCurrency(from).code,
        to: getCurrency(to).code,
        rate,
      });
      continue;
    }

    if (kind === "tx" || kind === "recurring") {
      // tx DATE PAYER AMOUNT CURRENCY DESCRIPTION [split:...] [#tag...]
      // recurring START_DATE COUNT PAYER AMOUNT CURRENCY DESCRIPTION [split:...] [#tag...]
      let idx = 1;
      const date = parts[idx++];
      if (!isValidIsoDate(date)) {
        throw new SyntaxError(`Line ${lineNo}: invalid date ${date}`);
      }
      let months = null;
      if (kind === "recurring") {
        months = Number(parts[idx++]);
        if (!Number.isInteger(months) || months < 1) {
          throw new SyntaxError(`Line ${lineNo}: invalid recurring count`);
        }
      }
      const payer = parts[idx++];
      const amountStr = parts[idx++];
      const currencyStr = parts[idx++];
      if (!payer || !amountStr || !currencyStr) {
        throw new SyntaxError(`Line ${lineNo}: incomplete transaction`);
      }
      const currency = getCurrency(currencyStr).code;
      const amount = parseAmount(amountStr, currency);
      accounts.add(payer);

      const rest = parts.slice(idx);
      const descTokens = [];
      let split = { kind: "equal", participants: [payer] };
      const tagTokens = [];
      for (const token of rest) {
        if (token.startsWith("split:")) {
          split = parseSplitSpec(token.slice("split:".length));
        } else if (token.startsWith("#")) {
          tagTokens.push(token);
        } else {
          descTokens.push(token);
        }
      }

      const entry = {
        date,
        payer,
        amount,
        currency,
        description: descTokens.join(" ") || "expense",
        split,
        tags: parseTags(tagTokens),
      };
      if (kind === "recurring") {
        recurring.push({ ...entry, months });
      } else {
        transactions.push(entry);
      }
      continue;
    }

    throw new SyntaxError(`Line ${lineNo}: unknown directive "${kind}"`);
  }

  return {
    accounts: [...accounts].sort(),
    rates,
    transactions,
    recurring,
  };
}
