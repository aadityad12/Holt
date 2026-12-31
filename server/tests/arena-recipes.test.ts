import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArenaRecipeError,
  arenaRecipesDir,
  computeRecipeContentHash,
  MAX_SKILL_FILE_BYTES,
  parseRecipeInput,
  parseRecipeJson,
  parseStoredRecipe,
  RecipeStore,
} from "../src/arena/recipes.js";
import { isSafeTaskRelativePath } from "../src/arena/tasks.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "holt-arena-recipes-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const BASE_RECIPE = {
  name: "Opus orchestrator",
  description: "Delegates leaf coding tasks to smaller helpers.",
  tool: "claude",
  model: "opus",
  effort: "high" as const,
  provider_account: "claude-personal",
  prompt: "Plan first, then implement cleanly.",
  skill_files: [
    { path: "orchestrate/SKILL.md", content: "# Orchestrate\nSplit work carefully.\n" },
    { path: "orchestrate/checks.md", content: "Run tests before finishing.\n" },
  ],
  helper_agents: [
    {
      name: "coder",
      role: "Implements leaf modules",
      model: "haiku",
      effort: "medium" as const,
      prompt: "Keep edits minimal.",
    },
    {
      name: "reviewer",
      role: "Reviews diffs",
      tool: "claude",
      model: "sonnet",
      effort: "low" as const,
      provider_account: "claude-personal",
    },
  ],
};

describe("recipe schema validation", () => {
  it("accepts a minimal bare recipe and applies empty defaults", () => {
    const parsed = parseRecipeInput({
      name: "Bare Sonnet",
      tool: "claude",
      model: "sonnet",
      provider_account: "claude-main",
    });

    expect(parsed.name).toBe("Bare Sonnet");
    expect(parsed.effort).toBeUndefined();
    expect(parsed.prompt).toBeUndefined();
    expect(parsed.skill_files).toEqual([]);
    expect(parsed.helper_agents).toEqual([]);
  });

  it("accepts a full recipe with prompt, skill files, helper agents, and null effort", () => {
    const parsed = parseRecipeInput({ ...BASE_RECIPE, effort: null });
    expect(parsed.effort).toBeNull();
    expect(parsed.skill_files).toHaveLength(2);
    expect(parsed.helper_agents).toHaveLength(2);
  });

  it("rejects unknown fields at every nesting level", () => {
    expect(() => parseRecipeInput({ ...BASE_RECIPE, extra_top: true })).toThrowError(
      ArenaRecipeError,
    );
    expect(() =>
      parseRecipeInput({ ...BASE_RECIPE, version: 1, content_hash: "a".repeat(64) }),
    ).toThrowError(ArenaRecipeError);
    expect(() =>
      parseRecipeInput({
        ...BASE_RECIPE,
        skill_files: [{ path: "skills/a.md", content: "hi", unknown: 1 }],
      }),
    ).toThrowError(ArenaRecipeError);
    expect(() =>
      parseRecipeInput({
        ...BASE_RECIPE,
        helper_agents: [{ name: "coder", model: "haiku", temperature: 0.2 }],
      }),
    ).toThrowError(ArenaRecipeError);
  });

  it("rejects unsafe model names, bad tools, bad efforts, bad accounts, and invalid JSON", () => {
    expect(() => parseRecipeInput({ ...BASE_RECIPE, model: "--flag" })).toThrowError(
      ArenaRecipeError,
    );
    expect(() => parseRecipeInput({ ...BASE_RECIPE, model: "opus; rm -rf /" })).toThrowError(
      ArenaRecipeError,
    );
    expect(() => parseRecipeInput({ ...BASE_RECIPE, tool: "../claude" })).toThrowError(
      ArenaRecipeError,
    );
    expect(() => parseRecipeInput({ ...BASE_RECIPE, effort: "turbo" })).toThrowError(
      ArenaRecipeError,
    );
    expect(() =>
      parseRecipeInput({ ...BASE_RECIPE, provider_account: "Bad Account" }),
    ).toThrowError(ArenaRecipeError);
    expect(() => parseRecipeJson("{not json")).toThrowError(ArenaRecipeError);
  });

  it("validates skill file paths, rejects duplicates, NUL bytes, and oversized content", () => {
    expect(isSafeTaskRelativePath("skills/orchestrate.md")).toBe(true);
    expect(isSafeTaskRelativePath(".claude/skills/plan/SKILL.md")).toBe(true);
    expect(isSafeTaskRelativePath("/etc/passwd")).toBe(false);
    expect(isSafeTaskRelativePath("../escape.md")).toBe(false);
    expect(isSafeTaskRelativePath("a/../../b")).toBe(false);
    expect(isSafeTaskRelativePath("a/./b")).toBe(false);
    expect(isSafeTaskRelativePath(".git/hooks/pre-commit")).toBe(false);
    expect(isSafeTaskRelativePath("a\\b.md")).toBe(false);
    expect(isSafeTaskRelativePath("a//b.md")).toBe(false);

    expect(() =>
      parseRecipeInput({
        ...BASE_RECIPE,
        skill_files: [
          { path: "skills/dup.md", content: "a" },
          { path: "skills/dup.md", content: "b" },
        ],
      }),
    ).toThrowError(ArenaRecipeError);

    expect(() =>
      parseRecipeInput({
        ...BASE_RECIPE,
        prompt: "hello\0world",
      }),
    ).toThrowError(ArenaRecipeError);

    expect(() =>
      parseRecipeInput({
        ...BASE_RECIPE,
        skill_files: [{ path: "skills/big.md", content: "x".repeat(MAX_SKILL_FILE_BYTES + 1) }],
      }),
    ).toThrowError(ArenaRecipeError);
  });

  it("rejects duplicate helper agent names and computes canonical content hashes", () => {
    expect(() =>
      parseRecipeInput({
        ...BASE_RECIPE,
        helper_agents: [
          { name: "coder", model: "haiku" },
          { name: "coder", model: "sonnet" },
        ],
      }),
    ).toThrowError(ArenaRecipeError);

    const a = parseRecipeInput(BASE_RECIPE);
    const b = parseRecipeInput({
      ...BASE_RECIPE,
      skill_files: [...BASE_RECIPE.skill_files].reverse(),
      helper_agents: [...BASE_RECIPE.helper_agents].reverse(),
    });
    expect(computeRecipeContentHash(a)).toBe(computeRecipeContentHash(b));
  });
});

describe("RecipeStore immutable versioning", () => {
  it("stores recipes under <data_dir>/arena/recipes and never mutates existing versions", () => {
    const dataDir = makeTempDir();
    let clock = Date.parse("2026-12-22T12:00:00.000Z");
    const store = new RecipeStore(dataDir, { now: () => clock });

    expect(store.rootDir).toBe(arenaRecipesDir(dataDir));
    expect(store.list()).toEqual([]);
    expect(store.get("opus-orch")).toBeUndefined();

    const v1 = store.create("opus-orch", BASE_RECIPE);
    expect(v1.id).toBe("opus-orch");
    expect(v1.version).toBe(1);
    expect(v1.created_at).toBe("2026-12-22T12:00:00.000Z");

    const v1Path = join(store.rootDir, "opus-orch", "v1.json");
    const v1RawBefore = readFileSync(v1Path, "utf8");
    expect(lstatSync(v1Path).mode & 0o777).toBe(0o400);

    // Creating the same recipe id again is refused
    expect(() => store.create("opus-orch", BASE_RECIPE)).toThrowError(ArenaRecipeError);

    // Updating creates version 2 without touching version 1
    clock = Date.parse("2026-12-22T12:05:00.000Z");
    const v2 = store.update("opus-orch", {
      ...BASE_RECIPE,
      effort: "max",
      prompt: "Revised prompt.",
    });
    expect(v2.version).toBe(2);
    expect(v2.effort).toBe("max");
    expect(v2.content_hash).not.toBe(v1.content_hash);
    expect(readFileSync(v1Path, "utf8")).toBe(v1RawBefore);

    expect(store.listVersions("opus-orch")).toEqual([1, 2]);
    expect(store.get("opus-orch")).toEqual(v2);
    expect(store.get("opus-orch", 1)).toEqual(v1);
    expect(store.get("opus-orch", 2)).toEqual(v2);
    expect(store.get("opus-orch", 3)).toBeUndefined();
    expect(store.listAllVersions("opus-orch")).toEqual([v1, v2]);

    // Listing returns latest version of every recipe sorted by id
    const other = store.create("alpha-bare", {
      name: "Alpha bare",
      tool: "codex",
      model: "gpt-5.4",
      provider_account: "codex-main",
    });
    expect(store.list()).toEqual([other, v2]);
  });

  it("refuses updating a missing recipe or using unsafe ids", () => {
    const dataDir = makeTempDir();
    const store = new RecipeStore(dataDir);

    expect(() => store.update("missing", BASE_RECIPE)).toThrowError(ArenaRecipeError);
    expect(() => store.create("../escape", BASE_RECIPE)).toThrowError(ArenaRecipeError);
    expect(() => store.create("-bad", BASE_RECIPE)).toThrowError(ArenaRecipeError);
    expect(() => store.get("bad/id")).toThrowError(ArenaRecipeError);
    expect(() => store.get("valid", 0)).toThrowError(ArenaRecipeError);
  });

  it("detects tampered stored files and symlinks in the recipe directory", () => {
    const dataDir = makeTempDir();
    const store = new RecipeStore(dataDir);
    const v1 = store.create("tamper-test", BASE_RECIPE);

    const v1Path = join(store.rootDir, "tamper-test", "v1.json");
    chmodSync(v1Path, 0o600);
    const tampered = { ...v1, model: "sonnet" };
    writeFileSync(v1Path, JSON.stringify(tampered), "utf8");

    expect(() => parseStoredRecipe(tampered)).toThrowError(ArenaRecipeError);
    expect(() => store.get("tamper-test", 1)).toThrowError(ArenaRecipeError);

    // Symlink in recipes root is refused
    const outside = makeTempDir();
    mkdirSync(join(outside, "fake"));
    symlinkSync(join(outside, "fake"), join(store.rootDir, "linked-recipe"));
    expect(() => store.list()).toThrowError(ArenaRecipeError);
    expect(() => store.get("linked-recipe")).toThrowError(ArenaRecipeError);
  });
});
