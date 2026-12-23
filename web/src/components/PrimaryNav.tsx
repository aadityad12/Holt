/**
 * The app's navigation: a rail beside the page, and on a phone a bar of the
 * daily pages with everything else (and the theme) behind "More".
 */
import { Fragment, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { NavLink, useLocation } from "react-router-dom";
import {
  ApplierIcon,
  ArenaIcon,
  AuditIcon,
  DashboardIcon,
  HistoryIcon,
  InboxIcon,
  MoreIcon,
  PicksIcon,
  PlusIcon,
  UsageIcon,
  WorkIcon,
} from "./icons.js";

interface NavPage {
  to: string;
  label: string;
  Icon: ComponentType;
  /** Shown in a phone's bar; the others are behind "More". */
  daily?: boolean;
  /** Where other pages of this entry are, when their path does not start with `to`. */
  also?: string;
  /** Rendered by the server, so it needs a full page load. */
  external?: boolean;
}

function navPages(apps: readonly string[], picks: boolean): NavPage[] {
  return [
    { to: "/new", label: "New chat", Icon: PlusIcon, daily: true },
    { to: "/inbox", label: "Inbox", Icon: InboxIcon, daily: true },
    { to: "/", label: "Dashboard", Icon: DashboardIcon, daily: true },
    { to: "/picks", label: "Picks", Icon: PicksIcon, daily: picks },
    { to: "/work", label: "Work", Icon: WorkIcon, daily: true, also: "/projects" },
    { to: "/usage", label: "Usage", Icon: UsageIcon, also: "/evaluations" },
    { to: "/arena", label: "Arena", Icon: ArenaIcon },
    // Listed in /api/status only once Applier's migration has run.
    ...(apps.includes("applier") ? [{ to: "/applier", label: "Applier", Icon: ApplierIcon }] : []),
    { to: "/history", label: "History", Icon: HistoryIcon },
    { to: "/audit", label: "Audit", Icon: AuditIcon, external: true },
  ];
}

function NavEntry({
  page,
  className = "",
  badge,
}: {
  page: NavPage;
  className?: string;
  badge?: ReactNode;
}) {
  const { pathname } = useLocation();
  const { to, label, Icon, external, also } = page;
  const base = `nav-item${to === "/new" ? " nav-new-chat" : ""}${className === "" ? "" : ` ${className}`}`;
  if (external === true) {
    return (
      <a href={to} className={base}>
        <Icon />
        <span>{label}</span>
      </a>
    );
  }
  return (
    <NavLink
      to={to}
      end={to === "/"}
      className={({ isActive }) =>
        `${base}${isActive || (also !== undefined && pathname.startsWith(also)) ? " active" : ""}`
      }
    >
      <Icon />
      <span>{label}</span>
      {badge}
    </NavLink>
  );
}

/** An active session, as the rail lists it under Work. */
export interface NavSession {
  id: string;
  to: string;
  title: string;
  waiting: boolean;
}

export function PrimaryNav({
  apps,
  sessions,
  inboxCount = 0,
  picks = true,
  themeSwitch,
}: {
  apps: readonly string[];
  sessions: readonly NavSession[];
  inboxCount?: number;
  /** Whether there can be picks. Without Scout the page is no daily one. */
  picks?: boolean;
  themeSwitch: ReactNode;
}) {
  const { pathname } = useLocation();
  const activeSessions = sessions.length;
  const waitingSessions = sessions.filter((session) => session.waiting).length;
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement | null>(null);
  const sheet = useRef<HTMLDivElement | null>(null);
  const pages = navPages(apps, picks);
  const more = pages.filter((page) => page.daily !== true);
  const onMorePage = more.some(({ to }) => pathname === to || pathname.startsWith(`${to}/`));

  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return undefined;
    sheet.current?.querySelector("a")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      toggle.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      <nav className="nav-rail" aria-label="Primary">
        {pages.map((page) => (
          <Fragment key={page.to}>
            <NavEntry
              page={page}
              {...(page.daily === true ? {} : { className: "nav-item--more" })}
              {...(page.to === "/inbox" && inboxCount > 0
                ? {
                    badge: (
                      <span className="nav-badge" aria-label={`${inboxCount} unhandled`}>
                        {inboxCount}
                      </span>
                    ),
                  }
                : page.to === "/work" && activeSessions > 0
                  ? {
                      badge: (
                        <span
                          className="nav-badge"
                          data-waiting={waitingSessions > 0}
                          aria-label={
                            waitingSessions > 0
                              ? `${activeSessions} active, ${waitingSessions} waiting for you`
                              : `${activeSessions} active`
                          }
                        >
                          {activeSessions}
                        </span>
                      ),
                    }
                  : {})}
            />
            {page.to === "/work" && sessions.length > 0 ? (
              <ul className="nav-sessions" aria-label="Active sessions">
                {sessions.map((session) => (
                  <li key={session.id}>
                    <NavLink to={session.to} className="nav-session" title={session.title}>
                      <span
                        className="nav-session-dot"
                        data-waiting={session.waiting}
                        aria-hidden="true"
                      />
                      <span className="nav-session-title">{session.title}</span>
                      {session.waiting ? (
                        <span className="visually-hidden">, waiting for you</span>
                      ) : null}
                    </NavLink>
                  </li>
                ))}
              </ul>
            ) : null}
          </Fragment>
        ))}
        <button
          ref={toggle}
          type="button"
          className={`nav-item nav-more-btn${open || onMorePage ? " active" : ""}`}
          aria-expanded={open}
          aria-controls="nav-more"
          onClick={() => setOpen((value) => !value)}
        >
          <MoreIcon />
          <span>More</span>
        </button>
      </nav>
      {open ? (
        <>
          <div className="nav-more-backdrop" aria-hidden="true" onClick={() => setOpen(false)} />
          <div id="nav-more" ref={sheet} className="nav-more" role="group" aria-label="More pages">
            {more.map((page) => (
              <NavEntry key={page.to} page={page} />
            ))}
            <div className="nav-more-theme">
              <span>Theme</span>
              {themeSwitch}
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}
