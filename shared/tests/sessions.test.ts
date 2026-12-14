import { describe, expect, it } from "vitest";
import {
  OWN_CHANGED_BANNER,
  isActiveSessionStatus,
  isProviderName,
  isSafeIssueKey,
  isSessionId,
  resolveProjectMode,
  slugOfKey,
  startSessionRequestSchema,
} from "../src/index.js";

describe("resolveProjectMode", () => {
  it.each([
    [undefined, "draft"],
    [null, "draft"],
    ["draft", "draft"],
    ["guide", "pair"],
    ["pair", "pair"],
    ["own", "own"],
  ])("maps %j to %s", (raw, mode) => {
    expect(resolveProjectMode(raw)).toEqual({ ok: true, mode });
  });

  it.each(["weird", "", "Draft", " pair", "own\n", 0, false, [], {}])("refuses %j", (raw) => {
    const result = resolveProjectMode(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/^unknown project mode /);
    }
  });
});

describe("keys, slugs and ids", () => {
  it.each(["o/r#7", "Owner-1/re.po_x#123"])("accepts the key %s", (key) => {
    expect(isSafeIssueKey(key)).toBe(true);
    expect(slugOfKey(key)).toMatch(/^[A-Za-z0-9._-]+__[A-Za-z0-9._-]+__\d+$/);
  });

  it.each(["", "o/r", "o/r#", "o/r#x", "o/r#7;id", "o/r#7\n", "../r#7", "o/../r#7", 7, null])(
    "refuses the key %j",
    (key) => {
      expect(isSafeIssueKey(key)).toBe(false);
    },
  );

  it("names the briefing folder of a key", () => {
    expect(slugOfKey("o/r#7")).toBe("o__r__7");
    expect(slugOfKey("bad")).toBeUndefined();
  });

  it("knows session ids and provider names", () => {
    expect(isSessionId("holt-0123abcd")).toBe(true);
    for (const id of [
      "holt-0123ABCD",
      "holt-0123abc",
      "holt-0123abcde",
      "x-0123abcd",
      "holt-0123abcd\n",
      5,
    ]) {
      expect(isSessionId(id)).toBe(false);
    }
    expect(isProviderName("claude")).toBe(true);
    for (const name of ["", "Claude", "1x", "a b", "../x", "a".repeat(33)]) {
      expect(isProviderName(name)).toBe(false);
    }
  });

  it("counts the live statuses as active", () => {
    expect(isActiveSessionStatus("running")).toBe(true);
    expect(isActiveSessionStatus("pending_attach")).toBe(true);
    expect(isActiveSessionStatus("ended")).toBe(false);
    expect(isActiveSessionStatus("exited")).toBe(false);
  });

  it("words the banner", () => {
    expect(OWN_CHANGED_BANNER).toBe("files changed in an own project");
  });
});

describe("startSessionRequestSchema", () => {
  it("takes a key and a provider and nothing else", () => {
    expect(startSessionRequestSchema.safeParse({ key: "o/r#7", provider: "claude" }).success).toBe(
      true,
    );
    for (const body of [
      {},
      { key: "o/r#7" },
      { provider: "claude" },
      { key: "o/r#7", provider: "claude", mode: "own" },
      { key: 7, provider: "claude" },
    ]) {
      expect(startSessionRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});
