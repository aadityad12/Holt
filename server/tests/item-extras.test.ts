import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readBriefingExtras } from "../src/scout/item-extras.js";
import { makeTempDir } from "./helpers.js";

const SLUG = "o__r__11";

describe("briefing extras", () => {
  it("does not follow a symlink at briefings/, the slug, or draft.patch", async () => {
    const dir = makeTempDir();
    const real = join(dir, "real");
    mkdirSync(join(real, SLUG), { recursive: true });
    writeFileSync(join(real, SLUG, "draft.patch"), "+from-root-link\n");
    const rootLink = join(dir, "linked-briefings");
    symlinkSync(real, rootLink);
    expect(await readBriefingExtras(rootLink, SLUG)).toEqual({});

    const briefings = join(dir, "briefings");
    const outside = join(dir, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "draft.patch"), "+from-slug-link\n");
    mkdirSync(briefings);
    symlinkSync(outside, join(briefings, SLUG));
    expect(await readBriefingExtras(briefings, SLUG)).toEqual({});

    const folder = join(briefings, "o__r__12");
    mkdirSync(folder);
    const secret = join(dir, "secret.diff");
    writeFileSync(secret, "+secret\n");
    symlinkSync(secret, join(folder, "draft.patch"));
    writeFileSync(join(folder, "post.md"), "a comment");
    const extras = await readBriefingExtras(briefings, "o__r__12");
    expect(extras.patch).toBeUndefined();
    expect(extras.post).toBe("a comment");
  });

  it("keeps scalar comments and string risks, and drops nested values", async () => {
    const briefings = join(makeTempDir(), "briefings");
    const folder = join(briefings, SLUG);
    mkdirSync(join(folder, "followups", "2026-12-01"), { recursive: true });
    let nested: unknown = "leaf";
    for (let depth = 0; depth < 32; depth += 1) {
      nested = [nested];
    }
    writeFileSync(
      join(folder, "followups", "2026-12-01", "followup.json"),
      JSON.stringify({
        kind: "small",
        reply: "Done.",
        comments_addressed: ["note", 2, nested, { hostile: true }],
      }),
    );
    writeFileSync(
      join(folder, "briefing.json"),
      JSON.stringify({ summary: "The crash", risks: ["one path", "another"] }),
    );
    const kept = await readBriefingExtras(briefings, SLUG);
    expect(kept.followup?.["comments_addressed"]).toEqual(["note", 2]);
    expect(kept.risks).toEqual(["one path", "another"]);
    expect(() => JSON.stringify(kept)).not.toThrow();

    writeFileSync(join(folder, "briefing.json"), JSON.stringify({ risks: nested }));
    const dropped = await readBriefingExtras(briefings, SLUG);
    expect(dropped.risks).toBeUndefined();
    expect(() => JSON.stringify(dropped)).not.toThrow();
  });
});
