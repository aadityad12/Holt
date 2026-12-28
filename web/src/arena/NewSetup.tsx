/** `/arena/setups/new` and `/arena/setups/:id`: create or version an Arena setup recipe. */
import type { ArenaRecipeDto, ChatEffort, ChatModelOption } from "@holt/shared";
import { useCallback, useId, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  ApiResponseError,
  arenaRefusal,
  createArenaRecipe,
  fetchArenaRecipe,
  UnauthorizedError,
  updateArenaRecipe,
  type ArenaRecipeInput,
} from "../api.js";
import { formatEffortLabel } from "../components/ModelPicker.js";
import { relativeTime } from "../relative-time.js";
import { LoadFailure, Loading, refusalText, useLoad, type AuthProps } from "./common.js";
import { autoSetupName, type Catalog } from "./format.js";

/** The tools a match can run, by the name of the account's provider. */
const TOOLS = ["claude", "codex", "gemini"];

/** An id in the server's form from a name: "Opus, high effort" becomes `opus-high-effort`. */
function idOf(name: string): string {
  const id = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return id === "" ? `setup-${Date.now().toString(36)}` : id;
}

interface Choice {
  value: string;
  tool: string;
  provider: string;
  model: ChatModelOption;
}

interface SkillFileDraft {
  path: string;
  content: string;
}

interface HelperAgentDraft {
  name: string;
  role: string;
  model: string;
  effort: ChatEffort | "";
  prompt: string;
}

function modelGroupsOf(catalog: Catalog) {
  return catalog.providers
    .map((entry) => {
      const tool = entry.kind ?? (TOOLS.includes(entry.provider) ? entry.provider : undefined);
      if (tool === undefined || !TOOLS.includes(tool)) return undefined;
      return {
        provider: entry.provider,
        label: entry.label,
        // A setup names its model, so that later runs use the same one.
        choices: entry.models
          .filter((model) => model.id !== "default")
          .map((model): Choice => ({
            value: `${entry.provider}/${model.id}`,
            tool,
            provider: entry.provider,
            model,
          })),
      };
    })
    .filter(
      (group): group is NonNullable<typeof group> =>
        group !== undefined && group.choices.length > 0,
    );
}

function SetupForm({
  catalog,
  initial,
  backTo,
  backLabel,
  heading,
  submitLabel,
  savingLabel,
  onSubmit,
}: {
  catalog: Catalog;
  initial?: ArenaRecipeDto;
  backTo: string;
  backLabel: string;
  heading: string;
  submitLabel: string;
  savingLabel: string;
  onSubmit: (title: string, payload: ArenaRecipeInput) => Promise<void>;
}) {
  const id = useId();
  const groups = modelGroupsOf(catalog);
  const choices = groups.flatMap((group) => group.choices);
  const initialChoice =
    initial === undefined
      ? (choices[0]?.value ?? "")
      : `${initial.provider_account}/${initial.model}`;
  const [picked, setPicked] = useState(
    choices.some((c) => c.value === initialChoice) ? initialChoice : (choices[0]?.value ?? ""),
  );
  const [effort, setEffort] = useState<ChatEffort | "">(initial?.effort ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [skillFiles, setSkillFiles] = useState<SkillFileDraft[]>(() =>
    (initial?.skill_files ?? []).map((f) => ({ path: f.path, content: f.content })),
  );
  const [helperAgents, setHelperAgents] = useState<HelperAgentDraft[]>(() =>
    (initial?.helper_agents ?? []).map((h) => ({
      name: h.name,
      role: h.role ?? "",
      model: h.model,
      effort: h.effort ?? "",
      prompt: h.prompt ?? "",
    })),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const choice = choices.find(({ value }) => value === picked) ?? choices[0];
  const efforts = choice?.model.supported_efforts ?? [];
  const kept = effort !== "" && efforts.includes(effort) ? effort : "";
  const suggested =
    choice === undefined ? "" : autoSetupName(choice.model.display_name, kept || null);

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (choice === undefined || busy) return;
    const title = name.trim() === "" ? suggested : name.trim();
    const cleanedSkills = skillFiles
      .map((f) => ({ path: f.path.trim(), content: f.content }))
      .filter((f) => f.path !== "");
    const cleanedHelpers = helperAgents
      .map((h) => ({
        name: h.name.trim(),
        ...(h.role.trim() === "" ? {} : { role: h.role.trim() }),
        model: h.model.trim() || choice.model.id,
        ...(h.effort === "" ? {} : { effort: h.effort }),
        ...(h.prompt.trim() === "" ? {} : { prompt: h.prompt.trim() }),
      }))
      .filter((h) => h.name !== "");

    setBusy(true);
    setError("");
    void onSubmit(title, {
      name: title,
      ...(description.trim() === "" ? {} : { description: description.trim() }),
      tool: choice.tool,
      provider_account: choice.provider,
      model: choice.model.id,
      ...(kept === "" ? {} : { effort: kept }),
      ...(prompt.trim() === "" ? {} : { prompt: prompt.trim() }),
      skill_files: cleanedSkills,
      helper_agents: cleanedHelpers,
    }).catch((failure: unknown) => {
      if (failure instanceof UnauthorizedError) return;
      setBusy(false);
      setError(
        arenaRefusal(failure)?.error === "recipe_exists"
          ? "There is already a setup with this name. Give this one another name."
          : refusalText(failure, "Unable to save the setup."),
      );
    });
  };

  return (
    <section aria-labelledby="arena-setup">
      <p>
        <Link to={backTo} className="arena-back">
          {backLabel}
        </Link>
      </p>
      <h1 id="arena-setup" className="page-title">
        {heading}
      </h1>
      {choices.length === 0 ? (
        <div className="card">
          <p>
            Holt found no models to use. Arena needs a configured Claude, Codex or Gemini provider
            that can chat.
          </p>
        </div>
      ) : (
        <form className="card arena-form" onSubmit={save}>
          <label className="arena-field">
            Model
            <select value={choice?.value} onChange={(event) => setPicked(event.target.value)}>
              {groups.map((group) => (
                <optgroup key={group.provider} label={group.label}>
                  {group.choices.map(({ value, model }) => (
                    <option key={value} value={value}>
                      {model.display_name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          {efforts.length === 0 ? null : (
            <label className="arena-field">
              Effort
              <select
                value={kept}
                onChange={(event) => setEffort(event.target.value as ChatEffort | "")}
              >
                <option value="">Default</option>
                {efforts.map((level) => (
                  <option key={level} value={level}>
                    {formatEffortLabel(level)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="arena-field">
            Extra instructions (optional)
            <textarea
              rows={4}
              maxLength={16_000}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              aria-describedby={`${id}-prompt`}
            />
          </label>
          <p id={`${id}-prompt`} className="arena-note">
            Added to the task. Use this to test whether a way of working helps.
          </p>
          <label className="arena-field">
            Name
            <input
              type="text"
              maxLength={120}
              value={name}
              onChange={(event) => setName(event.target.value)}
              aria-describedby={`${id}-name`}
            />
          </label>
          <p id={`${id}-name`} className="arena-note">
            Left empty, it is called “{suggested}”.
          </p>
          <label className="arena-field">
            Description (optional)
            <input
              type="text"
              maxLength={1000}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>

          <fieldset className="arena-choices">
            <legend>Skill files (optional)</legend>
            {skillFiles.map((file, index) => (
              <div key={index} className="arena-subitem">
                <label className="arena-field">
                  File path
                  <input
                    type="text"
                    placeholder="SKILL.md"
                    value={file.path}
                    onChange={(event) =>
                      setSkillFiles((prev) =>
                        prev.map((item, i) =>
                          i === index ? { ...item, path: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
                <label className="arena-field">
                  Content
                  <textarea
                    rows={3}
                    value={file.content}
                    onChange={(event) =>
                      setSkillFiles((prev) =>
                        prev.map((item, i) =>
                          i === index ? { ...item, content: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setSkillFiles((prev) => prev.filter((_, i) => i !== index))}
                >
                  Remove skill file
                </button>
              </div>
            ))}
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setSkillFiles((prev) => [...prev, { path: "", content: "" }])}
            >
              Add skill file
            </button>
          </fieldset>

          <fieldset className="arena-choices">
            <legend>Helper agents (optional)</legend>
            {helperAgents.map((helper, index) => (
              <div key={index} className="arena-subitem">
                <label className="arena-field">
                  Helper name
                  <input
                    type="text"
                    placeholder="reviewer"
                    value={helper.name}
                    onChange={(event) =>
                      setHelperAgents((prev) =>
                        prev.map((item, i) =>
                          i === index ? { ...item, name: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
                <label className="arena-field">
                  Helper model
                  <input
                    type="text"
                    placeholder={choice?.model.id ?? "haiku"}
                    value={helper.model}
                    onChange={(event) =>
                      setHelperAgents((prev) =>
                        prev.map((item, i) =>
                          i === index ? { ...item, model: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
                <label className="arena-field">
                  Role (optional)
                  <input
                    type="text"
                    placeholder="Code reviewer"
                    value={helper.role}
                    onChange={(event) =>
                      setHelperAgents((prev) =>
                        prev.map((item, i) =>
                          i === index ? { ...item, role: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
                <label className="arena-field">
                  Helper instructions (optional)
                  <textarea
                    rows={2}
                    value={helper.prompt}
                    onChange={(event) =>
                      setHelperAgents((prev) =>
                        prev.map((item, i) =>
                          i === index ? { ...item, prompt: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setHelperAgents((prev) => prev.filter((_, i) => i !== index))}
                >
                  Remove helper
                </button>
              </div>
            ))}
            <button
              type="button"
              className="btn-secondary"
              onClick={() =>
                setHelperAgents((prev) => [
                  ...prev,
                  { name: "", role: "", model: choice?.model.id ?? "", effort: "", prompt: "" },
                ])
              }
            >
              Add helper agent
            </button>
          </fieldset>

          {error === "" ? null : (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
          <div className="arena-actions">
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? savingLabel : submitLabel}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

export function NewSetup({
  catalog,
  onUnauthorized,
  onAdded,
}: AuthProps & { catalog: Catalog; onAdded: (recipe: ArenaRecipeDto) => void }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const hasMatchParams = params.has("task") || params.has("setup") || params.has("repeats");
  const back = hasMatchParams ? `/arena/new?${params.toString()}` : "/arena/new";

  return (
    <SetupForm
      catalog={catalog}
      backTo={back}
      backLabel="New match"
      heading="Add a setup"
      submitLabel="Save setup"
      savingLabel="Saving…"
      onSubmit={async (title, payload) => {
        const { recipe } = await createArenaRecipe(idOf(title), payload, { onUnauthorized });
        onAdded(recipe);
        const next = new URLSearchParams(params);
        next.append("setup", recipe.id);
        navigate(`/arena/new?${next.toString()}`);
      }}
    />
  );
}

export function EditSetup({
  catalog,
  onUnauthorized,
  onUpdated,
}: AuthProps & { catalog: Catalog; onUpdated: (recipe: ArenaRecipeDto) => void }) {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const load = useCallback(
    (signal: AbortSignal) => fetchArenaRecipe(id, { signal, onUnauthorized }),
    [id, onUnauthorized],
  );
  const { data, failure, reload } = useLoad(load);

  if (data === undefined) {
    const missing = failure instanceof ApiResponseError && failure.status === 404;
    return (
      <section aria-labelledby="arena-setup">
        <p>
          <Link to="/arena/setups" className="arena-back">
            All setups
          </Link>
        </p>
        <h1 id="arena-setup" className="page-title">
          {missing ? "Setup not found" : "Setup"}
        </h1>
        {missing ? (
          <p className="page-lead">There is no setup with that name.</p>
        ) : failure === undefined ? (
          <Loading>Loading setup…</Loading>
        ) : (
          <LoadFailure failure={failure} fallback="Unable to load the setup." onRetry={reload} />
        )}
      </section>
    );
  }

  return (
    <>
      <SetupForm
        key={`${data.recipe.id}@${data.recipe.version}`}
        catalog={catalog}
        initial={data.recipe}
        backTo="/arena/setups"
        backLabel="All setups"
        heading={`${data.recipe.name} (v${data.recipe.version})`}
        submitLabel={`Save as v${data.recipe.version + 1}`}
        savingLabel="Saving new version…"
        onSubmit={async (_title, payload) => {
          const { recipe } = await updateArenaRecipe(data.recipe.id, payload, { onUnauthorized });
          onUpdated(recipe);
          navigate("/arena/setups");
        }}
      />
      {data.versions.length > 0 ? (
        <section className="feed-section" aria-labelledby="arena-setup-versions">
          <div className="feed-section-head">
            <h2 id="arena-setup-versions" className="feed-section-title">
              Version history
            </h2>
            <span className="feed-section-count">{data.versions.length}</span>
          </div>
          <div className="row-list">
            {[...data.versions].reverse().map((ver) => (
              <article key={ver.version} className="card session-row">
                <div className="session-row-main">
                  <strong>
                    v{ver.version} · {ver.name}
                  </strong>
                  <p className="item-row-meta">
                    <span className="meta-part">{ver.model}</span>
                    {ver.effort ? (
                      <span className="meta-part">{formatEffortLabel(ver.effort)} effort</span>
                    ) : null}
                    {ver.skill_files.length > 0 ? (
                      <span className="meta-part">{ver.skill_files.length} skill files</span>
                    ) : null}
                    {ver.helper_agents.length > 0 ? (
                      <span className="meta-part">{ver.helper_agents.length} helpers</span>
                    ) : null}
                    <span className="meta-part">{relativeTime(ver.created_at)}</span>
                  </p>
                </div>
              </article>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}
