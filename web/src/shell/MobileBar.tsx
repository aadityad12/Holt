/**
 * Single unified phone bottom bar across all apps (hidden while typing or inside a chat).
 * Apps stay in the same positions everywhere — entering Scout no longer replaces the bar.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  ApplierIcon,
  ArenaIcon,
  InboxIcon,
  MoreIcon,
  SystemIcon,
  PlusIcon,
  ScoutIcon,
  WorkIcon,
} from "../components/icons.js";
import type { NavSession } from "../components/PrimaryNav.js";
import { WorkSpinner } from "../components/RunningWork.js";
import { useBackCloses, useKeyboardOpen } from "../phone.js";
import { SYSTEM_PAGES, type HoltApp } from "./app-model.js";

export function MobileBar({
  current,
  enabledApps,
  showScout,
  chatSessions,
  chatWaiting,
  scoutWaiting,
  inboxCount,
  themeSwitch,
}: {
  current: HoltApp;
  enabledApps: readonly string[];
  showScout: boolean;
  chatSessions: readonly NavSession[];
  chatWaiting: number;
  scoutWaiting: number;
  inboxCount: number;
  themeSwitch: ReactNode;
}) {
  const { pathname } = useLocation();
  const keyboard = useKeyboardOpen();
  const [sheet, setSheet] = useState<"chats" | "more" | null>(null);

  useBackCloses(sheet !== null, () => setSheet(null));
  useEffect(() => setSheet(null), [pathname]);

  const inMore = current === "arena" || current === "system";

  return (
    <>
      <nav className={`mobile-bar${keyboard ? " mobile-bar--away" : ""}`} aria-label="Primary">
        <button
          type="button"
          className={`mobile-bar-item${current === "chat" ? " active" : ""}`}
          aria-expanded={sheet === "chats"}
          onClick={() => setSheet((v) => (v === "chats" ? null : "chats"))}
        >
          <WorkIcon />
          <span>Chat</span>
          {chatWaiting > 0 ? (
            <span
              className="mobile-bar-badge"
              data-waiting="true"
              aria-label={`${chatWaiting} waiting`}
            >
              {chatWaiting}
            </span>
          ) : null}
        </button>

        {showScout ? (
          <Link
            to="/picks"
            className={`mobile-bar-item${current === "scout" ? " active" : ""}`}
            aria-current={current === "scout" ? "page" : undefined}
          >
            <ScoutIcon />
            <span>Scout</span>
            {scoutWaiting > 0 ? (
              <span
                className="mobile-bar-badge"
                data-waiting="true"
                aria-label={`${scoutWaiting} waiting`}
              >
                {scoutWaiting}
              </span>
            ) : null}
          </Link>
        ) : null}

        <Link
          to="/inbox"
          className={`mobile-bar-item${current === "inbox" ? " active" : ""}`}
          aria-current={current === "inbox" ? "page" : undefined}
        >
          <InboxIcon />
          <span>Inbox</span>
          {inboxCount > 0 ? (
            <span className="mobile-bar-badge" aria-label={`${inboxCount} unhandled`}>
              {inboxCount}
            </span>
          ) : null}
        </Link>

        {enabledApps.includes("applier") ? (
          <Link
            to="/applier"
            className={`mobile-bar-item${current === "applier" ? " active" : ""}`}
            aria-current={current === "applier" ? "page" : undefined}
          >
            <ApplierIcon />
            <span>Applier</span>
          </Link>
        ) : null}

        <button
          type="button"
          className={`mobile-bar-item${inMore ? " active" : ""}`}
          aria-expanded={sheet === "more"}
          onClick={() => setSheet((v) => (v === "more" ? null : "more"))}
        >
          {current === "arena" ? (
            <ArenaIcon />
          ) : current === "system" ? (
            <SystemIcon />
          ) : (
            <MoreIcon />
          )}
          <span>More</span>
        </button>
      </nav>

      {sheet === null ? null : (
        <div className="mobile-sheet-backdrop" aria-hidden="true" onClick={() => setSheet(null)} />
      )}

      {sheet === "chats" ? (
        <div className="mobile-sheet" role="dialog" aria-label="Chats">
          <div className="mobile-sheet-head">
            <strong>Chat</strong>
            <Link to="/new" className="sidebar-primary-btn mobile-sheet-new">
              <PlusIcon />
              <span>New chat</span>
            </Link>
          </div>
          {chatSessions.length === 0 ? (
            <p className="sidebar-empty">No chats yet.</p>
          ) : (
            <ul className="sidebar-list">
              {chatSessions.map((s) => (
                <li key={s.id}>
                  <Link
                    to={s.to}
                    className={`shell-row${s.to === pathname ? " active" : ""}`}
                    onClick={() => setSheet(null)}
                  >
                    {s.runningWork === true ? (
                      <WorkSpinner />
                    ) : s.state === "waiting" || s.state === "active" ? (
                      <span className="shell-dot" data-state={s.state} aria-hidden="true" />
                    ) : null}
                    <span className="shell-row-title">{s.title}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <div className="mobile-sheet-footer">
            <Link to="/work" className="shell-row" onClick={() => setSheet(null)}>
              <span className="shell-row-title">All work &amp; projects</span>
            </Link>
          </div>
        </div>
      ) : null}

      {sheet === "more" ? (
        <div className="mobile-sheet" role="dialog" aria-label="More apps and system">
          <div className="mobile-sheet-head">
            <strong>Apps &amp; System</strong>
          </div>
          <ul className="sidebar-list">
            <li>
              <Link to="/arena" className="shell-row" onClick={() => setSheet(null)}>
                <ArenaIcon />
                <span className="shell-row-title">Arena</span>
              </Link>
            </li>
            {SYSTEM_PAGES.map((p) => (
              <li key={p.to}>
                {p.external === true ? (
                  <a href={p.to} className="shell-row">
                    <span className="shell-row-title">{p.label}</span>
                  </a>
                ) : (
                  <Link to={p.to} className="shell-row" onClick={() => setSheet(null)}>
                    <span className="shell-row-title">{p.label}</span>
                  </Link>
                )}
              </li>
            ))}
          </ul>
          <div className="mobile-sheet-footer sidebar-theme">
            <span className="sidebar-section-label">Theme</span>
            {themeSwitch}
          </div>
        </div>
      ) : null}
    </>
  );
}
