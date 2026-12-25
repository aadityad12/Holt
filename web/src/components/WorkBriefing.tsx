/**
 * The scout's briefing of the item a session works on. Everything in it was
 * written by the nightly Claude step about other people's issues, so all of it
 * goes through SafeMarkdown and nothing is rendered as HTML.
 */
import type { SessionMode } from "@holt/shared";
import { useEffect, useState, type ReactNode } from "react";
import { ApiResponseError, fetchScoutItem, UnauthorizedError } from "../api.js";
import { workBriefing, type WorkBriefingFields } from "../briefing-helpers.js";
import { CrossIcon } from "./icons.js";
import { LoadError } from "./LoadError.js";
import { SafeMarkdown } from "./SafeMarkdown.js";

export interface WorkBriefingProps {
  slug: string;
  mode: SessionMode;
  onUnauthorized: () => void;
  /** When true, renders flat inside a side panel or mobile sheet without its own card/toggle. */
  embedded?: boolean;
  /** Close handler shown when rendered inside a collapsible side panel or mobile sheet. */
  onClose?: () => void;
}

type Loaded =
  | { kind: "loading" }
  | { kind: "ready"; briefing: WorkBriefingFields }
  | { kind: "missing" }
  | { kind: "error" };

const MODE_NOTES: Record<SessionMode, string> = {
  draft: "The agent may write the change and drafts of the posts. You check and send them.",
  pair: "You work on the code with the agent. You write every post and the PR text.",
  own: "You write the code, every post and the PR text. The agent only explains and reviews.",
};

function Markdown({ children }: { children: string }) {
  return <SafeMarkdown showHtml>{children}</SafeMarkdown>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="work-briefing-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function TextSection({ title, text }: { title: string; text: string | undefined }) {
  return text === undefined ? null : (
    <Section title={title}>
      <Markdown>{text}</Markdown>
    </Section>
  );
}

function ListItems({ items }: { items: string[] }) {
  return items.map((item, index) => (
    <li key={index}>
      <Markdown>{item}</Markdown>
    </li>
  ));
}

/** What to do first, then what it is about, then why it was chosen. */
function Content({ briefing, mode }: { briefing: WorkBriefingFields; mode: SessionMode }) {
  const facts = [
    ["Difficulty", briefing.difficulty],
    ["Time estimate", briefing.timeEstimate],
    ["Field", briefing.field?.label],
  ].filter((fact): fact is [string, string] => fact[1] !== undefined);
  return (
    <>
      {facts.length === 0 ? null : (
        <dl className="work-facts">
          {facts.map(([label, text]) => (
            <div key={label}>
              <dt className="visually-hidden">{label}</dt>
              <dd>
                <Markdown>{text}</Markdown>
              </dd>
            </div>
          ))}
        </dl>
      )}
      {briefing.planSteps.length === 0 ? null : (
        <Section title="Plan">
          <ol>
            <ListItems items={briefing.planSteps} />
          </ol>
        </Section>
      )}
      <TextSection title="Summary" text={briefing.summary} />
      <TextSection title="Walkthrough" text={briefing.walkthrough} />
      {briefing.testCommand === undefined ? null : (
        <Section title="Tests">
          {/* A command, shown as written: React escapes it, and Markdown would reshape it. */}
          <pre className="work-command">
            <code>{briefing.testCommand}</code>
          </pre>
        </Section>
      )}
      {mode === "draft"
        ? null
        : briefing.facts.map((fact) => (
            <Section key={fact.id} title={fact.title}>
              <ul>
                <ListItems items={fact.items} />
              </ul>
            </Section>
          ))}
      <TextSection title="Why this one" text={briefing.why} />
      <TextSection title="Why this field" text={briefing.field?.why} />
      <TextSection title="About the project" text={briefing.projectIntro} />
      <TextSection title="AI disclosure" text={briefing.aiDisclosure} />
    </>
  );
}

/** A panel beside the terminal; on a phone, a drawer above it that starts closed. */
export function WorkBriefing({
  slug,
  mode,
  onUnauthorized,
  embedded = false,
  onClose,
}: WorkBriefingProps) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoaded({ kind: "loading" });
    void fetchScoutItem(slug, { signal: controller.signal }).then(
      (body) => {
        if (!controller.signal.aborted) {
          setLoaded({ kind: "ready", briefing: workBriefing(body.item) });
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof UnauthorizedError) {
          onUnauthorized();
          return;
        }
        const missing = error instanceof ApiResponseError && error.status === 404;
        setLoaded({ kind: missing ? "missing" : "error" });
      },
    );
    return () => controller.abort();
  }, [slug, attempt, onUnauthorized]);

  const forbidden = loaded.kind === "ready" && loaded.briefing.aiPostsForbidden;
  return (
    <aside
      className={embedded ? "work-briefing work-briefing--embedded" : "work-briefing card"}
      aria-label="Briefing"
      data-open={embedded ? "true" : open}
    >
      <div className="work-briefing-head">
        <h2>Briefing</h2>
        {mode === "draft" ? null : (
          <span className="badge" data-mode={mode}>
            {mode}
          </span>
        )}
        {embedded ? (
          onClose !== undefined ? (
            <button
              type="button"
              className="chat-icon-btn chat-panel-close"
              aria-label="Close briefing"
              onClick={onClose}
            >
              <CrossIcon />
            </button>
          ) : null
        ) : (
          <button
            type="button"
            className="btn-secondary work-briefing-toggle"
            aria-expanded={open}
            aria-controls="work-briefing-body"
            onClick={() => setOpen((value) => !value)}
          >
            {open ? "Hide briefing" : "Show briefing"}
          </button>
        )}
      </div>
      {/* Outside the drawer: this must be seen before anything is posted. */}
      {forbidden ? (
        <p className="work-notice" role="note">
          This project forbids AI-written posts. Write every issue, comment and PR text yourself.
        </p>
      ) : null}
      <div className="work-briefing-body" id="work-briefing-body">
        {/* Where the owner writes, that is said before the plan. */}
        {mode === "draft" ? null : <p className="page-lead">{MODE_NOTES[mode]}</p>}
        {loaded.kind === "ready" ? (
          <Content briefing={loaded.briefing} mode={mode} />
        ) : loaded.kind === "loading" ? (
          <p className="page-lead">Loading the briefing…</p>
        ) : loaded.kind === "missing" ? (
          <p className="page-lead">The scout has no briefing for this item any more.</p>
        ) : (
          <LoadError
            message="Unable to load the briefing."
            onRetry={() => setAttempt((value) => value + 1)}
          />
        )}
        {mode === "draft" ? <p className="page-lead">{MODE_NOTES[mode]}</p> : null}
      </div>
    </aside>
  );
}
