/**
 * The app's navigation: a rail beside the page with New chat, Work and Usage first, then the other
 * daily pages, the chats under them, and every other page (and the theme) behind "More", which
 * Ctrl+K opens too. The chats can be searched by title. On a phone it is a bar under every page, in
 * reach of a thumb. The daily pages stay visible, with chats, Work and other pages in sheets above
 * the bar. The bar makes room for the keyboard.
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
  CloseIcon,
  DashboardIcon,
  HistoryIcon,
  InboxIcon,
  MoreIcon,
  PicksIcon,
  PlusIcon,
  SearchIcon,
  UsageIcon,
  WorkIcon,
} from "./icons.js";
import { WorkSpinner } from "./RunningWork.js";
import { useBackCloses, useKeyboardOpen, usePhone } from "../phone.js";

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

function navPages(apps: readonly string[], picks: boolean, phone: boolean): NavPage[] {
  // A rail has room for Work and Usage. A phone's bar does not: Work is in the sheet of the chats.
  const work: NavPage = {
    to: "/work",
    label: "Work",
    Icon: WorkIcon,
    also: "/projects",
    daily: !phone,
  };
  const usage: NavPage = {
    to: "/usage",
    label: "Usage",
    Icon: UsageIcon,
    also: "/evaluations",
    daily: !phone,
  };
  return [
    { to: "/new", label: "New chat", Icon: PlusIcon, daily: true },
    ...(phone ? [] : [work, usage]),
    { to: "/picks", label: "Picks", Icon: PicksIcon, daily: picks },
    { to: "/inbox", label: "Inbox", Icon: InboxIcon, daily: true },
    // Listed in /api/status only once Applier's migration has run.
    ...(apps.includes("applier")
      ? [{ to: "/applier", label: "Applier", Icon: ApplierIcon, daily: true }]
      : []),
    ...(phone ? [work] : []),
    { to: "/dashboard", label: "Dashboard", Icon: DashboardIcon },
    ...(phone ? [usage] : []),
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

/** What goes on in a chat, in words. */
function stateOf({ state, paused, runningWork }: NavSession): string {
  return [
    paused === true ? "paused" : state === "waiting" ? "waiting for you" : "",
    runningWork === true ? "command running" : state === "active" ? "running" : "",
  ]
    .filter(Boolean)
    .join(", ");
}

function ChatLink({
  session,
  current,
  stateShown = false,
}: {
  session: NavSession;
  current: boolean;
  /** Says what goes on beside the title, not only to a screen reader. */
  stateShown?: boolean;
}) {
  const state = stateOf(session);
  return (
    <Link
      to={session.to}
      className={`nav-session${current ? " active" : ""}`}
      data-state={session.state}
      aria-current={current ? "page" : undefined}
      title={session.title}
    >
      {session.runningWork === true ? (
        <WorkSpinner />
      ) : (
        <span className="nav-session-dot" aria-hidden="true" />
      )}
      <span className="nav-session-title">{session.title}</span>
      {session.paused === true && !stateShown ? (
        <span className="nav-session-mark" aria-hidden="true">
          Paused
        </span>
      ) : null}
      {state === "" ? null : (
        <span className={stateShown ? "nav-session-state" : "visually-hidden"}>
          {stateShown ? state : `, ${state}`}
        </span>
      )}
    </Link>
  );
}

/** The chats, and a field that leaves those whose title has every word typed. */
function ChatList({
  sessions,
  pathname,
  stateShown,
}: {
  sessions: readonly NavSession[];
  pathname: string;
  stateShown: boolean;
}) {
  const [query, setQuery] = useState("");
  const field = useRef<HTMLInputElement | null>(null);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = sessions.filter(({ title }) => {
    const lower = title.toLowerCase();
    return words.every((word) => lower.includes(word));
  });
  return (
    <>
      <div className="nav-search">
        <SearchIcon />
        <input
          ref={field}
          type="search"
          className="nav-search-field"
          aria-label="Search chats"
          placeholder="Filter recent chats"
          autoComplete="off"
          enterKeyHint="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            // The first Escape empties the field; only the next one closes the sheet.
            if (event.key !== "Escape" || query === "") return;
            event.preventDefault();
            event.stopPropagation();
            setQuery("");
          }}
        />
        {query === "" ? null : (
          <button
            type="button"
            className="nav-search-clear"
            aria-label="Clear chat search"
            onClick={() => {
              setQuery("");
              field.current?.focus();
            }}
          >
            <CloseIcon />
          </button>
        )}
      </div>
      <p className="nav-search-empty" role="status">
        {found.length === 0 ? "No matching chats." : ""}
      </p>
      <ul className="nav-sessions" aria-labelledby="nav-chats-heading">
        {found.map((session) => (
          <li key={session.id}>
            <ChatLink session={session} current={session.to === pathname} stateShown={stateShown} />
          </li>
        ))}
      </ul>
    </>
  );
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
  const phone = usePhone();
  const keyboard = useKeyboardOpen();
  const [opened, setOpen] = useState<"more" | "chats" | null>(null);
  // A phone turned on its side has its chats in the rail.
  const open = opened === "chats" && !phone ? null : opened;
  const toggle = useRef<HTMLButtonElement | null>(null);
  const chatsToggle = useRef<HTMLButtonElement | null>(null);
  const sheet = useRef<HTMLDivElement | null>(null);
  const pages = navPages(apps, picks, phone);
  // On a phone Work is in the sheet of the chats.
  const more = pages.filter((page) => page.daily !== true && page.to !== "/work");
  const here = currentPage(pages, pathname);
  // The current place is marked once: a listed chat marks itself, not Work above it as well.
  const inListedChat = !phone && sessions.some(({ to }) => to === pathname);

  useBackCloses(open !== null, () => setOpen(null));
  useEffect(() => setOpen(null), [pathname]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const command = onMac() ? event.metaKey : event.ctrlKey;
      if (!command || event.shiftKey || event.altKey || event.key.toLowerCase() !== "k") return;
      // A terminal has its own use for the key.
      if ((event.target as Element | null)?.closest?.(".terminal")) return;
      event.preventDefault();
      setOpen((value) => (value === "more" ? null : "more"));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useLayoutEffect(() => {
    // Beside its button, which moves with the number of pages.
    const top = toggle.current?.getBoundingClientRect().top;
    if (open === "more") sheet.current?.style.setProperty("--more-top", `${top ?? 0}px`);
  }, [open]);
  useEffect(() => {
    if (open === null) return undefined;
    sheet.current?.querySelector("a")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(null);
      (open === "chats" ? chatsToggle : toggle).current?.focus();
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
    // Work and Usage moved to the rail. Keep their Ctrl+K letter shortcuts.
    const key = event.key.toLowerCase();
    const match = links.find((link) => link.textContent?.toLowerCase().startsWith(key));
    if (match) match.click();
    else if (!phone && (key === "w" || key === "u")) {
      const path = key === "w" ? "/work" : "/usage";
      toggle.current
        ?.closest("nav")
        ?.querySelector<HTMLAnchorElement>(`a[href="${path}"]`)
        ?.click();
    }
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

  const isMore = more.some(({ to }) => to === here);

  return (
    <>
      <nav
        className={phone && keyboard ? "nav-rail nav-rail--away" : "nav-rail"}
        aria-label="Primary"
      >
        {pages
          // A page behind "More" stands in the rail while it is open.
          .filter(({ to, daily }) => daily === true || to === here || (phone && to === "/work"))
          .map((page) => {
            if (phone && page.to === "/work") {
              return (
                <button
                  key={page.to}
                  ref={chatsToggle}
                  type="button"
                  className={`nav-item nav-toggle${here === "/work" ? " active" : ""}`}
                  aria-expanded={open === "chats"}
                  aria-controls="nav-chats"
                  onClick={() => setOpen((value) => (value === "chats" ? null : "chats"))}
                >
                  <WorkIcon />
                  <span>Chats</span>
                  {badgeOf(page)}
                </button>
              );
            }
            return (
              <NavEntry
                key={page.to}
                page={page}
                current={page.to === here && !(page.to === "/work" && inListedChat)}
                className={page.daily === true ? "" : "nav-item--more"}
                badge={badgeOf(page)}
              />
            );
          })}
        <button
          ref={toggle}
          type="button"
          className={`nav-item nav-toggle nav-more-btn${isMore ? " active" : ""}`}
          aria-expanded={open === "more"}
          aria-controls="nav-more"
          aria-keyshortcuts="Control+K Meta+K"
          onClick={() => setOpen((value) => (value === "more" ? null : "more"))}
        >
          <MoreIcon />
          <span>More</span>
          <kbd aria-hidden="true">{onMac() ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        {sessions.length > 0 && !phone ? (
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
            <ChatList sessions={sessions} pathname={pathname} stateShown={false} />
          </div>
        ) : null}
      </nav>
      {open === null ? null : (
        <div className="nav-more-backdrop" aria-hidden="true" onClick={() => setOpen(null)} />
      )}
      {open === "chats" ? (
        <div
          id="nav-chats"
          ref={sheet}
          className={`nav-more nav-more--chats${keyboard ? " nav-more--typing" : ""}`}
          role="group"
          aria-labelledby="nav-chats-heading"
          onClick={(event) => {
            // The chat that is open already is a link to nowhere new.
            if ((event.target as Element).closest("a") !== null) setOpen(null);
          }}
        >
          {/* Over the list, so that a long one does not hide it. */}
          <div className="nav-sheet-head">
            <h2 id="nav-chats-heading" className="nav-sheet-title">
              Chats
            </h2>
            <Link to="/work" className="nav-item nav-sheet-work">
              <WorkIcon />
              <span>Work and projects</span>
            </Link>
          </div>
          {sessions.length === 0 ? (
            <p className="nav-sheet-empty">No chats yet.</p>
          ) : (
            <ChatList sessions={sessions} pathname={pathname} stateShown />
          )}
        </div>
      ) : null}
      {open === "more" ? (
        <div
          id="nav-more"
          ref={sheet}
          className="nav-more"
          role="group"
          aria-label="More pages"
          onKeyDown={onSheetKey}
        >
          {more.map((page) => (
            <NavEntry key={page.to} page={page} current={false} />
          ))}
          <div className="nav-more-theme">
            <span>Theme</span>
            {themeSwitch}
          </div>
        </div>
      ) : null}
    </>
  );
}
