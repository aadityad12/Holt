/**
 * Permanent 52px vertical app strip on desktop: one calm anchor that never disappears or swaps
 * out when moving between Chat, Scout, Inbox, Applier, Arena, and System.
 */
import { currentLogo } from "@holt/shared";
import type { ComponentType } from "react";
import { Link } from "react-router-dom";
import type { SyncState } from "../App.js";
import {
  ApplierIcon,
  ArenaIcon,
  InboxIcon,
  ScoutIcon,
  SearchIcon,
  SystemIcon,
  WorkIcon,
} from "../components/icons.js";
import type { HoltApp } from "./app-model.js";

interface StripApp {
  id: HoltApp;
  to: string;
  label: string;
  Icon: ComponentType;
}

export function AppStrip({
  current,
  enabledApps,
  showScout,
  chatWaiting,
  scoutWaiting,
  inboxCount,
  syncState,
  onOpenPalette,
}: {
  /** Null until it is known whose chat is open. */
  current: HoltApp | null;
  enabledApps: readonly string[];
  showScout: boolean;
  chatWaiting: number;
  scoutWaiting: number;
  inboxCount: number;
  syncState: SyncState;
  onOpenPalette: () => void;
}) {
  const topApps: StripApp[] = [
    { id: "chat", to: "/new", label: "Chat", Icon: WorkIcon },
    ...(showScout ? [{ id: "scout" as const, to: "/picks", label: "Scout", Icon: ScoutIcon }] : []),
    { id: "inbox", to: "/inbox", label: "Inbox", Icon: InboxIcon },
    ...(enabledApps.includes("applier")
      ? [{ id: "applier" as const, to: "/applier", label: "Applier", Icon: ApplierIcon }]
      : []),
    { id: "arena", to: "/arena", label: "Arena", Icon: ArenaIcon },
  ];

  const badgeFor = (id: HoltApp): { count: number; waiting: boolean; label: string } | null => {
    if (id === "chat" && chatWaiting > 0) {
      return { count: chatWaiting, waiting: true, label: `${chatWaiting} waiting for you` };
    }
    if (id === "scout" && scoutWaiting > 0) {
      return { count: scoutWaiting, waiting: true, label: `${scoutWaiting} waiting for you` };
    }
    if (id === "inbox" && inboxCount > 0) {
      return { count: inboxCount, waiting: false, label: `${inboxCount} unhandled` };
    }
    return null;
  };

  return (
    <nav className="app-strip" aria-label="Apps">
      <Link to="/new" className="app-strip-brand" aria-label="Holt" title="Holt">
        <svg aria-hidden="true" width="24" height="24" viewBox="0 0 120 104" fillRule="evenodd">
          <path fill="var(--accent)" transform="translate(0 1)" d={currentLogo.symbol} />
        </svg>
      </Link>

      <div className="app-strip-group">
        {topApps.map(({ id, to, label, Icon }) => {
          const active = current === id;
          const badge = badgeFor(id);
          return (
            <Link
              key={id}
              to={to}
              className={`app-strip-btn${active ? " active" : ""}`}
              aria-label={label}
              title={label}
              aria-current={active ? "page" : undefined}
            >
              <Icon />
              {badge === null ? null : (
                <span
                  className="app-strip-badge"
                  data-waiting={badge.waiting}
                  aria-label={badge.label}
                >
                  {badge.count > 99 ? "99+" : badge.count}
                </span>
              )}
            </Link>
          );
        })}
      </div>

      <div className="app-strip-bottom">
        {syncState !== "synced" ? (
          <span
            className="app-strip-sync"
            data-state={syncState}
            role="status"
            title={syncState === "error" ? "Connection problem" : "Syncing…"}
            aria-label={syncState === "error" ? "Connection problem" : "Syncing"}
          />
        ) : null}
        <button
          type="button"
          className="app-strip-btn"
          aria-label="Search and commands"
          title="Search & commands (⌘K / Ctrl+K)"
          aria-keyshortcuts="Control+K Meta+K"
          onClick={onOpenPalette}
        >
          <SearchIcon />
        </button>
        <Link
          to="/usage"
          className={`app-strip-btn${current === "system" ? " active" : ""}`}
          aria-label="System"
          title="System (Usage, Limits, History, Audit)"
          aria-current={current === "system" ? "page" : undefined}
        >
          <SystemIcon />
        </Link>
      </div>
    </nav>
  );
}
