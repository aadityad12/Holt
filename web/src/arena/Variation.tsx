/** Setups made without leaving a new match: a model alone, or a copy that differs in one thing. */
import type { ArenaRecipeDto } from "@holt/shared";
import { useState } from "react";
import { createArenaRecipe } from "../api/arena.js";
import { ArenaLink, ErrorText, Segments, useAction, type AuthProps } from "./common.js";
import { differenceOf, freeName, variationName } from "./difference.js";
import { useProblem } from "./fields.js";
import { autoSetupName, modelLabel, type Catalog } from "./format.js";
import {
  draftOf,
  draftProblem,
  groupsOf,
  inputOf,
  ModelFields,
  newSkill,
  NoModels,
  PromptField,
  SkillList,
  type Draft,
} from "./SetupFields.js";

const PARTS = [
  { id: "skill", text: "Skill" },
  { id: "prompt", text: "Extra instructions" },
  { id: "model", text: "Model" },
] as const;

interface AddProps extends AuthProps {
  catalog: Catalog;
  /** The new setup, or one that was already the same. */
  onReady: (recipe: ArenaRecipeDto) => void;
}

interface VariationProps extends AddProps {
  source: ArenaRecipeDto;
}

/** Saves a draft, a changed copy of `source` if any, as a setup of its own, unless there is one like it. */
function useNewSetup({
  source,
  catalog,
  onReady,
  onUnauthorized,
}: AddProps & { source?: ArenaRecipeDto }) {
  const { providers } = catalog;
  const recipes = catalog.recipes ?? [];
  const action = useAction();
  const make = (draft: Draft) => {
    const input = inputOf(draft, source?.name ?? "", providers, source);
    const { id, name } = freeName(
      source === undefined
        ? autoSetupName(modelLabel(draft.model, providers), draft.effort)
        : variationName(source, input, providers),
      recipes,
    );
    return {
      id,
      input: { ...input, name },
      difference: source === undefined ? "" : differenceOf(source, input),
      same: recipes.find((recipe) => differenceOf(recipe, input) === null),
    };
  };
  const save = (draft: Draft) => {
    const { id, input, difference, same } = make(draft);
    if (difference === null)
      action.setError("Nothing is different yet. Change a skill, the instructions or the model.");
    else if (same !== undefined) onReady(same);
    else
      action.run(
        () =>
          createArenaRecipe(id, input, { onUnauthorized }).then(({ recipe }) => onReady(recipe)),
        "Unable to save the setup.",
      );
  };
  return { ...action, make, save };
}

/** The setup without one of its skills, or without its instructions, at one press. */
export function WithoutButtons(props: VariationProps) {
  const { save, busy, error } = useNewSetup(props);
  const draft = draftOf(props.source, props.catalog.providers);
  const options: [string, Partial<Draft>][] = [
    ...draft.skills.map((skill): [string, Partial<Draft>] => [
      skill.name,
      { skills: draft.skills.filter((other) => other !== skill) },
    ]),
    ...(draft.prompt === ""
      ? []
      : [["extra instructions", { prompt: "" }] satisfies [string, Partial<Draft>]]),
  ];
  return (
    <>
      {options.map(([what, change]) => (
        <button
          key={what}
          type="button"
          className="btn-secondary"
          disabled={busy}
          onClick={() => save({ ...draft, ...change })}
        >
          Without {what}
        </button>
      ))}
      <ErrorText>{error}</ErrorText>
    </>
  );
}

/** A setup of a model alone, in one row. */
export function AddModel(props: AddProps) {
  const { providers } = props.catalog;
  const [draft, setDraft] = useState(() => draftOf(undefined, providers));
  const { save, busy, error } = useNewSetup(props);
  if (groupsOf(providers).length === 0) return <NoModels />;
  return (
    <form
      className="arena-add"
      aria-label="Add a model"
      onSubmit={(event) => {
        event.preventDefault();
        save(draft);
      }}
    >
      <ModelFields
        draft={draft}
        onChange={(change) => setDraft({ ...draft, ...change })}
        providers={providers}
      />
      <button type="submit" className="btn-secondary" disabled={busy}>
        Add
      </button>
      <ErrorText>{error}</ErrorText>
    </form>
  );
}

export function VariationForm(props: VariationProps) {
  const { source, catalog } = props;
  const [part, setPart] = useState<(typeof PARTS)[number]["id"]>("skill");
  const [draft, setDraft] = useState(() => {
    const own = draftOf(source, catalog.providers);
    return own.skills.length === 0 ? { ...own, skills: [newSkill()] } : own;
  });
  const { make, save, busy, error, setError } = useNewSetup(props);
  const { form, problem, setProblem } = useProblem();
  const { difference, same, input } = make(draft);
  const fields = { draft, onChange: (change: Partial<Draft>) => setDraft({ ...draft, ...change }) };
  return (
    <form
      ref={form}
      className="arena-form arena-variation"
      aria-label={`A variation of ${source.name}`}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        const wrong = draftProblem(draft, catalog.providers);
        setProblem(wrong);
        setError("");
        if (wrong === undefined) save(draft);
        // Only a skill can be wrong here.
        else setPart("skill");
      }}
    >
      <Segments label="What to change" options={PARTS} value={part} onPick={setPart} />
      <fieldset>
        {part === "skill" ? (
          <SkillList {...fields} problem={problem} />
        ) : part === "prompt" ? (
          <PromptField {...fields} />
        ) : (
          <ModelFields {...fields} providers={catalog.providers} />
        )}
      </fieldset>
      {difference === null ? null : (
        <p className="arena-note">
          {difference}{" "}
          {same === undefined
            ? `Saved as “${input.name}”.`
            : `You already have it: “${same.name}”.`}
        </p>
      )}
      <ErrorText>{error}</ErrorText>
      <div className="arena-actions">
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy ? "Saving…" : "Add variation"}
        </button>
        <ArenaLink to={`/arena/setups/new?copy=${source.id}@${source.version}`}>
          Edit a copy
        </ArenaLink>
      </div>
    </form>
  );
}
