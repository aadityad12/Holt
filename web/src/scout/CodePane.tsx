/** The code of the clone: its files, those that are open as tabs, and all that has changed. */
import type { FileList } from "@holt/shared";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { ApiResponseError, UnauthorizedError } from "../api.js";
import { fetchFiles } from "../api/files.js";
import { ChangesPanel, type useChanges } from "../changes/Changes.js";
import { CrossIcon, FolderIcon } from "../components/icons.js";
import { LoadError } from "../components/LoadError.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { CodeEditor, type KeptView, type Selected } from "./CodeEditor.js";
import type { Place } from "../github/Conversation.js";
import type { FileBuffer } from "./file-buffer.js";
import { FileTree } from "./FileTree.js";
import { bufferOf, leaveFiles, openFilesOf } from "./open-files.js";
import { TabStrip } from "./TabStrip.js";

/** How often the open file is read again: often while the agent may write it. */
const WORKING_MS = 1500;
const IDLE_MS = 5000;
/** A longer selection is not put into the message as a whole. */
const QUOTE_LIMIT = 4000;

const UNAVAILABLE = {
  missing: "This file is not there any more.",
  binary: "This file is not text, so it cannot be shown here.",
  too_large: "This file is too large to open here.",
  not_file: "This is not a file that can be opened here.",
};

/** Draws again with every change of the buffer that shows outside the editor. */
function useBuffer(buffer: FileBuffer): void {
  useSyncExternalStore(
    useCallback((listener) => buffer.subscribe(listener), [buffer]),
    () =>
      `${buffer.state.kind}:${buffer.saveState}:${buffer.saveError}:${buffer.readOnly}:${buffer.dirty}`,
  );
}

function Tab({
  path,
  buffer,
  active,
  onOpen,
  onClose,
}: {
  path: string;
  buffer: FileBuffer;
  active: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  useBuffer(buffer);
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    <div className="code-tab" data-active={active} data-dirty={buffer.dirty}>
      <button type="button" aria-pressed={active} title={path} onClick={onOpen}>
        <span className="code-tab-name">{name}</span>
        {buffer.dirty ? <span className="visually-hidden"> (not saved yet)</span> : null}
      </button>
      <button type="button" aria-label={`Close ${name}`} onClick={onClose}>
        <CrossIcon />
      </button>
    </div>
  );
}

const SAVE = {
  saved: "Saved",
  waiting: "Saving…",
  saving: "Saving…",
  failed: "Not saved",
  conflict: "Not saved",
};

function OpenFile({
  path,
  buffer,
  working,
  visible,
  kept,
  goTo,
  onQuote,
}: {
  path: string;
  buffer: FileBuffer;
  working: boolean;
  /** Whether it can be seen: only then is the file read again and again. */
  visible: boolean;
  kept: Map<string, KeptView>;
  goTo: Place | null;
  onQuote: (text: string) => void;
}) {
  useBuffer(buffer);
  const [selected, setSelected] = useState<Selected | null>(null);
  useEffect(() => {
    if (!visible) return undefined;
    void buffer.refresh();
    return startVisibilityInterval(() => void buffer.refresh(), working ? WORKING_MS : IDLE_MS);
  }, [buffer, working, visible]);
  const { state, saveState } = buffer;
  if (state.kind === "loading") return <p className="bench-note">Opening {path}…</p>;
  if (state.kind === "failed") {
    return <LoadError message={state.message} onRetry={() => void buffer.refresh()} />;
  }
  if (state.kind === "unavailable") {
    return <p className="bench-note">{UNAVAILABLE[state.reason]}</p>;
  }
  return (
    <>
      {saveState === "conflict" ? (
        <div className="code-conflict" role="alert">
          <p>The agent and you changed the same lines. Which version should stay?</p>
          <button type="button" className="btn-secondary" onClick={() => buffer.resolve("mine")}>
            Keep mine
          </button>
          <button type="button" className="btn-secondary" onClick={() => buffer.resolve("theirs")}>
            Use the agent&apos;s
          </button>
        </div>
      ) : null}
      <CodeEditor path={path} buffer={buffer} kept={kept} goTo={goTo} onSelect={setSelected} />
      <div className="code-status">
        <span className="code-path" title={path}>
          {path}
        </span>
        {buffer.readOnly === null ? null : (
          <span className="code-read-only" title={buffer.readOnly}>
            Read only
            <span className="visually-hidden">: {buffer.readOnly}</span>
          </span>
        )}
        <button
          type="button"
          onClick={() =>
            onQuote(
              selected === null
                ? `About \`${path}\`: `
                : `In \`${path}\`, ${selected.from === selected.to ? `line ${selected.from}` : `lines ${selected.from} to ${selected.to}`}:\n\`\`\`\n${selected.text.slice(0, QUOTE_LIMIT)}\n\`\`\`\n`,
            )
          }
        >
          {selected === null ? "Ask about this file" : "Ask about the selection"}
        </button>
        {buffer.readOnly !== null ? null : (
          <span className="code-saved" data-state={saveState} role="status">
            {SAVE[saveState]}
            {saveState === "failed" ? (
              <>
                : {buffer.saveError}{" "}
                <button type="button" onClick={() => void buffer.save()}>
                  Try again
                </button>
              </>
            ) : null}
          </span>
        )}
      </div>
    </>
  );
}

export function CodePane({
  sessionId,
  changes,
  working,
  rests,
  suggested,
  goTo,
  tree: treeKept,
  onTree,
  compact = false,
  visible = true,
  onQuote,
  onUnauthorized,
}: {
  sessionId: string;
  changes: ReturnType<typeof useChanges>;
  /** The agent may be writing files. */
  working: boolean;
  /** The chat has ended or waits for the owner. Null while that is not known. */
  rests: boolean | null;
  /** Paths that the briefing names. */
  suggested: readonly string[];
  /** A place to show, asked for from beside the code. */
  goTo: Place | null;
  tree: boolean;
  onTree: (shown: boolean) => void;
  /** Room for either the files or one of them. */
  compact?: boolean;
  visible?: boolean;
  onQuote: (text: string) => void;
  onUnauthorized: () => void;
}) {
  const navigate = useNavigate();
  const { views } = openFilesOf(sessionId);
  const [list, setList] = useState<FileList | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [{ paths, active }, setOpenFiles] = useState(() => {
    const { paths, active } = openFilesOf(sessionId);
    return { paths, active };
  });
  useEffect(() => {
    Object.assign(openFilesOf(sessionId), { paths, active });
  }, [sessionId, paths, active]);
  useEffect(() => () => leaveFiles(sessionId), [sessionId]);

  const begun = useRef(active !== null && openFilesOf(sessionId).chosen);
  const { files } = changes;
  // A file that is new in the changes is new in the tree too.
  const known = files?.map(({ path, status }) => `${status}${path}`).join("\n") ?? "";
  useEffect(() => {
    const controller = new AbortController();
    void fetchFiles(sessionId, { signal: controller.signal }).then(
      (found) => {
        if (controller.signal.aborted) return;
        setList(found);
        setError("");
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof UnauthorizedError) onUnauthorized();
        else {
          setError(
            failure instanceof ApiResponseError && failure.detail
              ? failure.detail
              : "Unable to list the files.",
          );
        }
      },
    );
    return () => controller.abort();
  }, [sessionId, known, working, attempt, onUnauthorized]);

  const { open: reviewing, to } = changes;
  const [browsing, setBrowsing] = useState(false);
  const nothing = active === null && !reviewing;
  const tree = compact ? browsing || nothing : treeKept;
  const open = useCallback(
    (path: string) => {
      openFilesOf(sessionId).chosen = true;
      setOpenFiles((current) => ({
        paths: current.paths.includes(path) ? current.paths : [...current.paths, path],
        active: path,
      }));
      setBrowsing(false);
      if (reviewing) navigate(to, { replace: true });
    },
    [sessionId, reviewing, to, navigate],
  );
  const opener = useRef(open);
  opener.current = open;
  useEffect(() => {
    if (goTo === null) return;
    begun.current = true;
    opener.current(goTo.path);
  }, [goTo]);
  const close = (path: string) => {
    const buffer = bufferOf(sessionId, path, onUnauthorized);
    void buffer.save();
    views.delete(path);
    setOpenFiles((current) => {
      const at = current.paths.indexOf(path);
      const left = current.paths.filter((other) => other !== path);
      return {
        paths: left,
        active:
          current.active === path ? (left[Math.min(at, left.length - 1)] ?? null) : current.active,
      };
    });
  };

  // Once: all that was changed when the agent is done, and while it works the file it is at.
  useEffect(() => {
    if (reviewing) begun.current = true;
    if (begun.current || files === null || files.length === 0 || rests === null || !visible) return;
    if (rests) {
      begun.current = true;
      navigate(to, { replace: true });
      return;
    }
    const first = files.find(({ status, binary }) => status !== "D" && !binary);
    if (first === undefined) return;
    begun.current = true;
    setOpenFiles({ paths: [first.path], active: first.path });
  }, [files, rests, reviewing, visible, to, navigate]);

  const there = suggested.filter((path) => list?.paths.includes(path));
  const shown = reviewing ? null : active;
  const places =
    there.length === 0 ? null : (
      <>
        <h3>Where the briefing says to look</h3>
        <ul>
          {there.map((path) => (
            <li key={path}>
              <button type="button" onClick={() => open(path)}>
                {path}
              </button>
            </li>
          ))}
        </ul>
      </>
    );
  return (
    <section className="code-pane" aria-label="Code">
      <TabStrip active={shown ?? ""}>
        <button
          type="button"
          className="code-tree-toggle"
          aria-expanded={tree}
          aria-label="Files"
          title={tree ? "Hide the files" : "Show the files"}
          onClick={() => (compact ? setBrowsing(!browsing && !nothing) : onTree(!tree))}
        >
          <FolderIcon />
        </button>
        <div className="code-tab code-tab--changes" data-active={reviewing}>
          <button
            type="button"
            aria-pressed={reviewing}
            onClick={() => {
              setBrowsing(false);
              if (!reviewing) navigate(to, { replace: true });
            }}
          >
            Changes{files === null ? "" : ` (${files.length})`}
          </button>
        </div>
        {paths.map((path) => (
          <Tab
            key={path}
            path={path}
            buffer={bufferOf(sessionId, path, onUnauthorized)}
            active={path === shown}
            onOpen={() => open(path)}
            onClose={() => close(path)}
          />
        ))}
      </TabStrip>
      {compact && nothing && places !== null ? <div className="code-empty">{places}</div> : null}
      <div className="code-main">
        {!tree ? null : list === null ? (
          <div className="file-tree">
            {error === "" ? (
              <p className="bench-note">Loading the files…</p>
            ) : (
              <LoadError message={error} onRetry={() => setAttempt((value) => value + 1)} />
            )}
          </div>
        ) : list.paths.length === 0 ? (
          <div className="file-tree">
            <p className="bench-note">This repository has no files yet.</p>
          </div>
        ) : (
          <FileTree
            paths={list.paths}
            cut={list.cut}
            changes={files ?? []}
            active={shown}
            onOpen={open}
          />
        )}
        <div className="code-open" hidden={compact && tree}>
          {reviewing ? (
            <ChangesPanel
              id={sessionId}
              changes={changes}
              visible
              showBack={false}
              onQuote={onQuote}
              onUnauthorized={onUnauthorized}
            />
          ) : shown !== null ? (
            <OpenFile
              key={shown}
              path={shown}
              buffer={bufferOf(sessionId, shown, onUnauthorized)}
              working={working}
              visible={visible && !(compact && tree)}
              kept={views}
              goTo={goTo?.path === shown ? goTo : null}
              onQuote={onQuote}
            />
          ) : (
            <div className="code-empty">
              <p>Open a file to read or change it. You and the agent work on the same files.</p>
              {tree ? null : (
                <button type="button" className="btn-secondary" onClick={() => onTree(true)}>
                  Show the files
                </button>
              )}
              {places}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
