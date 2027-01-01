import {
  APPLIER_SELECTION_CHARS,
  applierCompileResponseSchema,
  applierApplicationSchema,
  applierLinesSchema,
  type ApplierApplication,
  type ApplierIndex,
  type ApplierLinesRequest,
  type ApplierPart,
  type ApplierSelection,
  type ApplierVersion,
} from "@holt/shared";
import { createTwoFilesPatch } from "diff";
import { useEffect, useRef, useState } from "react";
import { ApiResponseError, apiRequest } from "../api.js";
import { DiffView } from "../components/DiffView.js";
import { formatModelLabel } from "../components/ModelPicker.js";
import { SafeMarkdown } from "../components/SafeMarkdown.js";
import { errorText, fetchFile, PARTS, roleApi, type AuthProps } from "./data.js";
import type { LatexOutcome } from "./latex/LatexDocument.js";
import { loadPdf, StoredLatex, type StoredPdf } from "./latex/StoredLatex.js";
import { mayDropChanges, useUnsavedGuard } from "./unsaved.js";

const PART_KEYS = ["resume", "cover_letter"] as const;
const FILE_NAMES: Record<ApplierPart, string> = { resume: "resume", cover_letter: "cover-letter" };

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

function Claims({ version, part }: { version: ApplierVersion; part: ApplierPart }) {
  const flags = version.flags.filter((flag) => flag.part === part);
  if (flags.length === 0) return null;
  return (
    <section className="applier-verdict" data-verdict="unclear" aria-labelledby="claims">
      <h3 id="claims">Check these before you send it</h3>
      <p>Experience does not mention them, so they may not be true of you.</p>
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

const partApi = (id: string, version: number, part: ApplierPart) =>
  `${roleApi(id)}/versions/${version}/${part}`;

/** The words of two documents. Those of a LaTeX version come from Holt, without its commands. */
function useWords(
  id: string,
  versions: readonly (ApplierVersion | undefined)[],
  part: ApplierPart,
  onUnauthorized: () => void,
) {
  const [words, setWords] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const wanted = versions
    .flatMap((version) => (version?.format === "latex" ? [partApi(id, version.version, part)] : []))
    .filter((path) => words[path] === undefined)
    .join("\n");
  useEffect(() => {
    if (wanted === "") return undefined;
    const controller = new AbortController();
    setError("");
    Promise.all(
      wanted.split("\n").map(async (path) => {
        const response = await fetchFile(`${path}/txt`, onUnauthorized, controller.signal);
        return [path, await response.text()] as const;
      }),
    ).then(
      (found) => setWords((known) => ({ ...known, ...Object.fromEntries(found) })),
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(errorText(failure));
      },
    );
    return () => controller.abort();
  }, [wanted, onUnauthorized]);
  return {
    error,
    texts: versions.map((version) =>
      version?.format === "latex"
        ? words[partApi(id, version.version, part)]
        : (version?.[part] ?? ""),
    ),
  };
}

function Comparison({
  id,
  before,
  after,
  part,
  onUnauthorized,
}: AuthProps & {
  id: string;
  before: ApplierVersion | undefined;
  after: ApplierVersion | undefined;
  part: ApplierPart;
}) {
  const { texts, error } = useWords(id, [before, after], part, onUnauthorized);
  const [from, to] = texts;
  if (before?.[part] === after?.[part]) {
    return <p>The {PARTS[part].toLowerCase()} is the same in both.</p>;
  }
  if (error !== "") {
    return (
      <p className="applier-error" role="alert">
        {error}
      </p>
    );
  }
  if (from === undefined || to === undefined) return <p role="status">Loading…</p>;
  if (from === to) return <p>The words are the same in both. Only the layout differs.</p>;
  const names = [`Version ${before?.version}`, `Version ${after?.version}`] as const;
  const patch = createTwoFilesPatch(...names, from, to, "", "", { timeout: 150 });
  if (patch === undefined) return <p>These versions are too different to compare here.</p>;
  return <DiffView diff={patch} />;
}

function Compare({
  id,
  versions,
  part,
  onUnauthorized,
}: AuthProps & { id: string; versions: readonly ApplierVersion[]; part: ApplierPart }) {
  const [isOpen, setIsOpen] = useState(false);
  const [from, setFrom] = useState(versions[1]?.version);
  const [to, setTo] = useState(versions[0]?.version);
  const pick = (label: string, value: number | undefined, onPick: (version: number) => void) => (
    <label className="applier-field">
      {label}
      <select
        className="text-field"
        value={value}
        onChange={(event) => onPick(Number(event.target.value))}
      >
        {versions.map(({ version }) => (
          <option key={version} value={version}>
            Version {version}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <details className="applier-details" onToggle={(event) => setIsOpen(event.currentTarget.open)}>
      <summary>Compare versions</summary>
      <div className="applier-field-row">
        {pick("From", from, setFrom)}
        {pick("To", to, setTo)}
      </div>
      {isOpen && (
        <Comparison
          id={id}
          before={versions.find(({ version }) => version === from)}
          after={versions.find(({ version }) => version === to)}
          part={part}
          onUnauthorized={onUnauthorized}
        />
      )}
    </details>
  );
}

/** The version on the page, and what the owner has typed into it. */
interface Opened {
  version: number;
  /** Stays the same when the owner's own edit becomes a new version, so the editor stays too. */
  key: string;
  /** The owner chose it. Otherwise a newer version takes its place, unless text is unsaved. */
  isPicked: boolean;
  drafts: Partial<Record<ApplierPart, string>>;
}

export function DocumentsPanel({
  role,
  models,
  onChange,
  onDiscuss,
  onUnauthorized,
}: AuthProps & {
  role: ApplierApplication;
  models: ApplierIndex["models"];
  onChange: (next: ApplierApplication) => void;
  onDiscuss: (selection: ApplierSelection) => void;
}) {
  const [part, setPart] = useState<ApplierPart>("resume");
  /** Both documents stay on the page once they were shown, with their unsaved text. */
  const [wasShown, setWasShown] = useState<readonly ApplierPart[]>(["resume"]);
  const [kept, setKept] = useState<Opened>();
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const saving = useRef(false);
  const [isSaving, setIsSaving] = useState(false);

  const latest = role.versions[0];
  const keptVersion = role.versions.find(({ version }) => version === kept?.version);
  const isUnsaved = PART_KEYS.some((key) => {
    const draft = kept?.drafts[key];
    return keptVersion !== undefined && draft !== undefined && draft !== keptVersion[key];
  });
  useUnsavedGuard(isUnsaved);
  if (latest === undefined) {
    return (
      <div className="applier-empty">
        <h3>No documents yet</h3>
        <p>
          Prepare writes a resume and a cover letter for this role from Experience in My profile.
        </p>
      </div>
    );
  }
  const stays = keptVersion === latest || kept?.isPicked === true || isUnsaved || isSaving;
  const open: Opened =
    kept !== undefined && keptVersion !== undefined && stays
      ? kept
      : { version: latest.version, key: String(latest.version), isPicked: false, drafts: {} };
  const shown = keptVersion !== undefined && open === kept ? keptVersion : latest;

  const slug = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
  const namePrefix = [slug(role.company), slug(role.role)].filter(Boolean).join("-");
  const pdfOf = (version: number, key: ApplierPart, pages: number): StoredPdf => ({
    path: `${partApi(role.id, version, key)}/pdf`,
    pages,
    fileName: `${namePrefix === "" ? "" : `${namePrefix}-`}${FILE_NAMES[key]}-v${version}.pdf`,
  });
  const edited = (key: ApplierPart, source: string): void => {
    setNote("");
    setError("");
    setKept((now) => {
      const base = now?.key === open.key ? now : open;
      return { ...base, drafts: { ...base.drafts, [key]: source } };
    });
  };
  /** The owner's edit is saved: the page goes on with the version it became. */
  const saved = (next: ApplierApplication, version: number): void => {
    onChange(next);
    setKept((now) => ({
      ...(now?.key === open.key ? now : open),
      version,
      isPicked: version !== next.latest_version,
    }));
    if (version !== shown.version) setNote(`Saved as version ${version}.`);
  };
  const beginSave = (): boolean => {
    if (saving.current) return false;
    saving.current = true;
    setIsSaving(true);
    setKept((now) => (now?.key === open.key ? now : open));
    return true;
  };
  const endSave = (): void => {
    saving.current = false;
    setIsSaving(false);
  };
  const compile = async (
    key: ApplierPart,
    source: string,
    signal: AbortSignal,
  ): Promise<LatexOutcome> => {
    const failed = (message: string): LatexOutcome => ({
      ok: false,
      error: { code: "unavailable", message, line: null },
    });
    if (!beginSave()) return failed("Holt is already saving a document for this role.");
    try {
      setNote("");
      const answer = await apiRequest(`${roleApi(role.id)}/compile`, {
        method: "POST",
        json: { version: shown.version, part: key, source },
        schema: applierCompileResponseSchema,
        signal,
        onUnauthorized,
      });
      if (!answer.ok) return answer;
      const { application, version } = answer;
      if (signal.aborted) return failed("");
      saved(application, version);
      const pages = application.versions.find((entry) => entry.version === version)?.pdfs[key]
        .pages;
      try {
        const pdf = await loadPdf(pdfOf(version, key, pages ?? 1), onUnauthorized, signal);
        return { ok: true, ...pdf };
      } catch {
        // Version and PDF were already saved on the server; show a non-destructive notice
        // instead of nudging the user to save a duplicate PDF-less version.
        setError("Saved, but the PDF preview could not be loaded. Reload the page to see it.");
        return failed("Saved, but the PDF preview could not be loaded.");
      }
    } catch (failure) {
      if (failure instanceof ApiResponseError) return failed(errorText(failure));
      throw failure;
    } finally {
      endSave();
    }
  };
  const saveOnly = async (key: ApplierPart, source: string): Promise<boolean> => {
    if (!beginSave()) {
      setError("Holt is already saving a document for this role.");
      return false;
    }
    try {
      const next = await apiRequest(`${roleApi(role.id)}/versions`, {
        method: "POST",
        json: { version: shown.version, part: key, source },
        schema: applierApplicationSchema,
        onUnauthorized,
      });
      saved(next, next.versions[0]?.version ?? shown.version);
      return true;
    } catch (failure) {
      setError(errorText(failure));
      return false;
    } finally {
      endSave();
    }
  };

  /** Finds the lines of a highlighted passage and takes them to the chat. */
  const discuss = async (key: ApplierPart, passage: ApplierLinesRequest): Promise<void> => {
    setNote("");
    setError("");
    if (passage.text.length > APPLIER_SELECTION_CHARS) {
      setError("This is too much to discuss at once. Highlight a shorter passage.");
      return;
    }
    const { version } = shown;
    try {
      const lines = await apiRequest(`${partApi(role.id, version, key)}/lines`, {
        method: "POST",
        json: passage,
        schema: applierLinesSchema,
        onUnauthorized,
      });
      onDiscuss({ kind: "document", version, part: key, ...lines, text: passage.text });
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const name = PARTS[part].toLowerCase();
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
          {PART_KEYS.map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={part === key}
              onClick={() => {
                setPart(key);
                if (!wasShown.includes(key)) setWasShown([...wasShown, key]);
              }}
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
            disabled={isSaving}
            onChange={(event) => {
              if (isUnsaved && !mayDropChanges()) return;
              const version = Number(event.target.value);
              setNote("");
              setError("");
              setKept({ version, key: `picked-${version}`, isPicked: true, drafts: {} });
            }}
          >
            {role.versions.map((version) => (
              <option key={version.version} value={version.version}>
                {versionLabel(version, role.sent?.version, models)}
              </option>
            ))}
          </select>
        </label>
        <span role="status" className="applier-meta">
          {note}
        </span>
      </div>
      {isUnsaved && shown !== latest && (
        <p className="applier-meta">
          Version {latest.version} is ready. You still see version {shown.version}, because your
          changes to it are not saved.
        </p>
      )}
      {error && (
        <p className="applier-error" role="alert">
          {error}
        </p>
      )}
      <Claims version={shown} part={part} />
      {shown.format === "latex" ? (
        PART_KEYS.filter((key) => key === part || wasShown.includes(key)).map((key) => {
          const { pages, error: firstError } = shown.pdfs[key];
          const previous =
            pages === null
              ? role.versions.find(
                  (entry) => entry.version < shown.version && entry.pdfs[key].pages !== null,
                )
              : undefined;
          const stored =
            pages !== null
              ? pdfOf(shown.version, key, pages)
              : previous === undefined
                ? null
                : pdfOf(previous.version, key, previous.pdfs[key].pages!);
          return (
            <div key={`${open.key} ${key}`} hidden={key !== part}>
              <StoredLatex
                title={PARTS[key]}
                source={shown[key]}
                stored={stored}
                isCurrent={previous === undefined}
                previousPdfHint={
                  previous === undefined ? null : `The PDF is from version ${previous.version}.`
                }
                firstError={firstError}
                maxPages={key === "resume" ? 1 : null}
                changedHint="Your changes are not saved yet. Compile saves them as a new version with its PDF."
                compile={(source, signal) => compile(key, source, signal)}
                onSave={(source) => saveOnly(key, source)}
                onEdit={(source) => edited(key, source)}
                onDiscuss={(passage) => void discuss(key, passage)}
                onUnauthorized={onUnauthorized}
              />
            </div>
          );
        })
      ) : (
        <>
          <p className="applier-meta">
            This version is from before Holt wrote LaTeX, so it cannot be edited here. Prepare again
            to get one that can.
          </p>
          <div className="applier-paper">
            <SafeMarkdown>{shown[part]}</SafeMarkdown>
          </div>
        </>
      )}
      <div className="applier-actions">
        {downloads.map(([format, label]) => (
          <a
            key={format}
            className="btn-quiet"
            href={`${partApi(role.id, shown.version, part)}/${format}`}
            aria-label={`Download the ${name} as ${label}`}
          >
            Download {label}
          </a>
        ))}
      </div>
      <Choices version={shown} />
      {role.versions.length > 1 && (
        // A new version puts the comparison back on the two latest.
        <Compare
          key={latest.version}
          id={role.id}
          versions={role.versions}
          part={part}
          onUnauthorized={onUnauthorized}
        />
      )}
    </div>
  );
}
