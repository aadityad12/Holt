import { LIMIT_PROVIDER_NAMES } from "@holt/shared";

export function formatTokens(count: number): string {
  return count.toLocaleString("en-US");
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** A count in short form, such as 29.4M. Put the exact number in a title beside it. */
export function formatTokensShort(count: number): string {
  return compact.format(count);
}

export function formatCostUsd(cost: number | null): string {
  if (cost === null) {
    return "—";
  }
  if (cost === 0) {
    return "$0.00";
  }
  if (cost < 0.01) {
    return `$${cost.toFixed(4)}`;
  }
  return `$${cost.toFixed(2)}`;
}

/** A cost on the Usage pages, where a missing price is spelled out. */
export function costOrUnknown(cost: number | null): string {
  return cost === null ? "unknown" : formatCostUsd(cost);
}

export function providerName(provider: string): string {
  return provider in LIMIT_PROVIDER_NAMES
    ? LIMIT_PROVIDER_NAMES[provider as keyof typeof LIMIT_PROVIDER_NAMES]
    : provider;
}
