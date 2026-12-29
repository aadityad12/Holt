import {
  changeDetailSchema,
  changesListSchema,
  type ChangeDetail,
  type ChangeFile,
  type ChangesScope,
} from "@holt/shared";
import {
  Fragment,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { Link, useLocation } from "react-router-dom";
import { ApiResponseError, apiRequest } from "../api.js";
import { BackIcon } from "../components/icons.js";
import { usePhone, useReturn } from "../phone.js";
import { renderPiece, useColours } from "./code.js";
import { diffLines, wholeLines, type ChangeLine } from "./lines.js";
import { createQueue } from "./queue.js";
import "./changes.css";

/** A patch takes about two seconds to make on a large repository. */
const requests = createQueue(2);
/** With this many files or fewer, they open straight away. */
const FEW_FILES = 3;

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
  options: { deferUntilOpen?: boolean } = {},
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
  const enabled = options.deferUntilOpen ? eligible && open : eligible || open;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const dirtyRef = useRef(false);

  useEffect(() => {
    const before = previous.current;
    previous.current = status;
    if (before !== undefined && before !== status) {
      if (enabledRef.current) setRefresh((value) => value + 1);
      else dirtyRef.current = true;
    }
  }, [status]);

  useEffect(() => {
    if (enabled && dirtyRef.current) {
      dirtyRef.current = false;
      setRefresh((value) => value + 1);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return undefined;
    dirtyRef.current = false;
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
    reload: () => {
      if (enabledRef.current) setRefresh((value) => value + 1);
      else dirtyRef.current = true;
    },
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
          ([id, version]) =>
            /^(?:(?:everything|uncommitted):)?[a-f0-9]{64}$/.test(id) &&
            typeof version === "string",
        ),
      );
    }
  } catch {
    // Reading the diff still works when storage is disabled.
  }
  return {};
}

/** Lines of code with their numbers and colours. `after` puts something below a line. */
export const CodeLines = memo(function CodeLines({
  path,
  lines,
  text = null,
  label,
  after,
}: {
  path: string;
  lines: ChangeLine[];
  /** The whole file, when that is what the lines are of. */
  text?: string | null;
  label: string;
  after?: (line: ChangeLine) => ReactNode;
}) {
  const colours = useColours(path, lines, text);
  return (
    <div className="changes-code" role="region" aria-label={label} tabIndex={0}>
      {lines.map((line, index) => (
        <Fragment key={index}>
          <div className="changes-line" data-kind={line.kind}>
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
            <code>{colours?.[index]?.map(renderPiece) ?? line.text}</code>
          </div>
          {after?.(line)}
        </Fragment>
      ))}
    </div>
  );
});

function ChangeCode({
  path,
  deleted,
  submodule,
  detail,
  whole,
}: {
  path: string;
  deleted: boolean;
  submodule: boolean;
  detail: ChangeDetail;
  whole: boolean;
}) {
  const text = whole ? detail.text : null;
  const lines = useMemo(() => {
    const diff = diffLines(detail.patch);
    return text === null ? diff : wholeLines(text, diff, deleted);
  }, [detail, text, deleted]);

  if (detail.state === "too_large")
    return <p className="changes-message">This {whole ? "file" : "diff"} is too large to show.</p>;
  if (detail.state === "binary")
    return (
      <p className="changes-message">
        {submodule ? "Submodule reference changed." : "Binary file."}
      </p>
    );
  if (lines.length === 0)
    return <p className="changes-message">{whole ? "Empty file." : "No lines changed."}</p>;
  return (
    <CodeLines path={path} lines={lines} text={text} label={whole ? "File contents" : "Diff"} />
  );
}

function FileReader({
  id,
  file,
  scope,
  read,
  mark,
  expanded,
  toggle,
  scroller,
  onQuote,
  onUnauthorized,
}: {
  id: string;
  file: ChangeFile;
  scope: ChangesScope;
  read: boolean;
  mark: (value: boolean) => void;
  expanded: boolean;
  toggle: (value: boolean) => void;
  scroller: RefObject<HTMLDivElement | null>;
  onQuote?: (snippet: string) => void;
  onUnauthorized: () => void;
}) {
  const [whole, setWhole] = useState(false);
  const [response, setResponse] = useState<{ detail: ChangeDetail; whole: boolean } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const auth = useRef(onUnauthorized);
  auth.current = onUnauthorized;
  const [retryCount, setRetryCount] = useState(0);
  const item = useRef<HTMLLIElement>(null);
  const near = useRef(typeof IntersectionObserver === "undefined");
  const loaded = useRef(response);
  loaded.current = response;

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined" || item.current === null) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        near.current = entries.at(-1)?.isIntersecting ?? false;
        requests.pump();
      },
      { root: scroller.current, rootMargin: "200px 0px" },
    );
    observer.observe(item.current);
    return () => observer.disconnect();
  }, [scroller]);

  useEffect(() => {
    if (!expanded) return undefined;
    setError("");
    if (loaded.current?.detail.version === file.version && loaded.current.whole === whole) {
      setBusy(false);
      return undefined;
    }
    const controller = new AbortController();
    setBusy(true);
    const url = `${sessionChanges(id, scope)}&file=${file.id}&view=${whole ? "whole" : "diff"}`;
    const load = () =>
      apiRequest(url, {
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
    const cancel = requests.add(load, () => near.current);
    return () => {
      cancel();
      controller.abort();
    };
  }, [expanded, file.id, file.version, id, retryCount, scope, whole]);

  const current = response?.detail.version === file.version;
  return (
    <li className="changes-file" data-id={file.id} ref={item}>
      <details open={expanded} onToggle={(event) => toggle(event.currentTarget.open)}>
        <summary
          className="changes-file-row"
          onClick={() => {
            // Closing from the pinned name keeps the reader at this file.
            const box = scroller.current;
            if (!expanded || box === null || item.current === null) return;
            const above =
              item.current.getBoundingClientRect().top - box.getBoundingClientRect().top;
            if (above < 0) box.scrollTop += above;
          }}
        >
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
              {onQuote === undefined ? null : (
                <button
                  type="button"
                  onClick={() => {
                    const sel = window.getSelection?.();
                    const picked =
                      sel !== null &&
                      sel !== undefined &&
                      item.current !== null &&
                      sel.rangeCount > 0 &&
                      item.current.contains(sel.anchorNode)
                        ? sel.toString().trim()
                        : "";
                    const snippet =
                      picked !== ""
                        ? `In \`${file.path}\`:\n\`\`\`\n${picked.slice(0, 1500)}\n\`\`\``
                        : `Regarding \`${file.path}\`: `;
                    onQuote(snippet);
                  }}
                >
                  Quote in chat
                </button>
              )}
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
                <p
                  className="changes-message"
                  role="status"
                  // Holds about the room the diff will take, so fewer files are in sight at once.
                  style={{ minHeight: `${Math.min(file.added + file.removed + 6, 30) * 1.3}rem` }}
                >
                  Loading file…
                </p>
              )
            ) : (
              <div aria-busy={busy}>
                <ChangeCode
                  path={file.path}
                  deleted={file.status === "D"}
                  submodule={file.submodule}
                  detail={response.detail}
                  whole={response.whole}
                />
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
  visible = true,
  backLabel = "Back to chat",
  showBack = true,
  onQuote,
  onUnauthorized,
}: {
  id: string;
  changes: ReturnType<typeof useChanges>;
  /** False when kept mounted in the background so hotkeys and focus stay inactive. */
  visible?: boolean;
  backLabel?: string;
  showBack?: boolean;
  onQuote?: (snippet: string) => void;
  onUnauthorized: () => void;
}) {
  const storageKey = `holt:changes:read:${id}`;
  const [marks, setMarks] = useState(() => readMarks(storageKey));
  const { files, error, loading, scope, setScope, reload } = changes;
  const phone = usePhone();
  const leave = useReturn(changes.to);
  const back = useRef<HTMLAnchorElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<ReadonlySet<string> | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const markKey = (fileId: string) => `${scope}:${fileId}`;
  const isRead = (file: ChangeFile) =>
    marks[markKey(file.id)] === file.version ||
    (scope === "everything" && marks[file.id] === file.version);
  // Chosen once for each list: a refresh leaves open files open and closed ones closed.
  if (files === null) {
    if (open !== null) setOpen(null);
  } else if (open === null) {
    setOpen(new Set(files.length <= FEW_FILES ? files.map((file) => file.id) : []));
  }
  const toggle = (fileId: string, value: boolean) =>
    setOpen((previous) => {
      if (previous === null || previous.has(fileId) === value) return previous;
      const next = new Set(previous);
      if (value) next.add(fileId);
      else next.delete(fileId);
      return next;
    });

  function fileItems() {
    return [...(scroller.current?.querySelectorAll<HTMLElement>(".changes-file") ?? [])];
  }

  /** The file with the focus if it is in sight, else the one at the top. */
  function currentFile(items: HTMLElement[]) {
    const box = scroller.current!.getBoundingClientRect();
    const focused = items.findIndex((item) => item.contains(document.activeElement));
    const rect = items[focused]?.getBoundingClientRect();
    if (rect && rect.bottom > box.top && rect.top < box.bottom) return focused;
    return Math.max(
      0,
      items.findIndex((item) => item.getBoundingClientRect().bottom > box.top + 1),
    );
  }

  function showAtTop(item: HTMLElement) {
    const box = scroller.current!;
    box.scrollTop += item.getBoundingClientRect().top - box.getBoundingClientRect().top;
  }

  function jumpToFile(fileId: string) {
    if (fileId === "") return;
    const item = fileItems().find((el) => el.dataset["id"] === fileId);
    if (item === undefined) return;
    flushSync(() => toggle(fileId, true));
    showAtTop(item);
    item.querySelector("summary")?.focus({ preventScroll: true });
  }

  function step(by: 1 | -1) {
    const items = fileItems();
    const item = items[Math.min(items.length - 1, Math.max(0, currentFile(items) + by))];
    if (item === undefined) return;
    flushSync(() => toggle(item.dataset["id"]!, true));
    showAtTop(item);
    item.querySelector("summary")?.focus({ preventScroll: true });
  }
  const stepRef = useRef(step);
  stepRef.current = step;

  useEffect(() => {
    if (!visible) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      if (event.key !== "j" && event.key !== "k") return;
      const typing =
        event.target instanceof Element &&
        event.target.closest(
          'textarea, select, input:not([type="checkbox"]), [contenteditable], dialog, [role="dialog"]',
        ) !== null;
      if (typing) return;
      event.preventDefault();
      stepRef.current(event.key === "j" ? 1 : -1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [visible]);

  function setAll(value: boolean) {
    const items = fileItems();
    const item = items[currentFile(items)];
    flushSync(() => setOpen(new Set(value ? files?.map((file) => file.id) : [])));
    if (item !== undefined) showAtTop(item);
  }
  // Before the panel is drawn: later, it could take the focus from a file the owner has moved to.
  useLayoutEffect(() => {
    if (visible && showBack) back.current?.focus({ preventScroll: true });
  }, [visible, showBack]);

  useEffect(() => {
    if (files === null) return;
    setMarks((previous) => {
      const stale = files.filter((file) => {
        const key = `${scope}:${file.id}`;
        return (
          (previous[key] !== undefined && previous[key] !== file.version) ||
          (scope === "everything" &&
            previous[file.id] !== undefined &&
            previous[file.id] !== file.version)
        );
      });
      if (stale.length === 0) return previous;
      const next = { ...previous };
      for (const file of stale) {
        delete next[`${scope}:${file.id}`];
        if (scope === "everything") delete next[file.id];
      }
      return next;
    });
  }, [files, scope]);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(marks));
    } catch {
      // Storage is optional.
    }
  }, [marks, storageKey]);

  const displayedFiles =
    files === null ? null : unreadOnly ? files.filter((file) => !isRead(file)) : files;
  const readCount = files === null ? 0 : files.filter((file) => isRead(file)).length;
  const unreadCount = files === null ? 0 : files.length - readCount;

  const compare = (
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
  );
  const toolbar = (
    <div className="changes-toolbar">
      {/* On a phone it is in the header, where there is one. */}
      {phone && showBack ? null : compare}
      <button type="button" onClick={reload} disabled={loading}>
        Refresh
      </button>
      {files === null || files.length === 0 ? null : (
        <>
          <button
            type="button"
            aria-pressed={unreadOnly}
            onClick={() => setUnreadOnly((value) => !value)}
          >
            Unread ({unreadCount})
          </button>
          {displayedFiles !== null && displayedFiles.length > 1 ? (
            <select
              aria-label="Jump to file"
              value=""
              onChange={(event) => jumpToFile(event.target.value)}
            >
              <option value="">Jump to file…</option>
              {displayedFiles.map((file) => (
                <option key={file.id} value={file.id}>
                  {file.path}
                </option>
              ))}
            </select>
          ) : null}
          <div className="changes-steps">
            {phone && open?.size !== 0 ? null : (
              <button type="button" onClick={() => setAll(true)}>
                Expand all
              </button>
            )}
            {phone && open?.size === 0 ? null : (
              <button type="button" onClick={() => setAll(false)}>
                Collapse all
              </button>
            )}
            <button type="button" onClick={() => step(-1)} title="Previous file (k)">
              <span aria-hidden="true">↑</span>
              <span className="changes-sr"> Previous file</span>
            </button>
            <button type="button" onClick={() => step(1)} title="Next file (j)">
              <span aria-hidden="true">↓</span>
              <span className="changes-sr"> Next file</span>
            </button>
          </div>
        </>
      )}
    </div>
  );

  return (
    <section className="changes-panel" aria-labelledby="changes-heading">
      <header className="changes-header">
        <h2 id="changes-heading">Changes</h2>
        {files === null || files.length === 0 ? null : (
          <p className="changes-summary">
            {files.length} {files.length === 1 ? "file" : "files"} ·{" "}
            <span className="changes-added">
              +{files.reduce((total, file) => total + file.added, 0)}
            </span>{" "}
            <span className="changes-removed">
              −{files.reduce((total, file) => total + file.removed, 0)}
            </span>{" "}
            · {readCount} read
          </p>
        )}
        {showBack ? (
          <Link
            to={changes.to}
            ref={back}
            onClick={(event) => {
              if (event.ctrlKey || event.metaKey || event.shiftKey) return;
              event.preventDefault();
              leave();
            }}
            aria-label={backLabel}
          >
            {phone ? <BackIcon /> : backLabel}
          </Link>
        ) : null}
        {phone && showBack ? compare : null}
      </header>
      {phone ? null : toolbar}
      <div className="changes-scroll" ref={scroller} aria-busy={loading}>
        {error === "" ? null : (
          <p className="changes-message" role="alert">
            {error}
          </p>
        )}
        {displayedFiles === null ? (
          error === "" && (
            <p className="changes-message" role="status">
              Loading changes…
            </p>
          )
        ) : (
          <>
            {displayedFiles.length === 0 ? (
              <p className="changes-message">
                {files !== null && files.length > 0 && unreadOnly
                  ? "All files are marked read."
                  : "No changed files."}
              </p>
            ) : (
              <ul className="changes-files" aria-label="Changed files">
                {displayedFiles.map((file) => (
                  <FileReader
                    key={file.id}
                    id={id}
                    file={file}
                    scope={scope}
                    expanded={open?.has(file.id) ?? false}
                    toggle={(value) => toggle(file.id, value)}
                    scroller={scroller}
                    read={isRead(file)}
                    mark={(value) =>
                      setMarks((previous) => {
                        const next = { ...previous };
                        const key = markKey(file.id);
                        if (value) next[key] = file.version;
                        else {
                          delete next[key];
                          if (scope === "everything") delete next[file.id];
                        }
                        return next;
                      })
                    }
                    {...(onQuote === undefined ? {} : { onQuote })}
                    onUnauthorized={onUnauthorized}
                  />
                ))}
              </ul>
            )}
          </>
        )}
      </div>
      {phone ? toolbar : null}
    </section>
  );
}
