/** Scout's own sidebar: the way back to Holt, a new chat, and the chats by repository. */
import { currentLogo, type ProjectDto, type PullsResponse, type SessionDto } from "@holt/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink } from "react-router-dom";
import {
  BackIcon,
  DashboardIcon,
  PinIcon,
  PlusIcon,
  RailIcon,
  SearchIcon,
} from "../components/icons.js";
import { WorkSpinner } from "../components/RunningWork.js";
import { useKept } from "./layout.js";
import { groupByRepo, parsePins, togglePin, type RepoGroup, type ScoutChat } from "./repos.js";

const PINS = "holt:scout:pins";
/** Of the ended chats of one repository, before "Show more". */
const ENDED_SHOWN = 4;

export function ScoutTop({ closed }: { closed: boolean }) {
  return (
    <Link to="/" className="scout-back" aria-label="Back to Holt" title="Back to Holt">
      <BackIcon />
      <svg
        aria-hidden="true"
        height="22"
        viewBox={closed ? "0 0 120 104" : "0 0 304 104"}
        fillRule="evenodd"
      >
        <path fill="var(--accent)" transform="translate(0 1)" d={currentLogo.symbol} />
        {closed ? null : (
          <path
            fill="currentColor"
            transform="translate(136 0) skewX(-8)"
            d={currentLogo.lettering}
          />
        )}
      </svg>
    </Link>
  );
}

const STATE = { waiting: "Waiting for you", active: "Under way", ended: "Ended" };

function ChatRow({ chat }: { chat: ScoutChat }) {
  return (
    <li>
      <NavLink to={chat.to} className="scout-chat" title={chat.title}>
        {chat.runningWork ? (
          <span className="scout-chat-work" title="A command is running">
            <WorkSpinner />
            <span className="visually-hidden">A command is running: </span>
          </span>
        ) : (
          <span className="scout-chat-dot" data-state={chat.state}>
            <span className="visually-hidden">{STATE[chat.state]}: </span>
          </span>
        )}
        {chat.number === null ? null : <span className="scout-chat-number">#{chat.number}</span>}
        <span className="scout-chat-title">{chat.title}</span>
        {chat.replied ? <span className="scout-tag">Reply</span> : null}
      </NavLink>
    </li>
  );
}

function Repo({
  group,
  filtered,
  onPin,
}: {
  group: RepoGroup;
  filtered: boolean;
  onPin: () => void;
}) {
  const [all, setAll] = useState(false);
  const { repo, chats, pinned } = group;
  const live = chats.filter(({ state, replied }) => state !== "ended" || replied);
  const ended = chats.filter((chat) => !live.includes(chat));
  const shown = all || filtered ? chats : [...live, ...ended.slice(0, ENDED_SHOWN)];
  const slash = repo.indexOf("/");
  return (
    <section className="scout-repo" aria-label={repo}>
      <div className="scout-repo-head">
        <h2 title={repo}>
          <span>{repo.slice(0, slash + 1)}</span>
          {repo.slice(slash + 1)}
        </h2>
        <button
          type="button"
          className="scout-repo-btn"
          aria-pressed={pinned}
          aria-label={pinned ? `Unpin ${repo}` : `Pin ${repo}`}
          title={pinned ? "Unpin" : "Pin to the top"}
          onClick={onPin}
        >
          <PinIcon />
        </button>
        <Link
          className="scout-repo-btn"
          aria-label={`New chat in ${repo}`}
          title="New chat"
          {...(group.projectId === null
            ? { to: "/picks", state: { start: repo } }
            : { to: `/picks/new?project=${encodeURIComponent(group.projectId)}` })}
        >
          <PlusIcon />
        </Link>
      </div>
      {shown.length === 0 ? (
        <p className="scout-repo-empty">No chats yet</p>
      ) : (
        <ul>
          {shown.map((chat) => (
            <ChatRow key={chat.id} chat={chat} />
          ))}
        </ul>
      )}
      {shown.length < chats.length ? (
        <button type="button" className="scout-more" onClick={() => setAll(true)}>
          Show {chats.length - shown.length} more
        </button>
      ) : null}
    </section>
  );
}

/** The chats by repository, and a field that finds one. */
export function ScoutChats({
  sessions,
  projects,
  pulls,
  titles,
}: {
  /** Null until they are loaded. */
  sessions: readonly SessionDto[] | null;
  projects: readonly ProjectDto[];
  pulls: PullsResponse | null;
  titles: ReadonlyMap<string, string>;
}) {
  const [pins, setPins] = useKept(PINS, parsePins);
  const [query, setQuery] = useState("");
  const groups = useMemo(
    () =>
      groupByRepo({
        sessions: sessions ?? [],
        projects,
        pulls: pulls?.pulls ?? [],
        pinned: pins,
        titles,
      }),
    [sessions, projects, pulls, pins, titles],
  );
  const wanted = query.trim().toLowerCase();
  const shown =
    wanted === ""
      ? groups
      : groups.flatMap((group) => {
          if (group.repo.toLowerCase().includes(wanted)) return group;
          const chats = group.chats.filter(({ title, number }) =>
            `#${number ?? ""} ${title}`.toLowerCase().includes(wanted),
          );
          return chats.length === 0 ? [] : { ...group, chats };
        });
  return (
    <>
      <label className="scout-filter">
        <SearchIcon />
        <span className="visually-hidden">Find a chat</span>
        <input
          type="search"
          placeholder="Find a chat"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <div className="scout-repos">
        {sessions === null ? null : shown.length === 0 ? (
          <p className="scout-repo-empty">
            {wanted === ""
              ? "Chats show up here, by repository, once you start to work on something."
              : "No chat matches."}
          </p>
        ) : (
          shown.map((group) => (
            <Repo
              key={group.repo.toLowerCase()}
              group={group}
              filtered={wanted !== ""}
              onPin={() => setPins(togglePin(pins, group.repo))}
            />
          ))
        )}
      </div>
    </>
  );
}

export function ScoutRail({
  sessions,
  projects,
  pulls,
  titles,
  closed,
  floats,
  onClosed,
}: {
  /** Null until they are loaded. */
  sessions: readonly SessionDto[] | null;
  projects: readonly ProjectDto[];
  pulls: PullsResponse | null;
  titles: ReadonlyMap<string, string>;
  closed: boolean;
  /** Open, it lies over the page, and goes away again by itself. */
  floats: boolean;
  onClosed: (closed: boolean) => void;
}) {
  const nav = useRef<HTMLElement>(null);
  // It slides from now on, but not into its place when it appears.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setSettled(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const close = useRef(() => undefined as void);
  close.current = () => onClosed(true);
  useEffect(() => {
    if (!floats || closed) return undefined;
    const onOutside = ({ target }: Event) => {
      if (!nav.current?.contains(target as Node)) close.current();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (nav.current?.contains(document.activeElement)) {
        nav.current.querySelector<HTMLElement>("[aria-expanded]")?.focus();
      }
      close.current();
    };
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("focusin", onOutside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("focusin", onOutside);
      document.removeEventListener("keydown", onKey);
    };
  }, [floats, closed]);
  const mine = pulls?.pulls.filter(({ state, turn }) => state === "open" && turn === "you").length;
  return (
    <nav
      ref={nav}
      className="scout-rail"
      aria-label="OSS Scout"
      data-closed={closed}
      data-floats={floats}
      data-settled={settled}
      onClick={({ target }) => {
        if (floats && (target as Element).closest("a") !== null) onClosed(true);
      }}
    >
      <div className="scout-rail-head">
        {closed ? null : <strong>OSS Scout</strong>}
        <button
          type="button"
          className="scout-repo-btn"
          aria-expanded={!closed}
          aria-label={closed ? "Show the chats" : "Hide the chats"}
          title={closed ? "Show the chats" : "Hide the chats"}
          onClick={() => onClosed(!closed)}
        >
          <RailIcon />
        </button>
      </div>
      <NavLink to="/picks" end className="scout-nav" title="Dashboard">
        <DashboardIcon />
        <span className={closed ? "visually-hidden" : undefined}>Dashboard</span>
        {mine ? (
          <span className="scout-count" title="Replies that wait for you">
            {mine}
            <span className="visually-hidden"> replies wait for you</span>
          </span>
        ) : null}
      </NavLink>
      <NavLink to="/picks/new" className="scout-nav" title="New chat">
        <PlusIcon />
        <span className={closed ? "visually-hidden" : undefined}>New chat</span>
      </NavLink>
      {/* Kept while it is closed, with the place one had scrolled to. */}
      <div className="scout-rail-chats" style={closed ? { visibility: "hidden" } : undefined}>
        <ScoutChats sessions={sessions} projects={projects} pulls={pulls} titles={titles} />
      </div>
    </nav>
  );
}
