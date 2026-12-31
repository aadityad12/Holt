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
  const spec = getCurrency(currency);
  if (typeof input !== "string") {
    throw new TypeError("Amount must be a string");
  }
  const trimmed = input.trim();
  const match = AMOUNT_RE.exec(trimmed);
  if (!match) {
    throw new RangeError(`Invalid amount format: ${input}`);
  }
  const negative = match[1] === "-";
  const whole = Number.parseInt(match[2], 10);
  const fracRaw = match[3] ?? "";
  if (fracRaw.length > spec.decimals) {
    throw new RangeError(`Too many decimal places for ${spec.code}: ${input}`);
  }
  const scale = 10 ** spec.decimals;
  const frac =
    spec.decimals === 0 || fracRaw.length === 0
      ? 0
      : Number.parseInt(fracRaw.padEnd(spec.decimals, "0"), 10);
  const absMinor = whole * scale + frac;
  const minor = absMinor === 0 ? 0 : negative ? -absMinor : absMinor;
  if (!Number.isSafeInteger(minor)) {
    throw new RangeError(`Amount out of range: ${input}`);
  }
  return minor;
}

export function formatAmount(minorUnits, currency = "USD") {
  const spec = getCurrency(currency);
  if (!Number.isSafeInteger(minorUnits)) {
    throw new TypeError("minorUnits must be a safe integer");
  }
  const neg = minorUnits < 0;
  const abs = Math.abs(minorUnits);
  if (spec.decimals === 0) {
    return `${neg ? "-" : ""}${abs}`;
  }
  const scale = 10 ** spec.decimals;
  const whole = Math.floor(abs / scale);
  const frac = String(abs % scale).padStart(spec.decimals, "0");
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

  let bestDate = null;
  let bestRate = null;
  let bestDirect = false;

  for (const entry of rates) {
    if (typeof date === "string" && entry.date > date) continue;
    let candidateRate;
    let isDirect;
    if (entry.from === from && entry.to === to) {
      candidateRate = entry.rate;
      isDirect = true;
    } else if (entry.from === to && entry.to === from) {
      candidateRate = 1 / entry.rate;
      isDirect = false;
    } else {
      continue;
    }

    if (
      bestDate === null ||
      entry.date > bestDate ||
      (entry.date === bestDate && (isDirect || !bestDirect))
    ) {
      bestDate = entry.date;
      bestRate = candidateRate;
      bestDirect = isDirect;
    }
  }

  if (bestRate === null) {
    throw new RangeError(`No exchange rate from ${from} to ${to} on ${date}`);
  }
  return bestRate;
}

export function convertAmount(minorUnits, fromCurrency, toCurrency, rates, date) {
  const from = getCurrency(fromCurrency);
  const to = getCurrency(toCurrency);
  if (from.code === to.code) return minorUnits;
  const rate = resolveRate(rates, from.code, to.code, date);
  const majorValue = minorUnits / 10 ** from.decimals;
  const converted = Math.round(majorValue * rate * 10 ** to.decimals);
  return Object.is(converted, -0) ? 0 : converted;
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
