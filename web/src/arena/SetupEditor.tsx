/** `/arena/setups/new` and `/arena/setups/:id`: make a setup, or save a new version of one. */
import type {
  ArenaRecipeDto,
  ChatEffort,
  ChatModelOption,
  ChatProviderModelsDto,
} from "@holt/shared";
import { useCallback, useId, useState, type FormEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  createArenaRecipe,
  fetchArenaRecipe,
  updateArenaRecipe,
  type ArenaRecipeInput,
} from "../api.js";
import { formatEffortLabel, formatModelLabel } from "../components/ModelPicker.js";
import { relativeTime } from "../relative-time.js";
import type { PageProps } from "./ArenaPage.js";
import { BackLink, ErrorText, Unloaded, useAction, useLoad, useOrigin } from "./common.js";
import { autoSetupName, skillNames, type Catalog } from "./format.js";

/** The tools a match can run, by the name of the account's provider. */
const TOOLS = ["claude", "codex", "gemini"];
const SKILL_NAME = /^[a-z0-9][a-z0-9_-]*$/;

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

interface SkillDraft {
  name: string;
  /** Paths inside the skill's folder; the first is `SKILL.md`. */
  files: { path: string; content: string }[];
}

type HelperDraft = ArenaRecipeDto["helper_agents"][number];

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

/** What changed from one version to the next, in words. */
export function changesBetween(
  before: ArenaRecipeDto,
  after: ArenaRecipeDto,
  providers: Catalog["providers"],
): string[] {
  const model = (recipe: ArenaRecipeDto) =>
    formatModelLabel(recipe.model, providers) ?? recipe.model;
  const sets = (
    what: string,
    old: ReadonlyMap<string, string>,
    now: ReadonlyMap<string, string>,
  ): string[] => [
    ...[...now.keys()].filter((name) => !old.has(name)).map((name) => `${what} “${name}” added`),
    ...[...old.keys()].filter((name) => !now.has(name)).map((name) => `${what} “${name}” removed`),
    ...[...now]
      .filter(([name, value]) => old.has(name) && old.get(name) !== value)
      .map(([name]) => `${what} “${name}” changed`),
  ];
  const skills = (recipe: ArenaRecipeDto) =>
    new Map(skillsOf(recipe.skill_files).map(({ name, files }) => [name, JSON.stringify(files)]));
  const helpers = (recipe: ArenaRecipeDto) =>
    new Map(recipe.helper_agents.map((helper) => [helper.name, JSON.stringify(helper)]));
  return [
    ...(before.name === after.name ? [] : [`Name: ${before.name} → ${after.name}`]),
    ...(before.model === after.model && before.provider_account === after.provider_account
      ? []
      : [`Model: ${model(before)} → ${model(after)}`]),
    ...((before.effort ?? null) === (after.effort ?? null)
      ? []
      : [`Effort: ${formatEffortLabel(before.effort)} → ${formatEffortLabel(after.effort)}`]),
    ...((before.prompt ?? "") === (after.prompt ?? "")
      ? []
      : [
          before.prompt === undefined
            ? "Extra instructions added"
            : after.prompt === undefined
              ? "Extra instructions removed"
              : "Extra instructions changed",
        ]),
    ...sets("Skill", skills(before), skills(after)),
    ...sets("Helper", helpers(before), helpers(after)),
  ];
}

interface Group {
  provider: string;
  label: string;
  tool: string;
  models: ChatModelOption[];
}

function groupsOf(providers: readonly ChatProviderModelsDto[]): Group[] {
  return providers.flatMap((entry) => {
    const tool = entry.kind ?? entry.provider;
    // A setup names its model, so that later runs use the same one.
    const models = entry.models.filter(({ id }) => id !== "default");
    return TOOLS.includes(tool) && models.length > 0
      ? [{ provider: entry.provider, label: entry.label, tool, models }]
      : [];
  });
}

/** The efforts a model offers. A stored one it does not list stays chosen, and is marked. */
function EffortSelect({
  label,
  model,
  value,
  onChange,
}: {
  label: string;
  model: ChatModelOption | undefined;
  value: ChatEffort | null | undefined;
  onChange: (effort: ChatEffort | null) => void;
}) {
  const efforts = model?.supported_efforts ?? [];
  const isStray = value != null && !efforts.includes(value);
  if (efforts.length === 0 && !isStray) return null;
  return (
    <label className="arena-field">
      <span>{label}</span>
      <select
        value={value ?? ""}
        onChange={(event) =>
          onChange(event.target.value === "" ? null : (event.target.value as ChatEffort))
        }
      >
        <option value="">Default</option>
        {isStray ? (
          <option value={value}>{formatEffortLabel(value)} (not offered now)</option>
        ) : null}
        {efforts.map((level) => (
          <option key={level} value={level}>
            {formatEffortLabel(level)}
          </option>
        ))}
      </select>
    </label>
  );
}

function SetupForm({
  catalog,
  initial,
  submitLabel,
  onSubmit,
}: {
  catalog: Catalog;
  initial: ArenaRecipeDto | undefined;
  submitLabel: string;
  onSubmit: (input: ArenaRecipeInput) => Promise<void>;
}) {
  const id = useId();
  const groups = groupsOf(catalog.providers);
  const first = groups[0];
  const [account, setAccount] = useState(initial?.provider_account ?? first?.provider ?? "");
  const [modelId, setModelId] = useState(initial?.model ?? first?.models[0]?.id ?? "");
  const [effort, setEffort] = useState<ChatEffort | null>(initial?.effort ?? null);
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [skills, setSkills] = useState(() => skillsOf(initial?.skill_files ?? []));
  const [helpers, setHelpers] = useState<HelperDraft[]>(initial?.helper_agents ?? []);
  const { busy, error, setError, run } = useAction();

  const group = groups.find(({ provider }) => provider === account);
  const model = group?.models.find((entry) => entry.id === modelId);
  const isStored = initial?.provider_account === account && initial.model === modelId;
  const tool = group?.tool ?? initial?.tool ?? "";
  const hasHelpers = tool === "claude";
  const suggested = autoSetupName(model?.display_name ?? modelId, effort);

  const pickModel = (value: string) => {
    const cut = value.indexOf("/");
    const provider = value.slice(0, cut);
    const next = value.slice(cut + 1);
    setAccount(provider);
    setModelId(next);
    const offered = groups
      .find((entry) => entry.provider === provider)
      ?.models.find((entry) => entry.id === next)?.supported_efforts;
    if (effort !== null && offered !== undefined && !offered.includes(effort)) setEffort(null);
  };
  const changeSkill = (index: number, over: Partial<SkillDraft>) =>
    setSkills(skills.map((skill, at) => (at === index ? { ...skill, ...over } : skill)));
  const changeFile = (
    index: number,
    fileIndex: number,
    over: Partial<SkillDraft["files"][number]>,
  ) =>
    changeSkill(index, {
      files: skills[index]!.files.map((file, at) =>
        at === fileIndex ? { ...file, ...over } : file,
      ),
    });
  const changeHelper = (index: number, over: Partial<HelperDraft>) =>
    setHelpers(helpers.map((helper, at) => (at === index ? { ...helper, ...over } : helper)));

  const save = (event: FormEvent) => {
    event.preventDefault();
    const names = skills.map((skill) => skill.name.trim());
    const problem = names.some((entry) => !SKILL_NAME.test(entry))
      ? "Give each skill a name of small letters, digits and dashes, such as “review”."
      : new Set(names).size < names.length
        ? "Two skills have the same name."
        : hasHelpers &&
            helpers.some((helper) => !/^[a-z][a-z0-9_-]{0,63}$/.test(helper.name.trim()))
          ? "Give each helper a name of small letters, digits and dashes, such as “reviewer”."
          : "";
    setError(problem);
    if (problem !== "") return;
    run(
      () =>
        onSubmit({
          name: name.trim() === "" ? suggested : name.trim(),
          ...(initial?.description === undefined ? {} : { description: initial.description }),
          tool,
          provider_account: account,
          model: modelId,
          ...(effort === null ? {} : { effort }),
          ...(prompt.trim() === "" ? {} : { prompt: prompt.trim() }),
          skill_files: skills.flatMap((skill, index) =>
            skill.files
              .filter(({ path }) => path.trim() !== "")
              .map(({ path, content }) => ({ path: `${names[index]}/${path.trim()}`, content })),
          ),
          helper_agents: hasHelpers
            ? helpers.map(({ name: own, role, prompt: text, ...rest }) => ({
                ...rest,
                name: own.trim(),
                ...(role === undefined || role.trim() === "" ? {} : { role: role.trim() }),
                ...(text === undefined || text.trim() === "" ? {} : { prompt: text.trim() }),
              }))
            : [],
        }),
      "Unable to save the setup.",
    );
  };

  if (groups.length === 0 && initial === undefined) {
    return (
      <p>
        Holt found no models to use. Arena needs Claude, Codex or Gemini to be set up for chats
        first.
      </p>
    );
  }
  return (
    <form className="arena-form" onSubmit={save}>
      <fieldset>
        <legend>Model</legend>
        <div className="arena-pair">
          <label className="arena-field">
            <span>Model</span>
            <select
              value={`${account}/${modelId}`}
              onChange={(event) => pickModel(event.target.value)}
            >
              {model === undefined && isStored ? (
                <option value={`${account}/${modelId}`}>{modelId} (not available now)</option>
              ) : null}
              {groups.map((entry) => (
                <optgroup key={entry.provider} label={entry.label}>
                  {entry.models.map((option) => (
                    <option key={option.id} value={`${entry.provider}/${option.id}`}>
                      {option.display_name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <EffortSelect label="Effort" model={model} value={effort} onChange={setEffort} />
        </div>
        {model === undefined && isStored ? (
          <p className="arena-notice">
            This model is not offered on this Holt now. The setup keeps it until you choose another.
          </p>
        ) : null}
        <label className="arena-field">
          <span>Extra instructions (optional)</span>
          <textarea
            rows={4}
            maxLength={16_000}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            aria-describedby={`${id}-prompt`}
          />
          <span id={`${id}-prompt`} className="arena-note">
            Added to every task. Use this to find out whether a way of working helps.
          </span>
        </label>
        <label className="arena-field">
          <span>Name</span>
          <input
            type="text"
            maxLength={120}
            value={name}
            placeholder={suggested}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
      </fieldset>

      <fieldset>
        <legend>Skills</legend>
        <p className="arena-note">
          Written guides the setup can read when it needs them. Optional.
        </p>
        {skills.map((skill, index) => (
          <div key={index} className="arena-item">
            <label className="arena-field">
              <span>Skill name</span>
              <input
                type="text"
                placeholder="review"
                spellCheck={false}
                autoCapitalize="off"
                value={skill.name}
                onChange={(event) => changeSkill(index, { name: event.target.value })}
              />
            </label>
            {skill.files.map((file, fileIndex) => (
              <div key={fileIndex} className="arena-file">
                {fileIndex === 0 ? null : (
                  <label className="arena-field">
                    <span>File in this skill</span>
                    <input
                      type="text"
                      className="arena-code"
                      placeholder="checklist.md"
                      spellCheck={false}
                      autoCapitalize="off"
                      value={file.path}
                      onChange={(event) =>
                        changeFile(index, fileIndex, { path: event.target.value })
                      }
                    />
                  </label>
                )}
                <label className="arena-field">
                  <span>{fileIndex === 0 ? "What it says" : "Content"}</span>
                  <textarea
                    rows={fileIndex === 0 ? 7 : 4}
                    className="arena-code"
                    value={file.content}
                    onChange={(event) =>
                      changeFile(index, fileIndex, { content: event.target.value })
                    }
                  />
                </label>
              </div>
            ))}
            <div className="arena-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() =>
                  changeSkill(index, { files: [...skill.files, { path: "", content: "" }] })
                }
              >
                Add a file to it
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setSkills(skills.filter((_, at) => at !== index))}
              >
                Remove this skill
              </button>
            </div>
          </div>
        ))}
        <button
          type="button"
          className="btn-secondary"
          onClick={() =>
            setSkills([...skills, { name: "", files: [{ path: "SKILL.md", content: "" }] }])
          }
        >
          Add a skill
        </button>
      </fieldset>

      <fieldset>
        <legend>Helpers</legend>
        {!hasHelpers ? (
          <p className="arena-note">
            Only Claude setups can have helpers.
            {helpers.length === 0 ? "" : " The ones of this setup are left out when you save."}
          </p>
        ) : (
          <>
            <p className="arena-note">
              Other models the main one can hand parts of the work to. Optional.
            </p>
            {helpers.map((helper, index) => {
              const helperModel = group?.models.find((entry) => entry.id === helper.model);
              return (
                <div key={index} className="arena-item">
                  <div className="arena-pair">
                    <label className="arena-field">
                      <span>Helper name</span>
                      <input
                        type="text"
                        placeholder="reviewer"
                        spellCheck={false}
                        autoCapitalize="off"
                        value={helper.name}
                        onChange={(event) => changeHelper(index, { name: event.target.value })}
                      />
                    </label>
                    <label className="arena-field">
                      <span>Helper model</span>
                      <select
                        value={helper.model}
                        onChange={(event) =>
                          changeHelper(index, { model: event.target.value, effort: null })
                        }
                      >
                        {helperModel === undefined ? (
                          <option value={helper.model}>{helper.model} (not available now)</option>
                        ) : null}
                        {group?.models.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.display_name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <EffortSelect
                      label="Helper effort"
                      model={helperModel}
                      value={helper.effort}
                      onChange={(next) => changeHelper(index, { effort: next })}
                    />
                  </div>
                  <label className="arena-field">
                    <span>When to use it</span>
                    <input
                      type="text"
                      maxLength={200}
                      placeholder="Reviews finished code"
                      value={helper.role ?? ""}
                      onChange={(event) => changeHelper(index, { role: event.target.value })}
                    />
                  </label>
                  <label className="arena-field">
                    <span>Its instructions (optional)</span>
                    <textarea
                      rows={3}
                      value={helper.prompt ?? ""}
                      onChange={(event) => changeHelper(index, { prompt: event.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setHelpers(helpers.filter((_, at) => at !== index))}
                  >
                    Remove this helper
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              className="btn-secondary"
              onClick={() =>
                setHelpers([
                  ...helpers,
                  { name: "", model: group?.models[0]?.id ?? modelId, effort: null },
                ])
              }
            >
              Add a helper
            </button>
          </>
        )}
      </fieldset>
      <ErrorText>{error}</ErrorText>
      <div className="arena-actions">
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy ? "Saving…" : submitLabel}
        </button>
      </div>
    </form>
  );
}

/** Back to where the person came from. A new match gets the saved version among its setups. */
function useReturn(reloadCatalog: () => void) {
  const navigate = useNavigate();
  const { to, state } = useOrigin({ to: "/arena/setups", label: "Setups" });
  return (saved: ArenaRecipeDto) => {
    reloadCatalog();
    const [path, search] = to.split("?");
    if (path !== "/arena/new") {
      navigate(to, { state });
      return;
    }
    const params = new URLSearchParams(search);
    const others = params.getAll("setup").filter((key) => key.split("@")[0] !== saved.id);
    params.delete("setup");
    for (const key of [...others, `${saved.id}@${saved.version}`]) params.append("setup", key);
    navigate(`${path}?${params.toString()}`, { state });
  };
}

const BACK = { to: "/arena/setups", label: "Setups" };

export function NewSetup({ catalog, reloadCatalog, onUnauthorized }: PageProps) {
  const goBack = useReturn(reloadCatalog);
  const copied = useSearchParams()[0].get("copy");
  const source = catalog.recipes?.find((recipe) => recipe.id === copied);
  return (
    <section aria-labelledby="arena-setup">
      <BackLink {...BACK} />
      <h1 id="arena-setup" className="page-title">
        {source === undefined ? "New setup" : `Copy of ${source.name}`}
      </h1>
      <SetupForm
        catalog={catalog}
        initial={source === undefined ? undefined : { ...source, name: `${source.name}, copy` }}
        submitLabel="Save setup"
        onSubmit={(input) =>
          createArenaRecipe(idOf(input.name), input, { onUnauthorized }).then(({ recipe }) =>
            goBack(recipe),
          )
        }
      />
    </section>
  );
}

export function EditSetup({ catalog, reloadCatalog, onUnauthorized }: PageProps) {
  const { id = "" } = useParams<{ id: string }>();
  const goBack = useReturn(reloadCatalog);
  const load = useCallback(
    (signal: AbortSignal) => fetchArenaRecipe(id, { signal, onUnauthorized }),
    [id, onUnauthorized],
  );
  const loaded = useLoad(load);
  if (loaded.data === undefined) return <Unloaded what="setup" back={BACK} loaded={loaded} />;

  const { recipe, versions } = loaded.data;
  const history = [...versions].sort((a, b) => b.version - a.version);
  return (
    <section aria-labelledby="arena-setup">
      <BackLink {...BACK} />
      <h1 id="arena-setup" className="page-title">
        {recipe.name}
      </h1>
      <p className="arena-lead">
        Saving makes version {recipe.version + 1}. Results of earlier versions stay as they are.
      </p>
      <SetupForm
        catalog={catalog}
        initial={recipe}
        submitLabel={`Save version ${recipe.version + 1}`}
        onSubmit={(input) =>
          updateArenaRecipe(recipe.id, input, { onUnauthorized }).then((answer) =>
            goBack(answer.recipe),
          )
        }
      />
      <section aria-labelledby="arena-setup-versions">
        <h2 id="arena-setup-versions" className="arena-section-title">
          Versions
        </h2>
        <ol className="arena-versions">
          {history.map((entry, index) => {
            const before = history[index + 1];
            const changes =
              before === undefined ? [] : changesBetween(before, entry, catalog.providers);
            return (
              <li key={entry.version}>
                <strong>Version {entry.version}</strong>
                <span className="arena-quiet">{relativeTime(entry.created_at)}</span>
                <span>
                  {before === undefined
                    ? "First version"
                    : changes.length === 0
                      ? "Nothing changed"
                      : changes.join(". ")}
                </span>
              </li>
            );
          })}
        </ol>
      </section>
    </section>
  );
}
