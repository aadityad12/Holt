/** Scout's pages on a phone or in a narrow window, where it has no sidebar. */
import { Link, useLocation } from "react-router-dom";

export const REPLIES_PATH = "/picks/replies";
export const CHATS_PATH = "/picks/chats";

const TABS: readonly {
  to: string;
  label: string;
  /** Pages that are reached from this one. */
  also?: RegExp;
}[] = [
  { to: "/picks", label: "Picks" },
  { to: REPLIES_PATH, label: "Replies", also: /^\/picks\/(sent|merged|pull\/.*)$/ },
  { to: CHATS_PATH, label: "Chats" },
  { to: "/picks/new", label: "New" },
];

export function ScoutSubtabs({
  pullsWaiting,
  chatsWaiting,
}: {
  pullsWaiting: number;
  chatsWaiting: number;
}) {
  const { pathname } = useLocation();
  const waiting: Record<string, number> = {
    [REPLIES_PATH]: pullsWaiting,
    [CHATS_PATH]: chatsWaiting,
  };
  return (
    <nav className="scout-subtabs" aria-label="Scout">
      {TABS.map(({ to, label, also }) => {
        const here = pathname === to || also?.test(pathname) === true;
        const count = waiting[to] ?? 0;
        return (
          <Link
            key={to}
            to={to}
            className={here ? "scout-subtab active" : "scout-subtab"}
            aria-current={here ? "page" : undefined}
          >
            {label}
            {count === 0 ? null : (
              <span className="scout-count" aria-label={`${count} waiting for you`}>
                {count}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
