import { access } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { checkPublishText } from "../src/publish/text-check.js";

const checkout = "/home/aadi/oss-scout";
const available = await access(`${checkout}/scout/__main__.py`).then(
  () => true,
  () => false,
);

describe("publish text checker", () => {
  it("fails closed when the checker is missing", async () => {
    await expect(checkPublishText("/missing-checkout", "title", "body", null)).rejects.toThrow();
  });

  it.skipIf(!available)("checks text, disclosure and flag-like titles", async () => {
    expect(await checkPublishText(checkout, "-title", "body", null)).toEqual({
      ok: true,
      problems: [],
    });
    expect((await checkPublishText(checkout, "title", "Co-Authored-By: X", null)).ok).toBe(false);
    expect((await checkPublishText(checkout, "title", "🤖", null)).ok).toBe(false);
    expect((await checkPublishText(checkout, "title", "body", "required sentence")).ok).toBe(false);
  });
});
