/** The small pieces of GitHub's pages: pictures, states, labels, times. */
import type {
  GithubLabel,
  GithubPerson,
  GithubReaction,
  IssueResponse,
  PullCheck,
} from "@holt/shared";
import { useState, type CSSProperties, type ReactNode } from "react";
import { relativeTime } from "../relative-time.js";
import "./github.css";

const Icon = ({ children }: { children: ReactNode }) => (
  <svg
    className="gh-icon"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    {children}
  </svg>
);
const branch = (
  <>
    <circle cx="4" cy="3.5" r="1.75" />
    <circle cx="4" cy="12.5" r="1.75" />
    <path d="M4 5.25v5.5" />
  </>
);
const ICONS = {
  issue: (
    <>
      <circle cx="8" cy="8" r="6.25" />
      <circle cx="8" cy="8" r="1" fill="currentColor" />
    </>
  ),
  done: (
    <>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M5.5 8.25l1.75 1.75 3.25-3.75" />
    </>
  ),
  skipped: (
    <>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M3.75 12.25l8.5-8.5" />
    </>
  ),
  pull: (
    <>
      {branch}
      <circle cx="12" cy="12.5" r="1.75" />
      <path d="M12 10.75V5.5a2 2 0 0 0-2-2H8M9.75 1.75L8 3.5l1.75 1.75" />
    </>
  ),
  merged: (
    <>
      {branch}
      <circle cx="12" cy="8.5" r="1.75" />
      <path d="M4 5.25c.5 2 2.5 3.25 6.25 3.25" />
    </>
  ),
  closed: (
    <>
      {branch}
      <circle cx="12" cy="12.5" r="1.75" />
      <path d="M12 10.75V8M10.25 2l3.5 3.5M13.75 2l-3.5 3.5" />
    </>
  ),
  check: <path d="M3 8.5l3.25 3.25L13 5" />,
  cross: <path d="M4 4l8 8M12 4l-8 8" />,
  dot: <circle cx="8" cy="8" r="3" fill="currentColor" stroke="none" />,
  comment: <path d="M2 3h12v8.5H7.5L4.5 14v-2.5H2z" />,
  eye: (
    <>
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="1.75" />
    </>
  ),
  changes: <path d="M8 3.5v5M5.5 6h5M5.5 12h5" />,
  out: <path d="M6.5 3.5h-3v9h9v-3M9.5 2.5h4v4M13 3L7.5 8.5" />,
  arrow: <path d="M13 8H3M6.5 4.5L3 8l3.5 3.5" />,
};
export type IconName = keyof typeof ICONS;
export const GithubIcon = ({ name }: { name: IconName }) => <Icon>{ICONS[name]}</Icon>;

export function Outside({
  href,
  children,
  ...rest
}: {
  href: string;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow" {...rest}>
      {children}
    </a>
  );
}

/** The name as GitHub shows it: an app's has no `[bot]`, which stands beside it as a tag. */
export const shownName = (login: string | null): string =>
  login === null ? "ghost" : login.replace(/\[bot\]$/, "");

export function Avatar({ login, avatar }: GithubPerson) {
  const [failed, setFailed] = useState(false);
  return avatar === null || failed ? (
    <span className="gh-avatar" aria-hidden="true">
      {shownName(login).slice(0, 1).toUpperCase()}
    </span>
  ) : (
    <img
      className="gh-avatar"
      src={`/api/scout/avatars/${avatar}`}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

export function Person({ login }: { login: string | null }) {
  // The page of an app has another address, which its name does not tell.
  return login === null || login.endsWith("[bot]") ? (
    <strong className="gh-person">{shownName(login)}</strong>
  ) : (
    <Outside href={`https://github.com/${login}`} className="gh-person">
      {login}
    </Outside>
  );
}

const MONTH_MS = 30 * 24 * 60 * 60_000;
/** "3 hours ago", or the day once that is long gone. The full time is in the title. */
export function When({ at, href }: { at: string; href?: string }) {
  const date = new Date(at);
  const old = Date.now() - date.getTime() > MONTH_MS;
  const time = (
    <time dateTime={at} title={date.toLocaleString()}>
      {old
        ? `on ${date.toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
            ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
          })}`
        : relativeTime(at)}
    </time>
  );
  return href === undefined ? time : <Outside href={href}>{time}</Outside>;
}

export function Labels({ labels }: { labels: readonly GithubLabel[] }) {
  return labels.map(({ name, color }) => (
    <span key={name} className="gh-label" style={{ "--label": `#${color}` } as CSSProperties}>
      {name}
    </span>
  ));
}

const STATES = {
  open: ["pull", "Open"],
  draft: ["pull", "Draft"],
  merged: ["merged", "Merged"],
  closed: ["closed", "Closed"],
} as const;

export function PullState({ state }: { state: keyof typeof STATES }) {
  const [icon, label] = STATES[state];
  return (
    <span className="gh-state" data-state={state}>
      <GithubIcon name={icon} />
      {label}
    </span>
  );
}

export function IssueState({ state, closed_as }: Pick<IssueResponse, "state" | "closed_as">) {
  const dropped = closed_as === "not_planned" || closed_as === "duplicate";
  return (
    <span
      className="gh-state"
      data-state={state === "open" ? "open" : dropped ? "draft" : "merged"}
    >
      <GithubIcon name={state === "open" ? "issue" : dropped ? "skipped" : "done"} />
      {state === "open" ? "Open" : "Closed"}
    </span>
  );
}

const EMOJI = {
  "+1": "👍",
  "-1": "👎",
  laugh: "😄",
  hooray: "🎉",
  confused: "😕",
  heart: "❤️",
  rocket: "🚀",
  eyes: "👀",
};
export function Reactions({ reactions }: { reactions: readonly GithubReaction[] }) {
  return reactions.length === 0 ? null : (
    <p className="gh-reactions">
      {reactions.map(({ kind, count }) => (
        <span key={kind}>
          {EMOJI[kind]} {count}
        </span>
      ))}
    </p>
  );
}

const CHECK_ICONS = {
  passed: "check",
  failed: "cross",
  running: "dot",
  skipped: "skipped",
} as const;
export const CheckMark = ({ state }: { state: PullCheck["state"] }) => (
  <span className="gh-check" data-state={state}>
    <GithubIcon name={CHECK_ICONS[state]} />
    <span className="visually-hidden">{state}: </span>
  </span>
);

/** One row under the title, as "Reviewers" or "Labels". */
export function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="gh-fact">
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}
