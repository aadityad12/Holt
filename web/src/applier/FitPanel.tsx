import { applierFitLabel, type ApplierApplication, type ApplierRequirement } from "@holt/shared";
import { useState, type FormEvent } from "react";
import type { RoleActions } from "./parts.js";

const MARKS = { met: "Met", partly: "Partly met", missing: "Missing" };

function Requirements({ title, items }: { title: string; items: readonly ApplierRequirement[] }) {
  if (items.length === 0) return null;
  return (
    <section>
      <h3>{title}</h3>
      <ul className="applier-requirements">
        {items.map((item, index) => (
          <li key={index} data-mark={item.counted}>
            <span className="applier-mark">{MARKS[item.counted]}</span>
            <div>
              <p>{item.text}</p>
              {item.counted !== item.mark ? (
                <p className="applier-meta">
                  The model said “{MARKS[item.mark].toLowerCase()}”, but Holt could not find its
                  proof in your profile, so it counts as missing.
                </p>
              ) : (
                item.counted !== "missing" &&
                item.proof && (
                  <blockquote>
                    <span className="visually-hidden">Your profile says: </span>“{item.proof}”
                  </blockquote>
                )
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Override({ role, actions }: { role: ApplierApplication; actions: RoleActions }) {
  const [draft, setDraft] = useState<string>();
  if (draft === undefined) {
    return (
      <div className="applier-actions">
        <button
          type="button"
          className="btn-quiet"
          onClick={() => setDraft(String(role.score_override ?? role.score ?? ""))}
        >
          Set your own score
        </button>
        {role.score_override !== null && (
          <button
            type="button"
            className="btn-quiet"
            disabled={actions.busy}
            onClick={() => void actions.update({ score_override: null })}
          >
            Remove your score
          </button>
        )}
      </div>
    );
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (await actions.update({ score_override: Number(draft) })) setDraft(undefined);
  }
  return (
    <form className="applier-inline-form" onSubmit={(event) => void save(event)}>
      <label className="applier-field">
        Your score, 0 to 100
        <input
          className="text-field"
          type="number"
          required
          autoFocus
          min={0}
          max={100}
          step={1}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <button className="btn-primary" disabled={actions.busy}>
        Save score
      </button>
      <button type="button" className="btn-quiet" onClick={() => setDraft(undefined)}>
        Cancel
      </button>
    </form>
  );
}

export function FitPanel({ role, actions }: { role: ApplierApplication; actions: RoleActions }) {
  const { fit, score, score_override: own } = role;
  const shown = own ?? score;
  const requirements = fit?.requirements ?? [];
  return (
    <div className="applier-stack">
      <div className="applier-fit-head">
        {shown === null ? (
          <p>
            {fit === null
              ? "Not scored yet. Prepare compares the posting with your profile."
              : "The posting names no requirements that Holt could score."}
          </p>
        ) : (
          <p className="applier-big-score">
            <strong>{shown}</strong>
            <span>
              {applierFitLabel(shown)}
              {own !== null && (
                <span className="applier-meta">
                  {" "}
                  Your score.{" "}
                  {score === null
                    ? "Holt has none."
                    : `Holt's own is ${score}, ${applierFitLabel(score)}.`}
                </span>
              )}
            </span>
          </p>
        )}
        <Override role={role} actions={actions} />
      </div>
      <Requirements title="Must have" items={requirements.filter(({ kind }) => kind === "must")} />
      <Requirements
        title="Nice to have"
        items={requirements.filter(({ kind }) => kind === "nice")}
      />
      {requirements.length > 0 && (
        <details className="applier-details">
          <summary>How the score is worked out</summary>
          <p>
            The model marks each requirement and quotes your profile as proof. Holt checks the
            quotes and does the sum itself: a must-have counts three times as much as a
            nice-to-have, and a partly met one counts half. 75 or more is Strong, 50 to 74 is
            Possible, and less is a Long shot.
          </p>
        </details>
      )}
    </div>
  );
}
