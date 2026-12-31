/**
 * Setup recipes for Arena: strict Zod validation and immutable versioned storage
 * under `<data_dir>/arena/recipes/<id>/v<n>.json`.
 *
 * A stored recipe version is never modified in place. Editing a recipe writes a
 * new version file (`v<n+1>.json`) with `linkSync` so an existing version can
 * never be overwritten even under a race.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { chatEffortSchema, isSafeModelName } from "@holt/shared";
import { z } from "zod";

export const RECIPE_SCHEMA_VERSION = 1 as const;

/** Safe recipe folder / identifier name (never starts with `-` or `.`, no path separators). */
export const RECIPE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Safe tool identifier (e.g. `claude`, `codex`, `pi`, `gemini`). */
export const ARENA_TOOL_RE = /^[a-z][a-z0-9_-]{0,31}$/;
/** Safe provider account identifier (e.g. `claude-main`, `codex-work`). */
export const PROVIDER_ACCOUNT_RE = /^[a-z][a-z0-9_-]{0,63}$/;
/** Safe helper agent identifier within a setup recipe. */
export const HELPER_AGENT_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

export const MAX_PROMPT_BYTES = 64 * 1024;
export const MAX_SKILL_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_SKILL_BYTES = 1024 * 1024;
export const MAX_SKILL_FILES = 32;
export const MAX_HELPER_AGENTS = 16;
const MAX_STORED_RECIPE_BYTES = 2 * 1024 * 1024;

// Matching control characters is the point of this check.
// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const VERSION_FILE_RE = /^v([1-9][0-9]*)\.json$/;

/** Every problem found in a recipe or recipe store operation. */
export class ArenaRecipeError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(problems.join("; "));
    this.name = "ArenaRecipeError";
    this.problems = problems;
  }
}

function str(): z.ZodString {
  return z.string({
    error: (issue) => (issue.input === undefined ? "is required" : "must be a string"),
  });
}

function noNul(value: string): boolean {
  return !value.includes("\0");
}

/**
 * Relative POSIX file path for a skill or prompt file: no leading/trailing slash,
 * no backslashes, no control characters, no `.` / `..` / `.git` segments.
 */
export function isSafeRecipeFilePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > 240 ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("\\") ||
    value.includes("//") ||
    HAS_CONTROL.test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  return segments.every(
    (segment) => segment.length > 0 && segment !== "." && segment !== ".." && segment !== ".git",
  );
}

export const recipeSkillFileSchema = z.strictObject({
  path: str().refine(isSafeRecipeFilePath, {
    error: "must be a safe relative POSIX path (no leading /, backslashes, ., .., or .git)",
  }),
  content: str()
    .refine(noNul, { error: "must not contain NUL bytes" })
    .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_SKILL_FILE_BYTES, {
      error: `must be at most ${MAX_SKILL_FILE_BYTES} UTF-8 bytes`,
    }),
});

export type RecipeSkillFile = z.infer<typeof recipeSkillFileSchema>;

export const recipeHelperAgentSchema = z.strictObject({
  name: str().regex(HELPER_AGENT_NAME_RE, {
    error: 'must start with a lower case letter and use only letters, digits, "_" and "-"',
  }),
  role: str()
    .trim()
    .min(1, { error: "must not be empty" })
    .max(200, { error: "must be at most 200 characters" })
    .refine((value) => !HAS_CONTROL.test(value), { error: "must not contain control characters" })
    .optional(),
  tool: str()
    .regex(ARENA_TOOL_RE, {
      error: 'must start with a lower case letter and use only letters, digits, "_" and "-"',
    })
    .optional(),
  model: str().refine(isSafeModelName, { error: "must be a safe model name" }),
  effort: chatEffortSchema.nullable().optional(),
  provider_account: str()
    .regex(PROVIDER_ACCOUNT_RE, {
      error: 'must start with a lower case letter and use only letters, digits, "_" and "-"',
    })
    .optional(),
  prompt: str()
    .refine(noNul, { error: "must not contain NUL bytes" })
    .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_PROMPT_BYTES, {
      error: `must be at most ${MAX_PROMPT_BYTES} UTF-8 bytes`,
    })
    .optional(),
});

export type RecipeHelperAgent = z.infer<typeof recipeHelperAgentSchema>;

const recipeSpecFields = {
  name: str()
    .trim()
    .min(1, { error: "must not be empty" })
    .max(120, { error: "must be at most 120 characters" })
    .refine((value) => !HAS_CONTROL.test(value), { error: "must not contain control characters" }),
  description: str()
    .max(1000, { error: "must be at most 1000 characters" })
    .refine(noNul, { error: "must not contain NUL bytes" })
    .optional(),
  tool: str().regex(ARENA_TOOL_RE, {
    error: 'must start with a lower case letter and use only letters, digits, "_" and "-"',
  }),
  model: str().refine(isSafeModelName, { error: "must be a safe model name" }),
  effort: chatEffortSchema.nullable().optional(),
  provider_account: str().regex(PROVIDER_ACCOUNT_RE, {
    error: 'must start with a lower case letter and use only letters, digits, "_" and "-"',
  }),
  prompt: str()
    .refine(noNul, { error: "must not contain NUL bytes" })
    .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_PROMPT_BYTES, {
      error: `must be at most ${MAX_PROMPT_BYTES} UTF-8 bytes`,
    })
    .optional(),
  skill_files: z
    .array(recipeSkillFileSchema, { error: "must be a list of skill files" })
    .max(MAX_SKILL_FILES, { error: `must be at most ${MAX_SKILL_FILES} skill files` })
    .default(() => []),
  helper_agents: z
    .array(recipeHelperAgentSchema, { error: "must be a list of helper agents" })
    .max(MAX_HELPER_AGENTS, { error: `must be at most ${MAX_HELPER_AGENTS} helper agents` })
    .default(() => []),
};

function refineRecipeSpec(
  value: {
    skill_files: readonly RecipeSkillFile[];
    helper_agents: readonly RecipeHelperAgent[];
  },
  context: z.RefinementCtx,
): void {
  const seenPaths = new Set<string>();
  let totalSkillBytes = 0;
  for (let i = 0; i < value.skill_files.length; i += 1) {
    const file = value.skill_files[i]!;
    if (seenPaths.has(file.path)) {
      context.addIssue({
        code: "custom",
        path: ["skill_files", i, "path"],
        message: `duplicate skill file path "${file.path}"`,
      });
    } else {
      seenPaths.add(file.path);
    }
    totalSkillBytes += Buffer.byteLength(file.content, "utf8");
  }
  if (totalSkillBytes > MAX_TOTAL_SKILL_BYTES) {
    context.addIssue({
      code: "custom",
      path: ["skill_files"],
      message: `total skill file size must be at most ${MAX_TOTAL_SKILL_BYTES} UTF-8 bytes`,
    });
  }

  const seenHelpers = new Set<string>();
  for (let i = 0; i < value.helper_agents.length; i += 1) {
    const helper = value.helper_agents[i]!;
    if (seenHelpers.has(helper.name)) {
      context.addIssue({
        code: "custom",
        path: ["helper_agents", i, "name"],
        message: `duplicate helper agent name "${helper.name}"`,
      });
    } else {
      seenHelpers.add(helper.name);
    }
  }
}

export const recipeInputSchema = z.strictObject(recipeSpecFields).superRefine(refineRecipeSpec);

export type RecipeInput = z.infer<typeof recipeInputSchema>;

export const storedRecipeSchema = z
  .strictObject({
    schema_version: z.literal(RECIPE_SCHEMA_VERSION),
    id: str().regex(RECIPE_ID_RE, {
      error:
        'must start with a lower case letter or digit and use only letters, digits, "_" and "-"',
    }),
    version: z.number().int().min(1),
    created_at: str().refine(
      (value) => ISO_UTC_RE.test(value) && !Number.isNaN(Date.parse(value)),
      {
        error: "must be an ISO-8601 UTC timestamp",
      },
    ),
    content_hash: str().regex(SHA256_HEX_RE, {
      error: "must be a 64-character SHA-256 hex digest",
    }),
    ...recipeSpecFields,
  })
  .superRefine(refineRecipeSpec);

export type StoredRecipe = z.infer<typeof storedRecipeSchema>;

function formatZodProblems(error: z.ZodError): string[] {
  const problems: string[] = [];
  for (const issue of error.issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        problems.push(`${[...issue.path, key].join(".")}: unknown key`);
      }
    } else {
      problems.push(`${issue.path.join(".") || "(recipe)"}: ${issue.message}`);
    }
  }
  return problems;
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** Validates a recipe identifier (`[a-z0-9][a-z0-9_-]{0,63}`). */
export function assertRecipeId(id: string): void {
  if (!RECIPE_ID_RE.test(id)) {
    throw new ArenaRecipeError([
      'id: must start with a lower case letter or digit and use only letters, digits, "_" and "-"',
    ]);
  }
}

/**
 * Why Arena can never run a setup, each with its field; empty when it can. Saving refuses these.
 * A setup stored before the rule stays readable, so whatever runs one asks this too.
 */
export function recipeRunProblems(
  recipe: Pick<RecipeInput, "tool" | "provider_account" | "skill_files" | "helper_agents">,
): string[] {
  const problems: string[] = [];
  const paths = new Set(recipe.skill_files.map((file) => file.path));
  for (const [index, { path }] of recipe.skill_files.entries()) {
    const parts = path.split("/");
    const folder = parts[0]!;
    let problem: string | undefined;
    if (parts.length < 2 || !/^[a-z0-9][a-z0-9_-]*$/.test(folder)) {
      problem = 'must be inside a folder named for the skill, such as "review/SKILL.md"';
    } else if (folder === "synced") {
      problem = 'must not be in "synced", which the tool uses itself';
    } else if (!paths.has(`${folder}/SKILL.md`)) {
      problem = `needs "${folder}/SKILL.md" beside it`;
    } else if (parts.some((part) => Buffer.byteLength(part) > 255)) {
      problem = "has a name that is too long";
    } else if (parts.some((_, end) => end > 0 && paths.has(parts.slice(0, end).join("/")))) {
      problem = "is inside another skill file";
    }
    if (problem !== undefined) problems.push(`skill_files.${index}.path: ${problem}`);
  }
  if (recipe.helper_agents.length > 0 && recipe.tool !== "claude") {
    problems.push("helper_agents: only Claude Code setups can have helpers");
  }
  for (const [index, helper] of recipe.helper_agents.entries()) {
    for (const field of ["tool", "provider_account"] as const) {
      if (helper[field] !== undefined && helper[field] !== recipe[field]) {
        problems.push(`helper_agents.${index}.${field}: must be the same as the setup's`);
      }
    }
  }
  return problems;
}

/** Validates raw user input for a setup recipe. Unknown fields are rejected. */
export function parseRecipeInput(raw: unknown): RecipeInput {
  const parsed = recipeInputSchema.safeParse(raw);
  const problems = parsed.success
    ? recipeRunProblems(parsed.data)
    : formatZodProblems(parsed.error);
  if (!parsed.success || problems.length > 0) throw new ArenaRecipeError(problems);
  return parsed.data;
}

/** Parses JSON text and validates it as a setup recipe input. */
export function parseRecipeJson(text: string): RecipeInput {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ArenaRecipeError(["(recipe): not valid JSON"]);
  }
  return parseRecipeInput(raw);
}

/** Validates a stored versioned recipe record and verifies its content hash. */
export function parseStoredRecipe(raw: unknown): StoredRecipe {
  const parsed = storedRecipeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ArenaRecipeError(formatZodProblems(parsed.error));
  }
  const expectedHash = computeRecipeContentHash(extractSpec(parsed.data));
  if (parsed.data.content_hash !== expectedHash) {
    throw new ArenaRecipeError(["content_hash: does not match recipe contents"]);
  }
  return parsed.data;
}

function extractSpec(stored: StoredRecipe): RecipeInput {
  const spec: RecipeInput = {
    name: stored.name,
    tool: stored.tool,
    model: stored.model,
    provider_account: stored.provider_account,
    skill_files: stored.skill_files,
    helper_agents: stored.helper_agents,
  };
  if (stored.description !== undefined) spec.description = stored.description;
  if (stored.effort !== undefined) spec.effort = stored.effort;
  if (stored.prompt !== undefined) spec.prompt = stored.prompt;
  return spec;
}

/**
 * Deterministic SHA-256 over the recipe specification (excluding version number and
 * creation timestamp), with canonical ordering for skill files and helper agents.
 */
export function computeRecipeContentHash(spec: RecipeInput): string {
  const canonical = {
    name: spec.name,
    description: spec.description ?? null,
    tool: spec.tool,
    model: spec.model,
    effort: spec.effort ?? null,
    provider_account: spec.provider_account,
    prompt: spec.prompt ?? null,
    skill_files: [...spec.skill_files]
      .sort((a, b) => compareUtf8(a.path, b.path))
      .map((file) => ({ path: file.path, content: file.content })),
    helper_agents: [...spec.helper_agents]
      .sort((a, b) => compareUtf8(a.name, b.name))
      .map((helper) => ({
        name: helper.name,
        role: helper.role ?? null,
        tool: helper.tool ?? null,
        model: helper.model,
        effort: helper.effort ?? null,
        provider_account: helper.provider_account ?? null,
        prompt: helper.prompt ?? null,
      })),
  };
  return createHash("sha256")
    .update("holt-arena-recipe-v1\0")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
}

/** Where Arena recipes live under Holt's data directory. */
export function arenaRecipesDir(dataDir: string): string {
  return join(dataDir, "arena", "recipes");
}

function ensurePrivateDirectory(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ArenaRecipeError([`unsafe recipe directory: ${dir}`]);
  }
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function openDirectoryNoFollow(dir: string): number | undefined {
  try {
    return openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new ArenaRecipeError([`unsafe recipe directory: ${dir} (${code ?? "error"})`]);
  }
}

function readRegularFileNoFollow(filePath: string): string {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "error";
    throw new ArenaRecipeError([`cannot open recipe file (${code})`]);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new ArenaRecipeError(["recipe file is not a regular file"]);
    }
    const buffer = Buffer.alloc(MAX_STORED_RECIPE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_STORED_RECIPE_BYTES) {
      throw new ArenaRecipeError(["recipe file exceeds maximum allowed size"]);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
  } catch (error) {
    if (error instanceof ArenaRecipeError) throw error;
    throw new ArenaRecipeError(["recipe file is not valid UTF-8"]);
  } finally {
    closeSync(fd);
  }
}

export interface RecipeStoreOptions {
  now?: () => number;
}

/**
 * Immutable versioned storage for Arena setup recipes under `<data_dir>/arena/recipes`.
 *
 * Each recipe lives in `<data_dir>/arena/recipes/<id>/` with one read-only JSON
 * file per version (`v1.json`, `v2.json`, ...). Stored versions are never
 * overwritten; editing a recipe creates the next version number.
 */
export class RecipeStore {
  readonly rootDir: string;
  private readonly arenaDir: string;
  private readonly now: () => number;

  constructor(dataDir: string, options: RecipeStoreOptions = {}) {
    this.arenaDir = join(dataDir, "arena");
    this.rootDir = arenaRecipesDir(dataDir);
    this.now = options.now ?? Date.now;
  }

  private ensureRoot(): void {
    ensurePrivateDirectory(this.arenaDir);
    ensurePrivateDirectory(this.rootDir);
  }

  private readVersionsInDir(recipeDir: string): number[] {
    const fd = openDirectoryNoFollow(recipeDir);
    if (fd === undefined) return [];
    try {
      const names = readdirSync(`/proc/self/fd/${fd}`);
      const versions: number[] = [];
      for (const name of names) {
        const match = VERSION_FILE_RE.exec(name);
        if (match === null) continue;
        versions.push(Number(match[1]));
      }
      versions.sort((a, b) => a - b);
      return versions;
    } finally {
      closeSync(fd);
    }
  }

  private writeVersionFile(id: string, version: number, spec: RecipeInput): StoredRecipe {
    const recipeDir = join(this.rootDir, id);
    ensurePrivateDirectory(recipeDir);

    const record: StoredRecipe = {
      schema_version: RECIPE_SCHEMA_VERSION,
      id,
      version,
      created_at: new Date(this.now()).toISOString(),
      content_hash: computeRecipeContentHash(spec),
      name: spec.name,
      ...(spec.description === undefined ? {} : { description: spec.description }),
      tool: spec.tool,
      model: spec.model,
      ...(spec.effort === undefined ? {} : { effort: spec.effort }),
      provider_account: spec.provider_account,
      ...(spec.prompt === undefined ? {} : { prompt: spec.prompt }),
      skill_files: spec.skill_files,
      helper_agents: spec.helper_agents,
    };

    const payload = `${JSON.stringify(record, null, 2)}\n`;
    const tempPath = join(recipeDir, `.v${version}.${randomUUID()}.tmp`);
    const finalPath = join(recipeDir, `v${version}.json`);

    try {
      const fd = openSync(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o400,
      );
      try {
        const bytes = Buffer.from(payload, "utf8");
        let written = 0;
        while (written < bytes.length) {
          written += writeSync(fd, bytes, written);
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // `linkSync` fails with EEXIST if the version already exists, enforcing immutability.
      try {
        linkSync(tempPath, finalPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new ArenaRecipeError([`recipe "${id}" version ${version} already exists`]);
        }
        throw error;
      }
      unlinkSync(tempPath);
      syncDirectory(recipeDir);
      return record;
    } finally {
      rmSync(tempPath, { force: true });
    }
  }

  /** Creates a new recipe at version 1. Fails if the recipe already exists. */
  create(id: string, rawInput: unknown): StoredRecipe {
    assertRecipeId(id);
    const spec = parseRecipeInput(rawInput);
    this.ensureRoot();
    const existing = this.readVersionsInDir(join(this.rootDir, id));
    if (existing.length > 0) {
      throw new ArenaRecipeError([
        `recipe "${id}" already exists (use update to create a new version)`,
      ]);
    }
    return this.writeVersionFile(id, 1, spec);
  }

  /**
   * Edits an existing recipe by writing a brand-new immutable version (`latest + 1`).
   * Fails if the recipe does not exist yet.
   */
  update(id: string, rawInput: unknown): StoredRecipe {
    assertRecipeId(id);
    const spec = parseRecipeInput(rawInput);
    this.ensureRoot();
    const existing = this.readVersionsInDir(join(this.rootDir, id));
    if (existing.length === 0) {
      throw new ArenaRecipeError([`recipe "${id}" does not exist`]);
    }
    const nextVersion = existing[existing.length - 1]! + 1;
    return this.writeVersionFile(id, nextVersion, spec);
  }

  /** Returns all version numbers stored for a recipe, sorted ascending. */
  listVersions(id: string): number[] {
    assertRecipeId(id);
    const rootFd = openDirectoryNoFollow(this.rootDir);
    if (rootFd === undefined) return [];
    closeSync(rootFd);
    return this.readVersionsInDir(join(this.rootDir, id));
  }

  /**
   * Reads one stored recipe version, or the latest version when `version` is omitted.
   * Returns `undefined` if the recipe (or requested version) does not exist.
   */
  get(id: string, version?: number): StoredRecipe | undefined {
    assertRecipeId(id);
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw new ArenaRecipeError(["version: must be a positive integer"]);
    }
    const versions = this.listVersions(id);
    if (versions.length === 0) return undefined;
    const targetVersion = version ?? versions[versions.length - 1]!;
    if (!versions.includes(targetVersion)) return undefined;

    const recipeDir = join(this.rootDir, id);
    const dirFd = openDirectoryNoFollow(recipeDir);
    if (dirFd === undefined) return undefined;
    try {
      const text = readRegularFileNoFollow(`/proc/self/fd/${dirFd}/v${targetVersion}.json`);
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new ArenaRecipeError([`recipe "${id}" v${targetVersion}: not valid JSON`]);
      }
      const parsed = parseStoredRecipe(raw);
      if (parsed.id !== id) {
        throw new ArenaRecipeError([
          `recipe "${id}" v${targetVersion}: id mismatch (found "${parsed.id}")`,
        ]);
      }
      if (parsed.version !== targetVersion) {
        throw new ArenaRecipeError([
          `recipe "${id}" v${targetVersion}: version mismatch (found ${parsed.version})`,
        ]);
      }
      return parsed;
    } finally {
      closeSync(dirFd);
    }
  }

  /** Returns every stored version of one recipe in ascending version order. */
  listAllVersions(id: string): StoredRecipe[] {
    const versions = this.listVersions(id);
    return versions.map((version) => {
      const record = this.get(id, version);
      if (record === undefined) {
        throw new ArenaRecipeError([`recipe "${id}" v${version}: disappeared while reading`]);
      }
      return record;
    });
  }

  /** Returns the latest version of every stored recipe, sorted by id. */
  list(): StoredRecipe[] {
    const rootFd = openDirectoryNoFollow(this.rootDir);
    if (rootFd === undefined) return [];
    let ids: string[];
    try {
      const entries = readdirSync(`/proc/self/fd/${rootFd}`, { withFileTypes: true });
      ids = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          throw new ArenaRecipeError([`unsafe symlink in recipes directory: ${entry.name}`]);
        }
        if (entry.isDirectory() && RECIPE_ID_RE.test(entry.name)) {
          ids.push(entry.name);
        }
      }
      ids.sort(compareUtf8);
    } finally {
      closeSync(rootFd);
    }
    const recipes: StoredRecipe[] = [];
    for (const id of ids) {
      const latest = this.get(id);
      if (latest !== undefined) {
        recipes.push(latest);
      }
    }
    return recipes;
  }
}
