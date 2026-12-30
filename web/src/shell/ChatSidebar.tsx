/**
 * Contextual sidebar for the Chat app: only Chat-owned sessions (general chats, own repos,
 * folders, terminals) — Scout's OSS contribution chats live exclusively in Scout.
 */
import { useRef, useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import {
  CloseIcon,
  FolderIcon,
  PlusIcon,
  RailIcon,
  SearchIcon,
} from "../components/icons.js";
import type { NavSession } from "../components/PrimaryNav.js";
import { WorkSpinner } from "../components/RunningWork.js";

function stateLabel({ state, paused, runningWork }: NavSession): string {
  return [
    paused === true ? "paused" : state === "waiting" ? "waiting for you" : "",
    runningWork === true ? "command running" : state === "active" ? "running" : "",
  ]
    .filter(Boolean)
    .join(", ");
}

function ChatRow({ session, current }: { session: NavSession; current: boolean }) {
  const state = stateLabel(session);
  const showDot = session.state === "waiting" || session.state === "active";
  return (
    <li>
      <Link
        to={session.to}
        className={`shell-row${current ? " active" : ""}`}
        data-state={session.state}
        aria-current={current ? "page" : undefined}
        title={session.title}
      >
        {session.runningWork === true ? (
          <WorkSpinner />
        ) : showDot ? (
          <span className="shell-dot" data-state={session.state} aria-hidden="true" />
        ) : null}
        <span className="shell-row-title">{session.title}</span>
        {session.paused === true ? (
          <span className="shell-tag" aria-hidden="true">
            Paused
          </span>
        ) : null}
        {state === "" ? null : <span className="visually-hidden">, {state}</span>}
      </Link>
    </li>
  );
}

export function ChatSidebar({
  sessions,
  closed,
  onClosed,
}: {
  sessions: readonly NavSession[];
  closed: boolean;
  onClosed: (closed: boolean) => void;
}) {
  const { pathname } = useLocation();
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const filtered =
    words.length === 0
      ? sessions
      : sessions.filter(({ title }) => {
          const lower = title.toLowerCase();
          return words.every((word) => lower.includes(word));
        });

  const waiting = filtered.filter((s) => s.state === "waiting");
  const rest = filtered.filter((s) => s.state !== "waiting");

  if (closed) {
    return (
      <aside className="app-sidebar app-sidebar--collapsed" aria-label="Chat">
        <button
          type="button"
          className="sidebar-icon-btn"
          aria-expanded={false}
          aria-label="Show Chat sidebar"
          title="Show sidebar"
          onClick={() => onClosed(false)}
        >
          <RailIcon />
        </button>
      </aside>
    );
  }

  return (
    <aside className="app-sidebar" aria-label="Chat">
      <div className="sidebar-head">
        <strong className="sidebar-title">Chat</strong>
        <button
          type="button"
          className="sidebar-icon-btn"
          aria-expanded={true}
          aria-label="Hide Chat sidebar"
          title="Hide sidebar"
          onClick={() => onClosed(true)}
        >
          <RailIcon />
        </button>
      </div>

      <Link
        to="/new"
        className={`sidebar-primary-btn${pathname === "/" || pathname === "/new" ? " active" : ""}`}
      >
        <PlusIcon />
        <span>New chat</span>
      </Link>

      <div className="sidebar-search">
        <SearchIcon />
        <input
          ref={inputRef}
          type="search"
          aria-label="Filter chats"
          placeholder="Filter chats"
          autoComplete="off"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && query !== "") {
              e.preventDefault();
              setQuery("");
            }
          }}
        />
        {query === "" ? null : (
          <button
            type="button"
            className="sidebar-search-clear"
            aria-label="Clear filter"
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
          >
            <CloseIcon />
          </button>
        )}
      </div>

      <div className="sidebar-scroll">
        {filtered.length === 0 ? (
          <p className="sidebar-empty">
            {sessions.length === 0 ? "No chats yet." : "No matching chats."}
          </p>
        ) : (
          <>
            {waiting.length > 0 ? (
              <section className="sidebar-section" aria-label="Waiting for you">
                <h2 className="sidebar-section-label">Waiting for you</h2>
                <ul className="sidebar-list">
                  {waiting.map((s) => (
                    <ChatRow key={s.id} session={s} current={s.to === pathname} />
                  ))}
                </ul>
              </section>
            ) : null}
            {rest.length > 0 ? (
              <section className="sidebar-section" aria-label="Recent chats">
                {waiting.length > 0 ? <h2 className="sidebar-section-label">Recent</h2> : null}
                <ul className="sidebar-list">
                  {rest.map((s) => (
                    <ChatRow key={s.id} session={s} current={s.to === pathname} />
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        )}
      </div>

      <div className="sidebar-footer">
        <NavLink to="/work" end className="shell-row">
          <FolderIcon />
          <span className="shell-row-title">All work &amp; projects</span>
        </NavLink>
      </div>
    </aside>
  );
}
