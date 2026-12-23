/** `/arena/setups/new`: a model, its effort and extra instructions, under a name. */
import type { ArenaRecipeDto, ChatEffort, ChatModelOption } from "@holt/shared";
import { useId, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { arenaRefusal, createArenaRecipe, UnauthorizedError } from "../api.js";
import { formatEffortLabel } from "../components/ModelPicker.js";
import { refusalText, type AuthProps } from "./common.js";
import type { Catalog } from "./format.js";

/** The tools a match can run, by the name of the account's provider. */
const TOOLS = ["claude", "codex"];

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
  provider: string;
  model: ChatModelOption;
}

export function NewSetup({
  catalog,
  onUnauthorized,
  onAdded,
}: AuthProps & { catalog: Catalog; onAdded: (recipe: ArenaRecipeDto) => void }) {
  const id = useId();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const groups = catalog.providers
    .filter(({ provider }) => TOOLS.includes(provider))
    .map(({ provider, label, models }) => ({
      provider,
      label,
      // A setup names its model, so that later runs use the same one.
      choices: models
        .filter((model) => model.id !== "default")
        .map((model): Choice => ({ value: `${provider}/${model.id}`, provider, model })),
    }))
    .filter(({ choices }) => choices.length > 0);
  const choices = groups.flatMap((group) => group.choices);
  const [picked, setPicked] = useState(choices[0]?.value ?? "");
  const [effort, setEffort] = useState<ChatEffort | "">("");
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const choice = choices.find(({ value }) => value === picked) ?? choices[0];
  const efforts = choice?.model.supported_efforts ?? [];
  const kept = effort !== "" && efforts.includes(effort) ? effort : "";
  const suggested =
    choice === undefined
      ? ""
      : `${choice.model.display_name}${kept === "" ? "" : `, ${formatEffortLabel(kept).toLowerCase()} effort`}`;
  const back = `/arena/new?${params.toString()}`;

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (choice === undefined || busy) return;
    const title = name.trim() === "" ? suggested : name.trim();
    setBusy(true);
    setError("");
    void createArenaRecipe(
      idOf(title),
      {
        name: title,
        tool: choice.provider,
        provider_account: choice.provider,
        model: choice.model.id,
        ...(kept === "" ? {} : { effort: kept }),
        ...(prompt.trim() === "" ? {} : { prompt: prompt.trim() }),
        skill_files: [],
        helper_agents: [],
      },
      { onUnauthorized },
    ).then(
      ({ recipe }) => {
        onAdded(recipe);
        const next = new URLSearchParams(params);
        next.append("setup", recipe.id);
        navigate(`/arena/new?${next.toString()}`);
      },
      (failure: unknown) => {
        if (failure instanceof UnauthorizedError) return;
        setBusy(false);
        setError(
          arenaRefusal(failure)?.error === "recipe_exists"
            ? "There is already a setup with this name. Give this one another name."
            : refusalText(failure, "Unable to save the setup."),
        );
      },
    );
  };

  return (
    <section aria-labelledby="arena-setup">
      <p>
        <Link to={back} className="arena-back">
          New match
        </Link>
      </p>
      <h1 id="arena-setup" className="page-title">
        Add a setup
      </h1>
      {choices.length === 0 ? (
        <div className="card">
          <p>
            Holt found no models to use. Arena needs a provider named “claude” or “codex” that can
            chat.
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
          {error === "" ? null : (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
          <div className="arena-actions">
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? "Saving…" : "Save setup"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
