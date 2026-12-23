import {
  APPLIER_DOCUMENT_BYTES,
  type ApplierApplication,
  type ApplierDraft,
  type ApplierIndex,
  type ApplierVersion,
} from "@holt/shared";
import { createTwoFilesPatch } from "diff";
import { useState, type FormEvent } from "react";
import { DiffView } from "../components/DiffView.js";
import { formatModelLabel } from "../components/ModelPicker.js";
import { roleApi } from "./data.js";
import { DocumentView } from "./DocumentView.js";
import type { RoleActions } from "./parts.js";

type Part = "resume" | "cover_letter";
const PARTS: Record<Part, string> = { resume: "Resume", cover_letter: "Cover letter" };

function versionLabel(
  version: ApplierVersion,
  sent: number | null | undefined,
  models: ApplierIndex["models"],
): string {
  const by =
    version.source === "owner"
      ? "your edit"
      : version.model === null
        ? "Holt's draft"
        : `by ${formatModelLabel(version.model, models) ?? version.model}`;
  return `Version ${version.version}, ${by}${version.version === sent ? " (sent)" : ""}`;
}

function Claims({ version, part }: { version: ApplierVersion; part: Part }) {
  const flags = version.flags.filter((flag) => flag.part === part);
  if (flags.length === 0) return null;
  return (
    <section className="applier-verdict" data-verdict="unclear" aria-labelledby="claims">
      <h3 id="claims">Check these before you send it</h3>
      <p>About me does not mention them, so they may not be true of you.</p>
      <ul>
        {flags.map((flag, index) => (
          <li key={index}>
            <strong>{flag.name}</strong>
            {flag.in_posting && " (from the posting)"}
            <span className="applier-claim-line">{flag.line}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Choices({ version }: { version: ApplierVersion }) {
  if (version.choices.length === 0) return null;
  return (
    <details className="applier-details">
      <summary>Why these choices</summary>
      <ul>
        {version.choices.map(({ document, item, reason }, index) => (
          <li key={index}>
            <strong>{item}</strong> <span className="applier-meta">from {document}</span>
            {version.missing_documents.includes(document) && (
              <p className="applier-error">{document} is not in My profile.</p>
            )}
            <p>{reason}</p>
          </li>
        ))}
      </ul>
    </details>
  );
}

function Compare({ versions, part }: { versions: readonly ApplierVersion[]; part: Part }) {
  const [from, setFrom] = useState(versions[1]?.version);
  const [to, setTo] = useState(versions[0]?.version);
  const before = versions.find(({ version }) => version === from)?.[part] ?? "";
  const after = versions.find(({ version }) => version === to)?.[part] ?? "";
  const patch =
    before === after
      ? ""
      : createTwoFilesPatch(`Version ${from}`, `Version ${to}`, before, after, "", "", {
          timeout: 150,
        });
  const options = versions.map(({ version }) => (
    <option key={version} value={version}>
      Version {version}
    </option>
  ));
  return (
    <details className="applier-details">
      <summary>Compare versions</summary>
      <div className="applier-field-row">
        <label className="applier-field">
          From
          <select
            className="text-field"
            value={from}
            onChange={(event) => setFrom(Number(event.target.value))}
          >
            {options}
          </select>
        </label>
        <label className="applier-field">
          To
          <select
            className="text-field"
            value={to}
            onChange={(event) => setTo(Number(event.target.value))}
          >
            {options}
          </select>
        </label>
      </div>
      {patch === "" ? (
        <p>The {PARTS[part].toLowerCase()} is the same in both.</p>
      ) : patch === undefined ? (
        <p>These versions are too different to compare here.</p>
      ) : (
        <DiffView diff={patch} />
      )}
    </details>
  );
}

function Editor({
  version,
  part,
  actions,
  onClose,
}: {
  version: ApplierVersion;
  part: Part;
  actions: RoleActions;
  onClose: (saved: boolean) => void;
}) {
  const [draft, setDraft] = useState<Pick<ApplierDraft, Part>>({
    resume: version.resume,
    cover_letter: version.cover_letter,
  });
  const [error, setError] = useState("");
  async function save(event: FormEvent) {
    event.preventDefault();
    for (const key of ["resume", "cover_letter"] as const) {
      const problem =
        draft[key].trim() === ""
          ? "is empty"
          : draft[key].length > APPLIER_DOCUMENT_BYTES
            ? "is longer than 64 KB"
            : undefined;
      if (problem !== undefined) {
        setError(`The ${PARTS[key].toLowerCase()} ${problem}, so nothing was saved.`);
        return;
      }
    }
    setError("");
    const { choices, format } = version;
    if (await actions.send("POST", "/versions", { ...draft, choices, format })) onClose(true);
  }
  return (
    <form className="applier-stack" onSubmit={(event) => void save(event)}>
      <label className="applier-field">
        {PARTS[part]} ({version.format === "latex" ? "LaTeX" : "Markdown"})
        <textarea
          className="text-field applier-editor"
          rows={22}
          spellCheck
          value={draft[part]}
          onChange={(event) => setDraft({ ...draft, [part]: event.target.value })}
        />
      </label>
      {(error || actions.error) && (
        <p className="applier-error" role="alert">
          {error || actions.error}
        </p>
      )}
      <div className="applier-actions">
        <button className="btn-primary" disabled={actions.busy}>
          Save as a new version
        </button>
        <button type="button" className="btn-quiet" onClick={() => onClose(false)}>
          Close without saving
        </button>
      </div>
    </form>
  );
}

export function DocumentsPanel({
  role,
  models,
  actions,
}: {
  role: ApplierApplication;
  models: ApplierIndex["models"];
  actions: RoleActions;
}) {
  const [part, setPart] = useState<Part>("resume");
  const [selected, setSelected] = useState<number>();
  /** The version being changed, kept whole: a new draft may arrive meanwhile. */
  const [editing, setEditing] = useState<ApplierVersion>();
  const shown =
    editing ?? role.versions.find(({ version }) => version === selected) ?? role.versions[0];
  if (shown === undefined) {
    return (
      <div className="applier-empty">
        <h3>No documents yet</h3>
        <p>Prepare writes a resume and a cover letter for this role from About me.</p>
      </div>
    );
  }
  const file = `${roleApi(role.id)}/versions/${shown.version}/${part}`;
  const downloads =
    shown.format === "latex"
      ? ([["tex", "LaTeX"]] as const)
      : ([
          ["pdf", "PDF"],
          ["md", "Markdown"],
        ] as const);
  return (
    <div className="applier-stack">
      <div className="applier-document-bar">
        <div className="applier-switch" role="group" aria-label="Document">
          {(["resume", "cover_letter"] as const).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={part === key}
              onClick={() => setPart(key)}
            >
              {PARTS[key]}
            </button>
          ))}
        </div>
        <label className="applier-version">
          <span className="visually-hidden">Version</span>
          <select
            className="text-field"
            value={shown.version}
            disabled={editing !== undefined}
            onChange={(event) => setSelected(Number(event.target.value))}
          >
            {role.versions.map((version) => (
              <option key={version.version} value={version.version}>
                {versionLabel(version, role.sent?.version, models)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {editing ? (
        <Editor
          key={editing.version}
          version={editing}
          part={part}
          actions={actions}
          onClose={(saved) => {
            setEditing(undefined);
            if (saved) setSelected(undefined);
          }}
        />
      ) : (
        <>
          <div className="applier-actions">
            <button type="button" className="btn-secondary" onClick={() => setEditing(shown)}>
              Edit
            </button>
            {downloads.map(([format, label]) => (
              <a
                key={format}
                className="btn-quiet"
                href={`${file}/${format}`}
                aria-label={`Download the ${PARTS[part].toLowerCase()} as ${label}`}
              >
                Download {label}
              </a>
            ))}
          </div>
          <Claims version={shown} part={part} />
          <DocumentView format={shown.format} text={shown[part]} />
          <Choices version={shown} />
          {role.versions.length > 1 && (
            // A new version puts the comparison back on the two latest.
            <Compare key={role.versions[0]?.version} versions={role.versions} part={part} />
          )}
        </>
      )}
    </div>
  );
}
