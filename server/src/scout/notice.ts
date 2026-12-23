import type { ScoutNotConnected } from "@holt/shared";

/**
 * Why there is no Scout, for the server log and `holt-admin check`. A `fault`
 * is a setting that was probably lost or forgotten. Running without Scout on
 * purpose is not one.
 */
export function scoutNotice({ missing, had_data: hadData }: ScoutNotConnected): {
  fault: boolean;
  text: string;
} {
  const keys = missing.map((key) => `scout.${key}`).join(", ");
  if (hadData) {
    return {
      fault: true,
      text:
        `this server has synced Scout data before, but the config does not set ${keys}, so your ` +
        "picks are no longer updated. Nothing was deleted. Set them and restart Holt",
    };
  }
  // All three missing is a Holt without Scout. One or two is a half-done setup.
  return missing.length === 3
    ? { fault: false, text: "Scout is not connected; everything else works without it" }
    : { fault: true, text: `Scout is not connected, because the config does not set ${keys}` };
}
