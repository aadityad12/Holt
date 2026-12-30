import { zoom } from "./zoom.js";

export const original = JSON.stringify({ minZoom: 1, maxZoom: 20, defaultZoom: 14 }, null, 2);
const cases = [
  [0, 0],
  [-1, 0],
  [8, 8],
  [21, 20],
  [undefined, 14],
] as const;

export function runChecks(text: string) {
  let settings;
  try {
    settings = JSON.parse(text);
  } catch {
    return {
      summary: "Invalid JSON",
      errors: ["Check the quotes, commas and braces in map.json."],
    };
  }
  if (!["minZoom", "maxZoom", "defaultZoom"].every((key) => Number.isFinite(settings?.[key]))) {
    return {
      summary: "Invalid settings",
      errors: ["minZoom, maxZoom and defaultZoom must all be numbers."],
    };
  }
  const errors = cases.flatMap(([input, expected]) => {
    const actual = zoom(settings, input);
    return actual === expected ? [] : [`zoom(${input ?? ""}) → ${actual}, expected ${expected}`];
  });
  return {
    summary: errors.length
      ? `${errors.length} ${errors.length === 1 ? "check" : "checks"} failed`
      : "5 checks passed",
    errors,
  };
}
