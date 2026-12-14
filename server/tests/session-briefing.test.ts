import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BriefingError,
  cleanStaging,
  exportBriefing,
  isExportableSlug,
  readBriefing,
} from "../src/sessions/briefing.js";
import { makeTempDir } from "./helpers.js";

const SLUG = "o__r__7";
let source = "";
let dest = "";
let secret = "";

function put(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  const root = makeTempDir();
  source = join(root, "source");
  dest = join(root, "dest");
  secret = join(root, "secret.txt");
  mkdirSync(join(source, SLUG), { recursive: true });
  mkdirSync(dest);
  writeFileSync(secret, "TOKEN=1");
  put(join(source, SLUG, "briefing.json"), "{}");
});

const run = (slug = SLUG) => exportBriefing(slug, { sourceRoot: source, destRoot: dest });

async function refusal(promise: Promise<unknown>): Promise<BriefingError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(BriefingError);
  return error as BriefingError;
}

describe("exportBriefing", () => {
  it("copies the allowed files and nothing else", async () => {
    for (const name of ["draft.patch", "pr.json", "post.md", "state.json", "extra.txt", ".env"]) {
      put(join(source, SLUG, name), name);
    }
    put(join(source, SLUG, "followups", "2026-12-14", "followup.json"), "one");
    put(join(source, SLUG, "followups", "2026-12-14", "change.patch"), "patch");
    put(join(source, SLUG, "other", "x.md"), "no");
    const exported = await run();
    expect(exported.dir).toBe(join(dest, SLUG));
    expect(readdirSync(join(dest, SLUG)).sort()).toEqual([
      "briefing.json",
      "draft.patch",
      "followups",
      "post.md",
      "pr.json",
    ]);
    expect(readFileSync(join(dest, SLUG, "followups", "2026-12-14", "followup.json"), "utf8")).toBe(
      "one",
    );
    expect(readdirSync(dest)).toEqual([SLUG]);
  });

  it.each(["pair", "own", "guide"])(
    "leaves out draft.patch, pr.json and any follow-up patch for a %s project",
    async (mode) => {
      put(join(source, SLUG, "briefing.json"), JSON.stringify({ mode }));
      for (const name of ["draft.patch", "pr.json", "post.md"]) {
        put(join(source, SLUG, name), name);
      }
      put(join(source, SLUG, "followups", "2026-12-14", "followup.json"), "one");
      put(join(source, SLUG, "followups", "2026-12-14", "change.patch"), "patch");
      const exported = await run();
      expect(exported.mode).toBe(mode === "guide" ? "pair" : mode);
      expect(readdirSync(join(dest, SLUG)).sort()).toEqual([
        "briefing.json",
        "followups",
        "post.md",
      ]);
      expect(readdirSync(join(dest, SLUG, "followups", "2026-12-14"))).toEqual(["followup.json"]);
    },
  );

  it("copies draft.patch, pr.json and a follow-up patch for a draft project", async () => {
    put(join(source, SLUG, "briefing.json"), JSON.stringify({ mode: "draft" }));
    put(join(source, SLUG, "draft.patch"), "p");
    put(join(source, SLUG, "pr.json"), "{}");
    put(join(source, SLUG, "followups", "2026-12-14", "followup.json"), "one");
    put(join(source, SLUG, "followups", "2026-12-14", "draft.patch"), "patch");
    const exported = await run();
    expect(exported.mode).toBe("draft");
    expect(exported.files.sort()).toEqual([
      "briefing.json",
      "draft.patch",
      "followups/2026-12-14/draft.patch",
      "followups/2026-12-14/followup.json",
      "pr.json",
    ]);
    expect(statSync(join(dest, SLUG, "followups", "2026-12-14")).mode & 0o777).toBe(0o750);
  });

  it.each([
    ["no mode", {}, "draft"],
    ["guide", { mode: "guide" }, "pair"],
  ])("reads the mode of %s as the scout does", async (_label, briefing, mode) => {
    put(join(source, SLUG, "briefing.json"), JSON.stringify(briefing));
    expect((await readBriefing(SLUG, { sourceRoot: source })).mode).toBe(mode);
  });

  it.each([["weird"], [""], ["Pair"], [7], [null], [true], [["pair"]], [{}]])(
    "refuses the mode %j",
    async (mode) => {
      put(join(source, SLUG, "briefing.json"), JSON.stringify({ mode }));
      const error = await refusal(run());
      expect(error.status).toBe(400);
      expect(error.message).toMatch(/^unknown project mode/);
      expect(readdirSync(dest)).toEqual([]);
    },
  );

  it("refuses a briefing.json that is not an object, or not JSON", async () => {
    for (const text of ["[]", "null", "nope", "7"]) {
      put(join(source, SLUG, "briefing.json"), text);
      expect((await refusal(run())).status).toBe(400);
    }
  });

  it("reads nothing but briefing.json before it knows the mode, and writes nothing when reading", async () => {
    put(join(source, SLUG, "briefing.json"), JSON.stringify({ mode: "pair" }));
    put(join(source, SLUG, "draft.patch"), "p");
    const bundle = await readBriefing(SLUG, { sourceRoot: source });
    expect(bundle.files).toEqual(["briefing.json"]);
    expect(readdirSync(dest)).toEqual([]);
  });

  it("reads inside the lock of the scout copy when given one", async () => {
    const order: string[] = [];
    await readBriefing(SLUG, {
      sourceRoot: source,
      withCopy: async (read) => {
        order.push("in");
        const result = await read();
        order.push("out");
        return result;
      },
    });
    expect(order).toEqual(["in", "out"]);
  });

  it("refuses a follow-up folder nested more than one level, and a symlinked date folder", async () => {
    put(join(source, SLUG, "followups", "a", "b", "x.json"), "x");
    expect((await refusal(run())).status).toBe(400);
    rmIfThere(join(source, SLUG, "followups"));
    mkdirSync(join(source, "real-date"));
    put(join(source, "real-date", "followup.json"), "x");
    mkdirSync(join(source, SLUG, "followups"));
    symlinkSync(join(source, "real-date"), join(source, SLUG, "followups", "2026-12-14"));
    await refusal(run());
    expect(readdirSync(dest)).toEqual([]);
  });

  it("never copies a state.json, however deep", async () => {
    put(join(source, SLUG, "followups", "2026-12-14", "state.json"), "{}");
    expect((await refusal(run())).status).toBe(400);
    expect(readdirSync(dest)).toEqual([]);
  });

  it("removes the staging folders an interrupted export left, and nothing else", async () => {
    mkdirSync(join(dest, `.${SLUG}.AbC123`));
    put(join(dest, `.${SLUG}.AbC123`, "briefing.json"), "{}");
    mkdirSync(join(dest, SLUG));
    mkdirSync(join(dest, ".other"));
    expect(await cleanStaging(dest)).toBe(1);
    expect(readdirSync(dest).sort()).toEqual([".other", SLUG]);
  });

  it("needs briefing.json", async () => {
    mkdirSync(join(source, "o__r__8"));
    expect((await refusal(run("o__r__8"))).status).toBe(404);
    expect((await refusal(run("o__r__9"))).status).toBe(404);
  });

  it.each(["..", "../x", "a..b", ".hidden", "a/b", "a\\b", "", "x".repeat(300), "a\nb"])(
    "refuses the name %j",
    async (slug) => {
      expect(isExportableSlug(slug)).toBe(false);
      expect((await refusal(run(slug))).status).toBe(400);
      expect(readdirSync(dest)).toEqual([]);
    },
  );

  it("refuses a symlinked briefing folder", async () => {
    mkdirSync(join(source, "elsewhere"));
    put(join(source, "elsewhere", "briefing.json"), "{}");
    symlinkSync(join(source, "elsewhere"), join(source, "o__r__8"));
    expect((await refusal(run("o__r__8"))).status).toBe(400);
    expect(readdirSync(dest)).toEqual([]);
  });

  it.each(["briefing.json", "draft.patch", "pr.json", "post.md"])(
    "refuses %s when it is a symlink",
    async (name) => {
      rmIfThere(join(source, SLUG, name));
      symlinkSync(secret, join(source, SLUG, name));
      await refusal(run());
      expect(readdirSync(dest)).toEqual([]);
    },
  );

  it("refuses a symlinked followups folder and a symlink inside it", async () => {
    mkdirSync(join(source, "real"));
    put(join(source, "real", "1.md"), "x");
    symlinkSync(join(source, "real"), join(source, SLUG, "followups"));
    expect((await refusal(run())).status).toBe(400);
    rmIfThere(join(source, SLUG, "followups"));
    mkdirSync(join(source, SLUG, "followups"));
    symlinkSync(secret, join(source, SLUG, "followups", "1.md"));
    await refusal(run());
    expect(readdirSync(dest)).toEqual([]);
  });

  it("refuses followups with odd names or too many files", async () => {
    put(join(source, SLUG, "followups", ".hidden"), "x");
    expect((await refusal(run())).status).toBe(400);
    rmIfThere(join(source, SLUG, "followups"));
    for (let index = 0; index < 101; index += 1) {
      put(join(source, SLUG, "followups", `${index}.md`), "x");
    }
    expect((await refusal(run())).status).toBe(400);
    expect(readdirSync(dest)).toEqual([]);
  });

  it("refuses a destination folder that is a symlink", async () => {
    const real = join(dest, "..", "real-dest");
    mkdirSync(real);
    const link = join(dest, "..", "link-dest");
    symlinkSync(real, link);
    await refusal(exportBriefing(SLUG, { sourceRoot: source, destRoot: link }));
    expect(readdirSync(real)).toEqual([]);
  });

  it("removes a symlink at the target without following it", async () => {
    const outside = join(dest, "..", "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep");
    symlinkSync(outside, join(dest, SLUG));
    await run();
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect(readFileSync(join(dest, SLUG, "briefing.json"), "utf8")).toBe("{}");
  });

  it("leaves no staging folder behind when it fails", async () => {
    symlinkSync(secret, join(source, SLUG, "post.md"));
    await refusal(run());
    expect(readdirSync(dest)).toEqual([]);
  });
});

function rmIfThere(path: string): void {
  if (existsSync(path)) {
    rmSync(path, { recursive: true });
  }
}
