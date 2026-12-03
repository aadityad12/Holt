import { describe, expect, it } from "vitest";
import { ACT_CONTRACT, effectiveActions, isActKey, runName } from "../src/dispatch/contract.js";
import { validateAction } from "../src/dispatch/validate.js";

const ALL = new Set(ACT_CONTRACT.actions);
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const check = (input: unknown, dryRun?: boolean) => validateAction(input, ALL, dryRun);

describe("the contract", () => {
  it("is the version this code was written for", () => {
    expect(ACT_CONTRACT.contract_version).toBe(1);
    expect(ACT_CONTRACT.workflow).toMatchObject({ file: "act.yml", ref: "main" });
    expect(ACT_CONTRACT.inputs).toEqual(["key", "action", "title", "body_b64", "dry_run"]);
  });

  it.each(["o/r#7", "a-b/c.d_e#123", "o/...#1", ".github/.x#2"])("accepts the key %j", (key) => {
    expect(isActKey(key)).toBe(true);
  });

  it.each([
    "o/r",
    "o/r#x",
    "o#1",
    "o/r/s#1",
    "../../x#1",
    "./r#1",
    "../r#1",
    "o/.#1",
    "o/..#1",
    "o/r#7\n",
    "o/r#7\nfoo",
    " o/r#7",
    "o/r#7; rm -rf /",
    "",
  ])("refuses the key %j", (key) => {
    expect(isActKey(key)).toBe(false);
  });

  it("intersects the config's list with the contract's actions", () => {
    expect([...effectiveActions(["unpair", "merge", "Later", "later"])]).toEqual([
      "later",
      "unpair",
    ]);
    expect(effectiveActions([]).size).toBe(0);
  });

  it("names a run as act.yml does", () => {
    expect(runName("later", "o/r#7")).toBe("act: later o/r#7");
  });
});

describe("validateAction", () => {
  it.each([null, [], "o/r#7", 7, true, undefined])("refuses %j as not an object", (input) => {
    expect(check(input)).toEqual({ ok: false, error: "expected a JSON object" });
  });

  it("accepts every contract action", () => {
    for (const action of ACT_CONTRACT.actions) {
      expect(check({ key: "a-b/c.d_e#123", action, body: "" }).ok, action).toBe(true);
    }
  });

  it("sets dry_run only when the caller asks, never from the input", () => {
    const input = { key: "o/r#7", action: "later", dry_run: "true" };
    expect(check(input)).toMatchObject({ inputs: { dry_run: "false" } });
    expect(check(input, true)).toMatchObject({ inputs: { dry_run: "true" } });
    expect(check({ ...input, action: "pair" }, true)).toMatchObject({
      inputs: { dry_run: "true" },
    });
  });

  it("takes a missing or null title and body as empty", () => {
    const blank = { key: "o/r#7", action: "skip", title: "", body_b64: "", dry_run: "false" };
    expect(check({ key: "o/r#7", action: "skip" })).toEqual({ ok: true, inputs: blank });
    expect(check({ key: "o/r#7", action: "skip", title: null, body: null })).toEqual({
      ok: true,
      inputs: blank,
    });
  });

  it("holds the title and body limits", () => {
    const base = { key: "o/r#7", action: "submit" };
    expect(check({ ...base, title: "t".repeat(256), body: "b".repeat(40_000) }).ok).toBe(true);
    expect(check({ ...base, title: "t".repeat(257) })).toEqual({
      ok: false,
      error: "title must be at most 256 characters",
    });
    expect(check({ ...base, title: 5 }).ok).toBe(false);
    expect(check({ ...base, body: "b".repeat(60_001) })).toEqual({
      ok: false,
      error: "text must be at most 60000 characters",
    });
    expect(check({ ...base, body: { x: 1 } }).ok).toBe(false);
    // 45000 bytes are exactly 60000 base64 characters.
    expect(check({ ...base, body: "b".repeat(45_000) }).ok).toBe(true);
    expect(check({ ...base, body: "b".repeat(45_001) })).toEqual({
      ok: false,
      error: "text is too long to send; shorten it",
    });
    expect(check({ ...base, body: "b".repeat(50_000) }).ok).toBe(false);
    // The limit is on the encoded bytes, not the characters.
    expect(check({ ...base, body: "✓".repeat(15_001) }).ok).toBe(false);
  });

  it("wants one line of at most 200 characters for a summary", () => {
    const base = { key: "o/r#7", action: "summary" };
    expect(check(base)).toEqual({ ok: false, error: "summary must be text" });
    expect(check({ ...base, body: 5 }).ok).toBe(false);
    expect(check({ ...base, body: null }).ok).toBe(false);
    expect(check({ ...base, body: "s".repeat(201) })).toEqual({
      ok: false,
      error: "summary must be at most 200 characters",
    });
    for (const body of ["a\nb", "a\r\nb", "a\rb", "a b", "a b", "a\n"]) {
      expect(check({ ...base, body }), JSON.stringify(body)).toEqual({
        ok: false,
        error: "summary must be a single line",
      });
    }
    // The title is ignored, even one no other action would take.
    expect(check({ ...base, title: 5, body: "ünï ✓" })).toEqual({
      ok: true,
      inputs: {
        key: "o/r#7",
        action: "summary",
        title: "",
        body_b64: b64("ünï ✓"),
        dry_run: "false",
      },
    });
    expect(check({ ...base, body: "" })).toMatchObject({ inputs: { body_b64: "" } });
  });

  it("accepts only what is in the allowlist it is given", () => {
    const allowed = effectiveActions(["later"]);
    expect(validateAction({ key: "o/r#7", action: "skip" }, allowed)).toEqual({
      ok: false,
      error: "bad action",
    });
  });
});
