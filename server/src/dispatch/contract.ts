/**
 * The `act.yml` dispatch contract, vendored byte for byte from oss-scout's
 * `contract/act-dispatch.json` (scripts/check-contract.sh keeps it so).
 */
import contract from "../contract/act-dispatch.json" with { type: "json" };

export const ACT_CONTRACT = contract;

const KEY_PATTERN = new RegExp(contract.key_pattern);

/** True for `owner/repo#number` as the contract writes it, with no `.` or `..` part. */
export function isActKey(value: string): boolean {
  if (!KEY_PATTERN.test(value)) {
    return false;
  }
  return value
    .slice(0, value.indexOf("#"))
    .split("/")
    .every((part) => part !== "." && part !== "..");
}

/**
 * One spelling for each item: GitHub ignores case in names, and `#007` is issue
 * 7. For comparing only; an item is stored and sent as its key was given.
 */
export function canonicalItemKey(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => letter.toLowerCase()).replace(/#0+(?=[0-9])/, "#");
}

/** The actions Holt accepts: those both the config and the contract list. */
export function effectiveActions(enabled: readonly string[]): ReadonlySet<string> {
  return new Set(contract.actions.filter((action) => enabled.includes(action)));
}

/** The title GitHub shows for the run of one dispatch. */
export function runName(action: string, key: string): string {
  return contract.workflow.run_name.replace("{action}", () => action).replace("{key}", () => key);
}
