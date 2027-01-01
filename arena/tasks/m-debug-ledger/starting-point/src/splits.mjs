function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function splitEqual(amount, participants) {
  if (!Number.isSafeInteger(amount)) {
    throw new TypeError("amount must be a safe integer");
  }
  if (!Array.isArray(participants) || participants.length === 0) {
    throw new RangeError("participants must be a non-empty array");
  }
  const unique = [...new Set(participants)].sort(cmpStr);
  if (unique.length !== participants.length) {
    throw new RangeError("participants must be unique");
  }
  const share = Math.floor(amount / unique.length);
  const shares = {};
  for (const person of unique) {
    shares[person] = share;
  }
  return shares;
}

export function splitWeighted(amount, weights) {
  if (!Number.isSafeInteger(amount)) {
    throw new TypeError("amount must be a safe integer");
  }
  if (weights === null || typeof weights !== "object" || Array.isArray(weights)) {
    throw new TypeError("weights must be an object");
  }
  const names = Object.keys(weights).sort(cmpStr);
  if (names.length === 0) {
    throw new RangeError("weights must not be empty");
  }
  let totalWeight = 0;
  for (const name of names) {
    const w = weights[name];
    if (typeof w !== "number" || !Number.isFinite(w) || w < 0) {
      throw new RangeError(`Invalid weight for ${name}`);
    }
    totalWeight += w;
  }
  if (totalWeight <= 0) {
    throw new RangeError("Total weight must be positive");
  }

  const shares = {};
  for (const name of names) {
    shares[name] = Math.floor((amount * weights[name]) / totalWeight);
  }
  return shares;
}

export function splitPercent(amount, percents) {
  if (percents === null || typeof percents !== "object" || Array.isArray(percents)) {
    throw new TypeError("percents must be an object");
  }
  const names = Object.keys(percents);
  if (names.length === 0) {
    throw new RangeError("percents must not be empty");
  }
  let sum = 0;
  for (const name of names) {
    const p = percents[name];
    if (typeof p !== "number" || !Number.isFinite(p) || p < 0) {
      throw new RangeError(`Invalid percentage for ${name}`);
    }
    sum += p;
  }
  if (Math.abs(sum - 100) > 1e-6) {
    throw new RangeError(`Percentages must sum to 100 (got ${sum})`);
  }
  return splitWeighted(amount, percents);
}

export function computeTransactionShares(tx) {
  if (tx.split.kind === "equal") {
    return splitEqual(tx.amount, tx.split.participants);
  }
  if (tx.split.kind === "weight") {
    return splitWeighted(tx.amount, tx.split.weights);
  }
  if (tx.split.kind === "percent") {
    return splitPercent(tx.amount, tx.split.percents);
  }
  throw new RangeError(`Unsupported split kind: ${tx.split.kind}`);
}

export function computeNetBalances(transactions) {
  const balances = {};
  for (const tx of transactions) {
    const shares = computeTransactionShares(tx);
    balances[tx.payer] = (balances[tx.payer] ?? 0) + tx.amount;
    for (const [person, share] of Object.entries(shares)) {
      balances[person] = (balances[person] ?? 0) - share;
    }
  }
  const sorted = {};
  for (const person of Object.keys(balances).sort(cmpStr)) {
    sorted[person] = balances[person];
  }
  return sorted;
}

export function settleBalances(balances) {
  const creditors = [];
  const debtors = [];
  for (const person of Object.keys(balances).sort(cmpStr)) {
    const net = balances[person];
    if (net > 0) creditors.push({ person, amount: net });
    else if (net < 0) debtors.push({ person, amount: -net });
  }

  creditors.sort((a, b) => b.amount - a.amount || cmpStr(a.person, b.person));
  debtors.sort((a, b) => b.amount - a.amount || cmpStr(a.person, b.person));

  const transfers = [];
  let ci = 0;
  let di = 0;
  while (ci < creditors.length && di < debtors.length) {
    const c = creditors[ci];
    const d = debtors[di];
    const payment = Math.min(c.amount, d.amount);
    if (payment > 0) {
      transfers.push({ from: d.person, to: c.person, amount: payment });
      c.amount -= payment;
      d.amount -= payment;
    }
    if (c.amount === 0) ci += 1;
    if (d.amount === 0) di += 1;
  }
  return transfers;
}
