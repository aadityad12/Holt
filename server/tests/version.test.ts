import { describe, expect, it } from "vitest";
import { getVersion } from "../src/index.js";

describe("getVersion", () => {
  it("reports a semver package version", () => {
    expect(getVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
