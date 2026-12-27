import {
  applierApplicationSchema,
  applierCompileResponseSchema,
  type ApplierApplication,
  type ApplierSuggestion,
} from "@holt/shared";
import { diffWordsWithSpace } from "diff";
import { useMemo, useState } from "react";
import { apiRequest } from "../api.js";
import { errorText, PARTS, roleApi, type AuthProps } from "./data.js";

/** An edit of the highlighted lines that Holt suggests. Nothing changes until it is accepted. */
export function Suggestion({
  roleId,
  messageId,
  suggestion,
  onAccepted,
  onChange,
  onUnauthorized,
}: AuthProps & {
  roleId: string;
  messageId: number;
  suggestion: ApplierSuggestion;
  onAccepted: () => void;
  onChange: (next: ApplierApplication) => void;
}) {
  const [busy, setBusy] = useState<"accept" | "reject">();
  const [error, setError] = useState("");
  const { state, before, after, part, saved_version } = suggestion;
  const name = PARTS[part].toLowerCase();
  const words = useMemo(() => diffWordsWithSpace(before, after), [before, after]);

  async function answer(to: "accept" | "reject") {
    setBusy(to);
    setError("");
    const path = `${roleApi(roleId)}/suggestions/${messageId}/${to}`;
    const options = { method: "POST", json: {}, onUnauthorized };
    try {
      if (to === "reject") {
        onChange(await apiRequest(path, { ...options, schema: applierApplicationSchema }));
      } else {
        const result = await apiRequest(path, { ...options, schema: applierCompileResponseSchema });
        if (result.ok) {
          onAccepted();
          onChange(result.application);
        } else {
          setError(`Nothing was saved, because it does not compile: ${result.error.message}`);
        }
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <section className="applier-suggestion" aria-label={`Suggested edit of the ${name}`}>
      <h3>Suggested edit of the {name}</h3>
      <dl>
        <div>
          <dt>Before</dt>
          <dd>
            {words.map((word, index) =>
              word.added ? null : word.removed ? <del key={index}>{word.value}</del> : word.value,
            )}
          </dd>
        </div>
        <div>
          <dt>After</dt>
          <dd>
            {after === ""
              ? "These lines are taken out."
              : words.map((word, index) =>
                  word.removed ? null : word.added ? (
                    <ins key={index}>{word.value}</ins>
                  ) : (
                    word.value
                  ),
                )}
          </dd>
        </div>
      </dl>
      {state === "open" && (
        <>
          <div className="applier-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={busy !== undefined}
              onClick={() => void answer("accept")}
            >
              {busy === "accept" ? "Making the PDF…" : "Accept"}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy !== undefined}
              onClick={() => void answer("reject")}
            >
              Reject
            </button>
          </div>
          <p className="field-hint">
            Accept saves a new version with only these lines changed. The old one stays.
          </p>
        </>
      )}
      {error && (
        <p className="applier-error" role="alert">
          {error}
        </p>
      )}
      {state === "accepted" && <p>Accepted. It is version {saved_version}.</p>}
      {state === "rejected" && <p>Rejected. Nothing was changed.</p>}
      {state === "refused" && (
        <p>
          Holt refused this edit: it would change the layout, or more than the lines you
          highlighted. Nothing was changed.
        </p>
      )}
    </section>
  );
}
