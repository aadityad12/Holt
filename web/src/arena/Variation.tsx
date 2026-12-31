/** Under a chosen setup: a second one that differs only in what the owner wants to test. */
import type { ArenaRecipeDto } from "@holt/shared";
import { useState } from "react";
import { createArenaRecipe } from "../api.js";
import { ArenaLink, ErrorText, useAction, type AuthProps } from "./common.js";
import { differenceOf, freeName, variationName } from "./difference.js";
import { useProblem } from "./fields.js";
import type { Catalog } from "./format.js";
import {
  draftOf,
  draftProblem,
  inputOf,
  ModelFields,
  newSkill,
  PromptField,
  SkillList,
  type Draft,
} from "./SetupFields.js";

const PARTS = { skill: "Skill", prompt: "Extra instructions", model: "Model" } as const;
type Part = keyof typeof PARTS;

interface VariationProps extends AuthProps {
  source: ArenaRecipeDto;
  catalog: Catalog;
  /** The new setup, or one that was already the same. */
  onReady: (recipe: ArenaRecipeDto) => void;
}

/** Saves a changed copy of `source` as a setup of its own, unless there is one like it. */
function useVariation({ source, catalog, onReady, onUnauthorized }: VariationProps) {
  const { providers } = catalog;
  const recipes = catalog.recipes ?? [];
  const action = useAction();
  const make = (draft: Draft) => {
    const input = inputOf(draft, source.name, providers, source);
    const { id, name } = freeName(variationName(source, input, providers), recipes);
    return {
      id,
      input: { ...input, name },
      difference: differenceOf(source, input),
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
        "Unable to save the variation.",
      );
  };
  return { ...action, make, save };
}

/** The setup without one of its skills, or without its instructions, at one press. */
export function WithoutButtons(props: VariationProps) {
  const { save, busy, error } = useVariation(props);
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

export function VariationForm(props: VariationProps) {
  const { source, catalog } = props;
  const [part, setPart] = useState<Part>("skill");
  const [draft, setDraft] = useState(() => {
    const own = draftOf(source, catalog.providers);
    return own.skills.length === 0 ? { ...own, skills: [newSkill()] } : own;
  });
  const { make, save, busy, error, setError } = useVariation(props);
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
      <div className="arena-segments" role="group" aria-label="What to change">
        {(Object.keys(PARTS) as Part[]).map((entry) => (
          <button
            key={entry}
            type="button"
            aria-pressed={entry === part}
            onClick={() => setPart(entry)}
          >
            {PARTS[entry]}
          </button>
        ))}
      </div>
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
        <ArenaLink to={`/arena/setups/new?copy=${source.id}`}>Edit a copy</ArenaLink>
      </div>
    </form>
  );
}
