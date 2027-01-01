/** `/arena/setups/new` and `/arena/setups/:id`: make a setup, or save a new version of one. */
import type { ArenaRecipeDto } from "@holt/shared";
import { useCallback, useState, type FormEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  createArenaRecipe,
  fetchArenaRecipe,
  updateArenaRecipe,
  type ArenaRecipeInput,
} from "../api/arena.js";
import { relativeTime } from "../relative-time.js";
import type { PageProps } from "./ArenaPage.js";
import {
  BackLink,
  ErrorText,
  Fold,
  Loading,
  Unloaded,
  UseInChat,
  useAction,
  useLoad,
  useOrigin,
  useRecipeVersions,
} from "./common.js";
import { changesBetween, differenceOf, freeName, idOf, variationName } from "./difference.js";
import { TextField, useProblem } from "./fields.js";
import { autoSetupName, modelLabel, parseSetup, withSetup, type Catalog } from "./format.js";
import {
  draftOf,
  draftProblem,
  groupsOf,
  HelperList,
  inputOf,
  ModelFields,
  NoModels,
  PromptField,
  SkillList,
  type Draft,
} from "./SetupFields.js";

function SetupForm({
  catalog,
  source,
  isCopy = false,
  submitLabel,
  onSubmit,
}: {
  catalog: Catalog;
  /** The setup to change, or to copy. */
  source: ArenaRecipeDto | undefined;
  isCopy?: boolean;
  submitLabel: string;
  onSubmit: (input: ArenaRecipeInput) => Promise<void>;
}) {
  const { providers } = catalog;
  const [draft, setDraft] = useState(() => draftOf(source, providers));
  const [name, setName] = useState(isCopy ? "" : (source?.name ?? ""));
  const { busy, error, run } = useAction();
  const { form, problem, setProblem } = useProblem();
  const fields = { draft, onChange: (change: Partial<Draft>) => setDraft({ ...draft, ...change }) };

  const input = inputOf(draft, name.trim(), providers, source);
  const suggested =
    isCopy && source !== undefined
      ? freeName(variationName(source, input, providers), catalog.recipes ?? []).name
      : autoSetupName(modelLabel(draft.model, providers), draft.effort);
  const isUnchanged =
    source !== undefined &&
    differenceOf(source, input) === null &&
    (isCopy || input.name === source.name);

  const save = (event: FormEvent) => {
    event.preventDefault();
    const wrong = draftProblem(draft, providers);
    setProblem(wrong);
    if (wrong !== undefined) return;
    run(
      () => onSubmit({ ...input, name: input.name === "" ? suggested : input.name }),
      "Unable to save the setup.",
    );
  };

  if (source === undefined && groupsOf(providers).length === 0) return <NoModels />;
  return (
    <form ref={form} className="arena-form" onSubmit={save} noValidate>
      <fieldset>
        <ModelFields {...fields} providers={providers} />
        <PromptField {...fields} />
        <TextField
          label="Name (optional)"
          maxLength={120}
          placeholder={suggested}
          value={name}
          onChange={setName}
        />
      </fieldset>
      <fieldset>
        <legend>Skills</legend>
        <SkillList {...fields} problem={problem} />
      </fieldset>
      <HelperList {...fields} providers={providers} problem={problem} />
      <ErrorText>{error}</ErrorText>
      <div className="arena-actions">
        <button type="submit" className="btn-primary" disabled={busy || isUnchanged}>
          {busy ? "Saving…" : submitLabel}
        </button>
        {source === undefined || isCopy ? null : (
          <span className="arena-note">Earlier results keep their original setup.</span>
        )}
      </div>
    </form>
  );
}

/** After a save: back to where the person came from. A new match gets the setup chosen. */
function useSaved({ catalog, updateCatalog }: PageProps) {
  const navigate = useNavigate();
  const { to, state } = useOrigin({ to: "/arena/setups", label: "Setups" });
  // With the first setup, a comparison can begin.
  const target =
    catalog.recipes?.length === 0 && !/^\/arena\/new(?:\?|$)/.test(to) ? "/arena/new" : to;
  return (saved: ArenaRecipeDto) => {
    updateCatalog({ recipes: withSetup(catalog.recipes, saved) });
    const [path, search] = target.split("?");
    const params = new URLSearchParams(search);
    if (path === "/arena/new") {
      const others = params.getAll("setup").filter((key) => key.split("@")[0] !== saved.id);
      params.delete("setup");
      params.delete("vary");
      for (const key of [...others, `${saved.id}@${saved.version}`]) params.append("setup", key);
    }
    navigate({ pathname: path!, search: params.toString() }, { state });
  };
}

const BACK = { to: "/arena/setups", label: "Setups" };

export function NewSetup(props: PageProps) {
  const { catalog, onUnauthorized } = props;
  const onSaved = useSaved(props);
  const copied = useSearchParams()[0].get("copy");
  const parsed = copied === null ? undefined : parseSetup(copied);
  const latest =
    parsed === undefined
      ? undefined
      : catalog.recipes?.find((recipe) => recipe.id === parsed.recipe_id);
  const versionRef =
    parsed !== undefined && parsed.recipe_version !== undefined
      ? [{ recipe_id: parsed.recipe_id, recipe_version: parsed.recipe_version }]
      : [];
  const { versions, loading } = useRecipeVersions(versionRef, catalog.recipes, onUnauthorized);
  const source =
    parsed === undefined
      ? undefined
      : parsed.recipe_version === undefined
        ? latest
        : versions.get(`${parsed.recipe_id}@${parsed.recipe_version}`);
  return (
    <section aria-labelledby="arena-setup">
      <BackLink {...BACK} />
      <h1 id="arena-setup" className="page-title">
        New setup
      </h1>
      {loading ? (
        <Loading>Loading setup…</Loading>
      ) : (
        <>
          {source === undefined ? null : <p className="arena-lead">A copy of {source.name}.</p>}
          <SetupForm
            key={source === undefined ? "new" : `${source.id}@${source.version}`}
            catalog={catalog}
            source={source}
            isCopy={source !== undefined}
            submitLabel="Save setup"
            onSubmit={(input) =>
              createArenaRecipe(idOf(input.name), input, { onUnauthorized }).then(({ recipe }) =>
                onSaved(recipe),
              )
            }
          />
        </>
      )}
    </section>
  );
}

export function EditSetup(props: PageProps) {
  const { catalog, onUnauthorized } = props;
  const { id = "" } = useParams<{ id: string }>();
  const onSaved = useSaved(props);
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
      <div className="arena-head">
        <h1 id="arena-setup" className="page-title">
          {recipe.name}
        </h1>
        <div className="arena-actions">
          <UseInChat
            setups={[{ key: `${recipe.id}@${recipe.version}`, name: recipe.name, recipe }]}
            providers={catalog.providers}
            label="Use in a chat"
          />
        </div>
      </div>
      <SetupForm
        catalog={catalog}
        source={recipe}
        submitLabel={`Save version ${recipe.version + 1}`}
        onSubmit={(input) =>
          updateArenaRecipe(recipe.id, input, { onUnauthorized }).then((answer) =>
            onSaved(answer.recipe),
          )
        }
      />
      <Fold label={`Versions (${history.length})`}>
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
                    ? "First version."
                    : changes.length === 0
                      ? "Nothing changed."
                      : `${changes.join(". ")}.`}
                </span>
              </li>
            );
          })}
        </ol>
      </Fold>
    </section>
  );
}
