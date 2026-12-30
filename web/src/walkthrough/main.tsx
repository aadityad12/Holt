import "../styles/tokens.css";
import "../styles/app.css";
import "../styles/chat.css";
import "../changes/changes.css";
import "../scout/scout.css";
import "../scout/compact.css";
import { currentLogo } from "@holt/shared";
import { diffLines } from "diff";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { DemoLabel } from "../components/DemoLabel.js";
import { FolderIcon, RailIcon } from "../components/icons.js";
import { Avatar, IssueState, Labels } from "../github/parts.js";
import { BenchBar } from "../scout/BenchBar.js";
import { CodeEditor, type KeptView } from "../scout/CodeEditor.js";
import { FileTree } from "../scout/FileTree.js";
import { parseLayout, togglePane, type Pane } from "../scout/layout.js";
import { Splitter, shareStyle } from "../scout/Splitter.js";
import { TabStrip } from "../scout/TabStrip.js";
import { useMediaQuery } from "../use-media-query.js";
import { original, runChecks } from "./checks.js";
import source from "./zoom.ts?raw";
import "./walkthrough.css";

const repo = "lumenfield/tilecraft";
const title = "World view cuts off the map";
const map = "src/map.json";
const implementation = "src/zoom.ts";
const paths = [map, implementation];
const panes = ["chat", "code", "issue"] as const;

function Issue({ open }: { open: (path: string) => void }) {
  return (
    <section className="context-pane" aria-label="Issue">
      <div className="context-body">
        <article className="gh-page">
          <p className="gh-where">{repo} #192</p>
          <h3 className="gh-title">{title}</h3>
          <p className="gh-line">
            <IssueState state="open" closed_as={null} />
            <span className="walk-labels">
              <Labels
                labels={[
                  { name: "bug", color: "d73a4a" },
                  { name: "good first issue", color: "7057ff" },
                ]}
              />
            </span>
          </p>
          <article className="gh-comment">
            <header>
              <Avatar login="mira" avatar={null} />
              <p>
                <strong className="gh-person">mira</strong> opened this issue
              </p>
            </header>
            <div className="gh-comment-body">
              <p>
                Choose <strong>World</strong> and the map stops at zoom 1. We need level 0 to see
                the whole world. Negative levels should stop at 0. Keep the default and maximum zoom
                unchanged.
              </p>
              <p>
                Can someone check{" "}
                <button className="walk-link" onClick={() => open(map)}>
                  {map}
                </button>
                ? The slider uses{" "}
                <button className="walk-link" onClick={() => open(implementation)}>
                  {implementation}
                </button>
                .
              </p>
            </div>
          </article>
          <p>
            <strong>Contributing</strong> · Write your own code, comments and PR description.
            Read-only debugging help is welcome.
          </p>
        </article>
      </div>
    </section>
  );
}

function Changes({ text }: { text: string }) {
  let before = 0,
    after = 0;
  return (
    <div className="changes-panel walk-diff">
      {text === original ? (
        <p className="bench-note">No changes yet. Edit map.json to see your diff.</p>
      ) : (
        <>
          <strong className="bench-note">{map}</strong>
          {diffLines(original, text).flatMap((part) =>
            part.value
              .replace(/\n$/, "")
              .split("\n")
              .map((line) => {
                const kind = part.added ? "add" : part.removed ? "remove" : "context";
                const left = part.added ? "" : ++before;
                const right = part.removed ? "" : ++after;
                return (
                  <div key={left + "-" + right} className="changes-line" data-kind={kind}>
                    <span className="changes-number">{left}</span>
                    <span className="changes-number">{right}</span>
                    <span className="changes-sign">
                      {part.added ? "+" : part.removed ? "−" : " "}
                    </span>
                    <code>{line}</code>
                  </div>
                );
              }),
          )}
        </>
      )}
    </div>
  );
}

const hints = [
  [
    "Where should I look?",
    "Follow the requested level through zoom.ts. Math.min sets an upper limit, then Math.max sets a lower one. Both limits come from map.json.",
  ],
  [
    "Why do two checks fail?",
    "World requests 0 and the other test requests −1. Both come back as 1 with the original settings. Which boundary do they share?",
  ],
  [
    "How do I verify my fix?",
    "Run checks. They exercise world view, a negative level, a normal level, the upper limit and the default. Open Changes to review exactly what you wrote.",
  ],
] as const;

function Help({ open }: { open: (path: string) => void }) {
  const [asked, ask] = useState<number | null>(null);
  return (
    <div className="walk-help">
      <strong>Contributing to tilecraft</strong>
      <p>
        Write your own code, comments and PR description. Read-only help with debugging is welcome.
      </p>
      <p>
        Fix the world view in{" "}
        <button className="walk-link" onClick={() => open(map)}>
          map.json
        </button>
        , then run the checks and review your changes.
      </p>
      {asked !== null && (
        <div aria-live="polite">
          <p className="chat-bubble-user">{hints[asked]![0]}</p>
          <p>{hints[asked]![1]}</p>
        </div>
      )}
      <div className="walk-prompts">
        <strong>Ask for a hint · scripted replies</strong>
        {hints.map(([question], i) => (
          <button
            className="btn-secondary"
            key={question}
            aria-pressed={asked === i}
            onClick={() => ask(i)}
          >
            {question}
          </button>
        ))}
      </div>
    </div>
  );
}

function Checks({
  text,
  reviewing,
  review,
}: {
  text: string;
  reviewing: boolean;
  review: () => void;
}) {
  const [{ input, checked }, setResult] = useState(() => ({
    input: original,
    checked: runChecks(original),
  }));
  const stale = text !== input;
  return (
    <div className="walk-checks">
      <div>
        <button
          className="btn-secondary"
          onClick={() => {
            setResult({ input: text, checked: runChecks(text) });
          }}
        >
          Run checks
        </button>
        <strong role="status" data-pass={!stale && !checked.errors.length}>
          {stale ? "Changes to check" : checked.summary}
        </strong>
      </div>
      {!stale &&
        (checked.errors.length ? (
          checked.errors.map((error) => <code key={error}>{error}</code>)
        ) : (
          <span>
            {reviewing ? (
              "Local review only. Nothing is posted."
            ) : (
              <button className="walk-link" onClick={review}>
                Review your changes →
              </button>
            )}
          </span>
        ))}
    </div>
  );
}

function Workspace({ reset }: { reset: () => void }) {
  const compact = useMediaQuery("(max-width: 899px)");
  const [view, setView] = useState<Pane>("issue");
  const [layout, setLayout] = useState(() => parseLayout(null));
  const [closed, collapse] = useState(false);
  const [path, setPath] = useState(map);
  const [text, setText] = useState(original);
  const [kept] = useState(() => new Map<string, KeptView>());
  // The editor owns undo and selection. The sample has no disk or remote writers.
  const [buffers] = useState(() =>
    [original, source].map((initial, index) => ({
      text: initial,
      readOnly: index === 0 ? null : "Reference file",
      remoteChanges: 0,
      subscribe: () => () => {},
      save: async () => {},
      edit(next: string) {
        this.text = next;
        setText(next);
      },
    })),
  );
  const count = Number(text !== original);
  const { chat, code, issue } = compact
    ? { chat: view === "chat", code: view === "code", issue: view === "issue" }
    : layout.panes;
  const beside = code || issue;
  function open(next: string) {
    setPath(next);
    setView("code");
    setLayout({
      ...layout,
      files: !compact && layout.files,
      panes: { ...layout.panes, code: true },
    });
  }
  return (
    <div
      className={
        "app-shell app-shell--scout app-shell--chat" + (compact ? " app-shell--compact" : "")
      }
      data-rail={closed ? "closed" : "open"}
    >
      <DemoLabel />
      <div className="topbar">
        <svg
          height="22"
          viewBox={closed ? "0 0 120 104" : "0 0 304 104"}
          fillRule="evenodd"
          aria-label="Holt"
          role="img"
        >
          <path fill="var(--accent)" transform="translate(0 1)" d={currentLogo.symbol} />
          {!closed && (
            <path
              fill="currentColor"
              transform="translate(136 0) skewX(-8)"
              d={currentLogo.lettering}
            />
          )}
        </svg>
      </div>
      <div className="shell-body">
        {!compact && (
          <aside className="scout-rail" data-closed={closed}>
            <div className="scout-rail-head">
              {!closed && <strong>OSS Scout</strong>}
              <button
                className="scout-repo-btn"
                aria-label="Toggle sidebar"
                aria-expanded={!closed}
                onClick={() => collapse(!closed)}
              >
                <RailIcon />
              </button>
            </div>
            {!closed && (
              <div className="scout-rail-chats">
                <section className="scout-repo">
                  <div className="scout-repo-head">{repo}</div>
                  <button
                    className="scout-chat active"
                    aria-current="page"
                    onClick={() => setLayout(parseLayout(null))}
                    title="Restore workspace layout"
                  >
                    <span className="scout-chat-number">#192</span>
                    <span className="scout-chat-title">{title}</span>
                  </button>
                </section>
                <p className="bench-note">
                  This sample stays in this tab. Reloading clears your edits.
                </p>
              </div>
            )}
          </aside>
        )}
        <main className="main-content main-content--chat">
          <div className="chat-page">
            <header className="chat-header">
              <div className="chat-header-title">
                <h1>{title}</h1>
                <p className="chat-header-sub">{repo} · #192</p>
              </div>
              {!compact && (
                <div className="bench-panes" role="group" aria-label="Shown panes">
                  {panes.map((id) => (
                    <button
                      key={id}
                      aria-pressed={layout.panes[id]}
                      onClick={() => setLayout({ ...layout, panes: togglePane(layout.panes, id) })}
                    >
                      {id[0]!.toUpperCase() + id.slice(1)}
                    </button>
                  ))}
                </div>
              )}
              <button
                className="btn-secondary"
                onClick={() => {
                  if (!count || window.confirm("Discard your edits and restart the demo?")) reset();
                }}
              >
                Reset demo
              </button>
            </header>
            <div
              className="chat-body chat-body--bench"
              data-split={chat && beside ? (code ? "code" : "issue") : undefined}
              style={shareStyle(layout.chatShare)}
            >
              <div className="chat-pane" hidden={!chat}>
                <Help open={open} />
              </div>
              {chat && beside && (
                <Splitter
                  label="Width of the chat"
                  across
                  share={layout.chatShare}
                  onShare={(chatShare) => setLayout({ ...layout, chatShare })}
                />
              )}
              <div
                className="bench-side"
                hidden={!beside}
                data-split={code && issue ? "share" : undefined}
                style={shareStyle(layout.codeShare)}
              >
                <div className="bench-pane" hidden={!code}>
                  <section className="code-pane" aria-label="Code">
                    <TabStrip active={path}>
                      <button
                        className="code-tree-toggle"
                        aria-label="Files"
                        aria-expanded={layout.files}
                        onClick={() => setLayout({ ...layout, files: !layout.files })}
                      >
                        <FolderIcon />
                      </button>
                      {["changes", ...paths].map((file) => (
                        <div className="code-tab" key={file} data-active={path === file}>
                          <button
                            title={file}
                            aria-pressed={path === file}
                            onClick={() => open(file)}
                          >
                            {file === "changes" ? `Changes (${count})` : file.split("/").pop()}
                          </button>
                        </div>
                      ))}
                    </TabStrip>
                    <div className="code-main">
                      {layout.files && (
                        <FileTree
                          paths={paths}
                          cut={false}
                          changes={count ? [{ path: map, status: "M" }] : []}
                          active={path}
                          onOpen={open}
                        />
                      )}
                      <div className="code-open" hidden={compact && layout.files}>
                        {path === "changes" ? (
                          <Changes text={text} />
                        ) : (
                          <>
                            <CodeEditor
                              path={path}
                              buffer={buffers[paths.indexOf(path)]!}
                              kept={kept}
                              goTo={null}
                              onSelect={() => {}}
                            />
                            <div className="code-status">
                              <span className="code-path">{path}</span>
                              {path === implementation ? "Read only" : "In memory"}
                            </div>
                          </>
                        )}
                        <Checks
                          text={text}
                          reviewing={path === "changes"}
                          review={() => open("changes")}
                        />
                      </div>
                    </div>
                  </section>
                </div>
                {code && issue && (
                  <Splitter
                    label="Height of the code"
                    across={false}
                    share={layout.codeShare}
                    onShare={(codeShare) => setLayout({ ...layout, codeShare })}
                  />
                )}
                <div className="bench-pane" hidden={!issue}>
                  <Issue open={open} />
                </div>
              </div>
            </div>
            {compact && (
              <BenchBar
                view={view}
                empty={false}
                changed={count}
                asks={false}
                replied={false}
                onView={setView}
              />
            )}
          </div>
        </main>
      </div>
    </div>
  );
}

function Demo() {
  const [key, restart] = useState(0);
  return <Workspace key={key} reset={() => restart(key + 1)} />;
}
createRoot(document.getElementById("root")!).render(<Demo />);
