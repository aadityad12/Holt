import {
  changeDetailSchema,
  changesListSchema,
  type ChangeDetail,
  type ChangeFile,
  type ChangesScope,
} from "@holt/shared";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { ApiResponseError, apiRequest } from "../api.js";
import { diffLines, wholeLines } from "./lines.js";
import "./changes.css";

type ColourLine = (path: string, text: string) => ReactNode;

function message(error: unknown): string {
  return error instanceof ApiResponseError && error.detail
    ? error.detail
    : "Unable to read changes.";
}

function sessionChanges(id: string, scope: ChangesScope) {
  return `/api/sessions/${encodeURIComponent(id)}/changes?scope=${scope}`;
}

export function useChanges(
  id: string,
  eligible: boolean,
  status: string | undefined,
  onUnauthorized: () => void,
) {
  const { pathname, search, hash } = useLocation();
  const query = new URLSearchParams(search);
  const open = query.has("changes");
  if (open) query.delete("changes");
  else query.set("changes", "");
  const to = { pathname, search: query.toString(), hash };
  const [scope, setScope] = useState<ChangesScope>("everything");
  const [files, setFiles] = useState<ChangeFile[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const previous = useRef(status);
  const auth = useRef(onUnauthorized);
  auth.current = onUnauthorized;
  const enabled = eligible || open;

  useEffect(() => {
    const before = previous.current;
    previous.current = status;
    if (before !== undefined && before !== status) setRefresh((value) => value + 1);
  }, [status]);

  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void apiRequest(sessionChanges(id, scope), {
      schema: changesListSchema,
      signal: controller.signal,
      onUnauthorized: auth.current,
    }).then(
      (result) => {
        if (controller.signal.aborted) return;
        setFiles(result.files);
        setLoading(false);
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        setError(message(failure));
        if (
          failure instanceof ApiResponseError &&
          (failure.status === 404 || failure.status === 409)
        ) {
          setFiles(null);
        }
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [enabled, id, refresh, scope]);

  return {
    open,
    to,
    files,
    loading,
    error,
    scope,
    setScope: (value: ChangesScope) => {
      if (scope === value) return;
      setFiles(null);
      setScope(value);
    },
    reload: () => setRefresh((value) => value + 1),
  };
}

const STATUS = {
  A: "Added",
  D: "Deleted",
  M: "Modified",
  R: "Renamed",
  T: "Type changed",
  C: "Copied",
};

function readMarks(key: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).filter(
          ([id, version]) => /^[a-f0-9]{64}$/.test(id) && typeof version === "string",
        ),
      );
    }
  } catch {
    // Reading the diff still works when storage is disabled.
  }
  return {};
}

function ChangeCode({
  file,
  detail,
  whole,
}: {
  file: ChangeFile;
  detail: ChangeDetail;
  whole: boolean;
}) {
  const [colour, setColour] = useState<ColourLine>();
  const lines = useMemo(() => {
    const diff = diffLines(detail.patch);
    return whole && detail.text !== null
      ? wholeLines(detail.text, diff, file.status === "D")
      : diff;
  }, [detail, whole, file.status]);
  useEffect(() => {
    let active = true;
    void import("./code.js").then(
      ({ colourLine }) => {
        if (active) setColour(() => colourLine);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, []);

  if (detail.state === "too_large")
    return <p className="changes-message">This {whole ? "file" : "diff"} is too large to show.</p>;
  if (detail.state === "binary")
    return (
      <p className="changes-message">
        {file.submodule ? "Submodule reference changed." : "Binary file."}
      </p>
    );
  if (lines.length === 0)
    return <p className="changes-message">{whole ? "Empty file." : "No lines changed."}</p>;
  return (
    <div
      className="changes-code"
      role="region"
      aria-label={whole ? "File contents" : "Diff"}
      tabIndex={0}
    >
      {lines.map((line, index) => (
        <div className="changes-line" data-kind={line.kind} key={index}>
          <span
            className="changes-number"
            aria-label={line.old === null ? undefined : `Old line ${line.old}`}
          >
            {line.old}
          </span>
          <span
            className="changes-number"
            aria-label={line.new === null ? undefined : `New line ${line.new}`}
          >
            {line.new}
          </span>
          <span className="changes-sign" aria-hidden="true">
            {line.kind === "add" ? "+" : line.kind === "remove" ? "−" : ""}
          </span>
          <code>
            {line.kind === "hunk" || line.kind === "note" || colour === undefined
              ? line.text
              : colour(file.path, line.text)}
          </code>
        </div>
      ))}
    </div>
  );
}

function FileReader({
  id,
  file,
  scope,
  read,
  mark,
  onUnauthorized,
}: {
  id: string;
  file: ChangeFile;
  scope: ChangesScope;
  read: boolean;
  mark: (value: boolean) => void;
  onUnauthorized: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [whole, setWhole] = useState(false);
  const [response, setResponse] = useState<{ detail: ChangeDetail; whole: boolean } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const auth = useRef(onUnauthorized);
  auth.current = onUnauthorized;
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    if (!expanded) return undefined;
    const controller = new AbortController();
    setBusy(true);
    setError("");
    const url = `${sessionChanges(id, scope)}&file=${file.id}&view=${whole ? "whole" : "diff"}`;
    void apiRequest(url, {
      schema: changeDetailSchema,
      signal: controller.signal,
      onUnauthorized: auth.current,
    }).then(
      (detail) => {
        if (controller.signal.aborted) return;
        setResponse({ detail, whole });
        setBusy(false);
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        setError(message(failure));
        setBusy(false);
      },
    );
    return () => controller.abort();
  }, [expanded, file.id, file.version, id, retryCount, scope, whole]);

  const current = response?.detail.version === file.version;
  return (
    <li className="changes-file">
      <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary className="changes-file-row">
          <span className="changes-file-path">
            {file.old_path === null ? null : (
              <>
                <bdi>{file.old_path}</bdi> →{" "}
              </>
            )}
            <bdi>{file.path}</bdi>
          </span>
          {read && (!expanded || current) ? <span className="changes-read">Read</span> : null}
          <span className="changes-file-status">
            {STATUS[file.status]}
            {file.link ? " link" : file.submodule ? " submodule" : ""}
          </span>
          {file.binary ? (
            <span className="changes-file-status">Binary</span>
          ) : (
            <span className="changes-counts">
              <span className="changes-added">+{file.added}</span>{" "}
              <span className="changes-removed">−{file.removed}</span>
            </span>
          )}
        </summary>
        {expanded ? (
          <div className="changes-file-body">
            <div className="changes-file-actions">
              <button
                type="button"
                onClick={() => setWhole((value) => !value)}
                disabled={file.binary || file.submodule}
              >
                {whole ? "Diff" : "Whole file"}
              </button>
              <label>
                <input
                  type="checkbox"
                  checked={read && current}
                  disabled={!current}
                  onChange={(event) => mark(event.target.checked)}
                />{" "}
                Read
              </label>
            </div>
            {error === "" ? null : (
              <p className="changes-message" role="alert">
                {error}{" "}
                <button
                  type="button"
                  onClick={() => {
                    setRetryCount((count) => count + 1);
                  }}
                >
                  Retry
                </button>
              </p>
            )}
            {response === null ? (
              error === "" && (
                <p className="changes-message" role="status">
                  Loading file…
                </p>
              )
            ) : (
              <div aria-busy={busy}>
                <ChangeCode file={file} detail={response.detail} whole={response.whole} />
              </div>
            )}
          </div>
        ) : null}
      </details>
    </li>
  );
}

export function ChangesPanel({
  id,
  changes,
  onUnauthorized,
}: {
  id: string;
  changes: ReturnType<typeof useChanges>;
  onUnauthorized: () => void;
}) {
  const storageKey = `holt:changes:read:${id}`;
  const [marks, setMarks] = useState(() => readMarks(storageKey));
  const { files, error, loading, scope, setScope, reload } = changes;
  const back = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (files === null) return;
    setMarks((previous) => {
      const stale = files.filter(
        (file) => previous[file.id] !== undefined && previous[file.id] !== file.version,
      );
      if (stale.length === 0) return previous;
      const next = { ...previous };
      for (const file of stale) delete next[file.id];
      return next;
    });
  }, [files]);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(marks));
    } catch {
      // Storage is optional.
    }
  }, [marks, storageKey]);

  return (
    <section className="changes-panel" aria-labelledby="changes-heading">
      <header className="changes-header">
        <h2 id="changes-heading">Changes</h2>
        <Link to={changes.to} ref={back}>
          Back to chat
        </Link>
      </header>
      <div className="changes-toolbar">
        <select
          aria-label="Compare changes"
          value={scope}
          onChange={(event) =>
            setScope(event.target.value === "everything" ? "everything" : "uncommitted")
          }
        >
          <option value="everything">Everything</option>
          <option value="uncommitted">Not committed yet</option>
        </select>
        <button type="button" onClick={reload} disabled={loading}>
          Refresh
        </button>
      </div>
      <div className="changes-scroll" aria-busy={loading}>
        {error === "" ? null : (
          <p className="changes-message" role="alert">
            {error}
          </p>
        )}
        {files === null ? (
          error === "" && (
            <p className="changes-message" role="status">
              Loading changes…
            </p>
          )
        ) : (
          <>
            {files.length === 0 ? (
              <p className="changes-message">No changed files.</p>
            ) : (
              <ul className="changes-files" aria-label="Changed files">
                {files.map((file) => (
                  <FileReader
                    key={file.id}
                    id={id}
                    file={file}
                    scope={scope}
                    read={marks[file.id] === file.version}
                    mark={(value) =>
                      setMarks((previous) => {
                        const next = { ...previous };
                        if (value) next[file.id] = file.version;
                        else delete next[file.id];
                        return next;
                      })
                    }
                    onUnauthorized={onUnauthorized}
                  />
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}
