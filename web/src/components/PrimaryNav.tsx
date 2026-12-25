/**
 * The app's navigation: a rail beside the page with the daily pages, the chats under them, and
 * every other page (and the theme) behind "More", which Ctrl+K opens too. On a phone it is a bar
 * of the daily pages, with the chats one tap away under Work.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Link, useLocation } from "react-router-dom";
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
import { WorkSpinner } from "./RunningWork.js";

interface NavPage {
  to: string;
  label: string;
  Icon: ComponentType;
  /** Always in sight; the others are behind "More". */
  daily?: boolean;
  /** Where other pages of this entry are, when their path does not start with `to`. */
  also?: string;
  /** Rendered by the server, so it needs a full page load. */
  external?: boolean;
}

function navPages(apps: readonly string[], picks: boolean): NavPage[] {
  return [
    { to: "/new", label: "New chat", Icon: PlusIcon, daily: true },
    { to: "/picks", label: "Picks", Icon: PicksIcon, daily: picks },
    { to: "/inbox", label: "Inbox", Icon: InboxIcon, daily: true },
    // Listed in /api/status only once Applier's migration has run.
    ...(apps.includes("applier")
      ? [{ to: "/applier", label: "Applier", Icon: ApplierIcon, daily: true }]
      : []),
    { to: "/work", label: "Work", Icon: WorkIcon, also: "/projects" },
    { to: "/dashboard", label: "Dashboard", Icon: DashboardIcon },
    { to: "/usage", label: "Usage", Icon: UsageIcon, also: "/evaluations" },
    { to: "/arena", label: "Arena", Icon: ArenaIcon },
    { to: "/history", label: "History", Icon: HistoryIcon },
    { to: "/audit", label: "Audit", Icon: AuditIcon, external: true },
  ];
}

const isUnder = (pathname: string, path: string): boolean =>
  pathname === path || pathname.startsWith(`${path}/`);

/** The entry of the page that is open. Holt opens into a new chat. */
function currentPage(pages: readonly NavPage[], pathname: string): string | undefined {
  if (pathname === "/") return "/new";
  return pages.find(
    ({ to, also }) => isUnder(pathname, to) || (also !== undefined && isUnder(pathname, also)),
  )?.to;
}

function NavEntry({
  page,
  current,
  className = "",
  badge,
}: {
  page: NavPage;
  current: boolean;
  className?: string;
  badge?: ReactNode;
}) {
  const { to, label, Icon, external } = page;
  const classes = `nav-item${className === "" ? "" : ` ${className}`}${current ? " active" : ""}`;
  if (external === true) {
    return (
      <a href={to} className={classes}>
        <Icon />
        <span>{label}</span>
      </a>
    );
  }
  return (
    <Link to={to} className={classes} aria-current={current ? "page" : undefined}>
      <Icon />
      <span>{label}</span>
      {badge}
    </Link>
  );
}

/** A chat or terminal session, as the rail lists it. */
export interface NavSession {
  id: string;
  to: string;
  title: string;
  /** `waiting`: the agent does nothing more until the owner answers. */
  state: "waiting" | "active" | "ended";
  /** Holt paused its work, which waits for the owner's word. */
  paused?: boolean;
  /** True when the chat has a command running in the background. */
  runningWork?: boolean;
}

const onMac = (): boolean => /Mac|iPhone|iPad/.test(window.navigator.platform);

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
  const activeSessions = sessions.filter(({ state }) => state !== "ended").length;
  const waitingSessions = sessions.filter(({ state }) => state === "waiting").length;
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement | null>(null);
  const sheet = useRef<HTMLDivElement | null>(null);
  const pages = navPages(apps, picks);
  const more = pages.filter((page) => page.daily !== true);
  const here = currentPage(pages, pathname);
  // The current place is marked once: a listed chat marks itself, not Work above it as well.
  const inListedChat = sessions.some(({ to }) => to === pathname);

  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const command = onMac() ? event.metaKey : event.ctrlKey;
      if (!command || event.shiftKey || event.altKey || event.key.toLowerCase() !== "k") return;
      // A terminal has its own use for the key.
      if ((event.target as Element | null)?.closest?.(".terminal")) return;
      event.preventDefault();
      setOpen((value) => !value);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useLayoutEffect(() => {
    // Beside its button, which moves with the number of pages.
    const top = toggle.current?.getBoundingClientRect().top;
    if (open) sheet.current?.style.setProperty("--more-top", `${top ?? 0}px`);
  }, [open]);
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

  /** Arrows move through the pages, and a first letter opens one. */
  const onSheetKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const links = [...event.currentTarget.querySelectorAll("a")];
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step !== undefined) {
      event.preventDefault();
      const at = links.indexOf(document.activeElement as HTMLAnchorElement);
      links.at((at + step) % links.length)?.focus();
      return;
    }
    if (event.key.length !== 1) return;
    links
      .find((link) => link.textContent?.toLowerCase().startsWith(event.key.toLowerCase()))
      ?.click();
  };

  const badgeOf = (page: NavPage): ReactNode =>
    page.to === "/inbox" && inboxCount > 0 ? (
      <span className="nav-badge" aria-label={`${inboxCount} unhandled`}>
        {inboxCount}
      </span>
    ) : page.to === "/work" && activeSessions > 0 ? (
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
    ) : null;

  return (
    <>
      <nav className="nav-rail" aria-label="Primary">
        {pages
          // A page behind "More" stands in the rail while it is open, and Work on a phone always.
          .filter(({ to, daily }) => daily === true || to === "/work" || to === here)
          .map((page) => {
            const current = page.to === here && !(page.to === "/work" && inListedChat);
            const kind = page.daily === true ? "" : page.to === "/work" ? "work" : "more";
            return (
              <NavEntry
                key={page.to}
                page={page}
                current={current}
                className={kind === "" ? "" : `nav-item--${kind}`}
                badge={badgeOf(page)}
              />
            );
          })}
        <button
          ref={toggle}
          type="button"
          className={`nav-item nav-more-btn${more.some(({ to }) => to === here && to !== "/work") ? " active" : ""}`}
          aria-expanded={open}
          aria-controls="nav-more"
          aria-keyshortcuts="Control+K Meta+K"
          onClick={() => setOpen((value) => !value)}
        >
          <MoreIcon />
          <span>More</span>
          <kbd aria-hidden="true">{onMac() ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        {sessions.length > 0 ? (
          <div className="nav-chats">
            <div className="nav-chats-head">
              <h2 id="nav-chats-heading" className="nav-heading">
                Chats
              </h2>
              {waitingSessions > 0 ? (
                <Link to="/work" className="nav-waiting">
                  {waitingSessions} waiting for you
                </Link>
              ) : null}
            </div>
            <ul className="nav-sessions" aria-labelledby="nav-chats-heading">
              {sessions.map((session) => (
                <li key={session.id}>
                  <Link
                    to={session.to}
                    className={`nav-session${session.to === pathname ? " active" : ""}`}
                    data-state={session.state}
                    aria-current={session.to === pathname ? "page" : undefined}
                    title={session.title}
                  >
                    {session.runningWork === true ? (
                      <WorkSpinner />
                    ) : (
                      <span className="nav-session-dot" aria-hidden="true" />
                    )}
                    <span className="nav-session-title">{session.title}</span>
                    {session.paused === true ? (
                      <span className="nav-session-mark">Paused</span>
                    ) : null}
                    {session.runningWork === true ? (
                      <span className="visually-hidden">
                        {session.state === "waiting"
                          ? ", waiting for you, command running"
                          : ", command running"}
                      </span>
                    ) : session.state === "ended" ? null : (
                      <span className="visually-hidden">
                        {session.state === "waiting" ? ", waiting for you" : ", running"}
                      </span>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </nav>
      {open ? (
        <>
          <div className="nav-more-backdrop" aria-hidden="true" onClick={() => setOpen(false)} />
          <div
            id="nav-more"
            ref={sheet}
            className="nav-more"
            role="group"
            aria-label="More pages"
            onKeyDown={onSheetKey}
          >
            {more.map((page) => (
              <NavEntry
                key={page.to}
                page={page}
                current={false}
                className={page.to === "/work" ? "nav-item--work" : ""}
              />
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
