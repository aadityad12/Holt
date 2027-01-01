/** How one setup differs from another: in a sentence, for its history, and as a name. */
import type { ArenaRecipeDto } from "@holt/shared";
import type { ArenaRecipeInput } from "../api/arena.js";
import { formatEffortLabel } from "../components/ModelPicker.js";
import type { FileDraft } from "./fields.js";
import {
  autoSetupName,
  effortWords,
  listOf,
  modelLabel,
  skillNames,
  type Catalog,
} from "./format.js";

export interface SkillDraft {
  name: string;
  /** Paths inside the skill's folder; the first is `SKILL.md`. */
  files: FileDraft[];
}

export function skillsOf(files: ArenaRecipeDto["skill_files"]): SkillDraft[] {
  return skillNames({ skill_files: files }).map((folder) => {
    const own = files
      .filter(({ path }) => path.split("/")[0] === folder)
      // A file stored before skills had folders is the skill itself.
      .map(({ path, content }) => ({
        path: path.includes("/") ? path.slice(folder.length + 1) : "SKILL.md",
        content,
      }));
    return {
      name: folder.replace(/\.md$/i, "").toLowerCase(),
      files: own.sort((a, b) => Number(b.path === "SKILL.md") - Number(a.path === "SKILL.md")),
    };
  });
}

interface Part {
  kind: "skill" | "helper" | "instructions";
  name: string;
  now: "added" | "removed" | "changed";
}

/** The skills, helpers and instructions that differ. */
function partsBetween(before: ArenaRecipeInput, after: ArenaRecipeInput): Part[] {
  const compare = (
    kind: Part["kind"],
    textsOf: (setup: ArenaRecipeInput) => (readonly [string, string])[],
  ): Part[] => {
    const [old, now] = [new Map(textsOf(before)), new Map(textsOf(after))];
    return [...new Set([...old.keys(), ...now.keys()])]
      .filter((name) => old.get(name) !== now.get(name))
      .map((name) => ({
        kind,
        name,
        now: !old.has(name) ? "added" : now.has(name) ? "changed" : "removed",
      }));
  };
  return [
    ...compare("instructions", ({ prompt = "" }) =>
      prompt.trim() === "" ? [] : [["instructions", prompt.trim()]],
    ),
    ...compare("skill", (setup) =>
      skillsOf(setup.skill_files).map(({ name, files }) => [name, JSON.stringify(files)]),
    ),
    ...compare("helper", (setup) =>
      setup.helper_agents.map((helper) => [
        helper.name,
        JSON.stringify([
          helper.model,
          helper.effort ?? null,
          helper.role ?? "",
          helper.prompt ?? "",
          helper.tool ?? setup.tool,
          helper.provider_account ?? setup.provider_account,
        ]),
      ]),
    ),
  ];
}

const isSameEffort = (a: ArenaRecipeInput, b: ArenaRecipeInput) =>
  (a.effort ?? null) === (b.effort ?? null);

/**
 * "Only difference: review skill.", or every difference where there are more. Another tool has
 * other commands and permissions too, so there the model is never the only one. Null when a run
 * of one is a run of the other: their names do not count.
 */
export function differenceOf(a: ArenaRecipeInput, b: ArenaRecipeInput): string | null {
  const isSameTool = a.tool === b.tool;
  const differences = [
    ...(isSameTool && a.model !== b.model ? ["model"] : []),
    ...(isSameTool && a.provider_account !== b.provider_account ? ["account"] : []),
    ...(isSameEffort(a, b) ? [] : ["effort"]),
    ...partsBetween(a, b).map(({ kind, name, now }) =>
      kind === "instructions"
        ? "extra instructions"
        : `${now === "changed" ? "contents of the " : ""}${name} ${kind}`,
    ),
  ];
  if (!isSameTool)
    return `Different tools and models.${differences.length === 0 ? "" : ` Also different: ${listOf(differences)}.`}`;
  return differences.length === 0
    ? null
    : `${differences.length === 1 ? "Only difference" : "Differences"}: ${listOf(differences)}.`;
}

/** What changed from one version to the next, in words. */
export function changesBetween(
  before: ArenaRecipeDto,
  after: ArenaRecipeDto,
  providers: Catalog["providers"],
): string[] {
  return [
    ...(before.name === after.name ? [] : [`Name: ${before.name} → ${after.name}`]),
    ...(before.model === after.model && before.provider_account === after.provider_account
      ? []
      : [`Model: ${modelLabel(before.model, providers)} → ${modelLabel(after.model, providers)}`]),
    ...(isSameEffort(before, after)
      ? []
      : [`Effort: ${formatEffortLabel(before.effort)} → ${formatEffortLabel(after.effort)}`]),
    ...partsBetween(before, after).map(({ kind, name, now }) =>
      kind === "instructions"
        ? `Extra instructions ${now}`
        : `${kind === "skill" ? "Skill" : "Helper"} “${name}” ${now}`,
    ),
  ];
}

/** A name that says how `next` was made from `source`: "Opus 5.6 + review". */
export function variationName(
  source: ArenaRecipeInput,
  next: ArenaRecipeInput,
  providers: Catalog["providers"],
): string {
  const [old, now] = [modelLabel(source.model, providers), modelLabel(next.model, providers)];
  const [oldAuto, nowAuto] = [autoSetupName(old, source.effort), autoSetupName(now, next.effort)];
  let base = source.name;
  if (base.includes(oldAuto)) base = base.split(oldAuto).join(nowAuto);
  else {
    if (old !== now) base = base.includes(old) ? base.split(old).join(now) : `${base}, on ${now}`;
    if (!isSameEffort(source, next)) base += `, ${effortWords(next.effort).toLowerCase()}`;
  }
  return partsBetween(source, next).reduce((name, part) => {
    const added = ` + ${part.name}`;
    if (part.now === "added") return name + added;
    if (part.now === "changed") return `${name}, other ${part.name}`;
    return name.endsWith(added) ? name.slice(0, -added.length) : `${name} without ${part.name}`;
  }, base);
}

/** An id in the server's form from a name: "Opus, high effort" becomes `opus-high-effort`. */
export function idOf(name: string): string {
  const id = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return id === "" ? `setup-${Date.now().toString(36)}` : id;
}

/** The name with an id, numbered where another setup has either: "Opus 5.6 + review 2". */
export function freeName(name: string, recipes: readonly ArenaRecipeDto[]) {
  for (let number = 1; ; number += 1) {
    const end = number === 1 ? "" : ` ${number}`;
    const free = {
      name: name.slice(0, 120 - end.length) + end,
      id: idOf(name).slice(0, 64 - end.length) + end.replace(" ", "-"),
    };
    if (!recipes.some((recipe) => recipe.name === free.name || recipe.id === free.id)) return free;
  }
}
