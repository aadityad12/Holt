export const CURRENCIES = Object.freeze({
  USD: { code: "USD", decimals: 2, symbol: "$" },
  EUR: { code: "EUR", decimals: 2, symbol: "€" },
  GBP: { code: "GBP", decimals: 2, symbol: "£" },
  JPY: { code: "JPY", decimals: 0, symbol: "¥" },
});

const AMOUNT_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

export function getCurrency(code) {
  if (typeof code !== "string") {
    throw new RangeError(`Unknown currency: ${String(code)}`);
  }
  const spec = CURRENCIES[code.toUpperCase()];
  if (!spec) {
    throw new RangeError(`Unknown currency: ${code}`);
  }
  return spec;
}

export function parseAmount(input, currency = "USD") {
  getCurrency(currency);
  if (typeof input !== "string") {
    throw new TypeError("Amount must be a string");
  }
  const trimmed = input.trim();
  const match = AMOUNT_RE.exec(trimmed);
  if (!match) {
    throw new RangeError(`Invalid amount format: ${input}`);
  }
  const whole = Number.parseInt((match[1] ?? "") + match[2], 10);
  const fracRaw = match[3] ?? "";
  if (fracRaw.length > 2) {
    throw new RangeError(`Too many decimal places for ${currency}: ${input}`);
  }
  const frac = fracRaw.length === 0 ? 0 : Number.parseInt(fracRaw.padEnd(2, "0"), 10);
  const sign = whole < 0 ? -1 : 1;
  const minor = sign * (Math.abs(whole) * 100 + frac);
  if (!Number.isSafeInteger(minor)) {
    throw new RangeError(`Amount out of range: ${input}`);
  }
  return minor;
}

export function formatAmount(minorUnits, currency = "USD") {
  getCurrency(currency);
  if (!Number.isSafeInteger(minorUnits)) {
    throw new TypeError("minorUnits must be a safe integer");
  }
  const neg = minorUnits < 0;
  const abs = Math.abs(minorUnits);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

export function formatMoney(minorUnits, currency = "USD") {
  const spec = getCurrency(currency);
  return `${formatAmount(minorUnits, spec.code)} ${spec.code}`;
}

export function resolveRate(rates, fromCurrency, toCurrency, date) {
  const from = getCurrency(fromCurrency).code;
  const to = getCurrency(toCurrency).code;
  if (from === to) return 1;
  if (!Array.isArray(rates)) {
    throw new RangeError(`No exchange rate from ${from} to ${to} on ${date}`);
  }

  let matched = null;
  for (const entry of rates) {
    if (entry.from === from && entry.to === to) {
      matched = entry.rate;
    }
  }
  if (matched === null) {
    throw new RangeError(`No exchange rate from ${from} to ${to} on ${date}`);
  }
  return matched;
}

export function convertAmount(minorUnits, fromCurrency, toCurrency, rates, date) {
  const from = getCurrency(fromCurrency);
  const to = getCurrency(toCurrency);
  if (from.code === to.code) return minorUnits;
  const rate = resolveRate(rates, from.code, to.code, date);
  return Math.round(minorUnits * rate);
}

export function sumAmounts(values) {
  let total = 0;
  for (const v of values) {
    if (!Number.isSafeInteger(v)) {
      throw new TypeError("Amounts must be safe integers");
    }
    total += v;
  }
  return total;
}
