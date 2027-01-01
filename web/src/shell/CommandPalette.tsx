/**
 * Global Cmd/Ctrl+K command palette: fast jump across apps, system pages, and every chat
 * (clearly tagged with its owning app), plus quick theme switching.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router-dom";
import { AppSymbol, CloseIcon, SearchIcon } from "../components/icons.js";
import type { NavSession } from "../components/PrimaryNav.js";
import { ChatMark, ChatTag } from "./ChatRow.js";
import { appOf, APP_LABELS, SYSTEM_PAGES, type HoltApp } from "./app-model.js";

export interface PaletteChat extends NavSession {
  app: "chat" | "scout";
}

interface PaletteItem {
  id: string;
  label: string;
  group: "Apps" | "Chats" | "System";
  tag?: string;
  chat?: PaletteChat;
  to: string;
  external?: boolean;
}

export function CommandPalette({
  open,
  onClose,
  enabledApps,
  showScout,
  chats,
  themeSwitch,
}: {
  open: boolean;
  onClose: () => void;
  enabledApps: readonly string[];
  showScout: boolean;
  chats: readonly PaletteChat[];
  themeSwitch: ReactNode;
}) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelected(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const appEntries: PaletteItem[] = [
      { id: "app:chat", label: "New chat", group: "Apps", tag: "Chat", to: "/new" },
      { id: "app:work", label: "All work & projects", group: "Apps", tag: "Chat", to: "/work" },
      { id: "app:context", label: "Context", group: "Apps", tag: "Chat", to: "/context" },
      ...(showScout
        ? [
            {
              id: "app:scout",
              label: "Scout picks",
              group: "Apps" as const,
              tag: "Scout",
              to: "/picks",
            },
            {
              id: "app:scout-new",
              label: "New Scout chat",
              group: "Apps" as const,
              tag: "Scout",
              to: "/picks/new",
            },
            {
              id: "app:scout-prs",
              label: "Pull requests",
              group: "Apps" as const,
              tag: "Scout",
              to: "/picks/sent",
            },
          ]
        : []),
      { id: "app:inbox", label: "Inbox", group: "Apps", to: "/inbox" },
      ...(enabledApps.includes("applier")
        ? [{ id: "app:applier", label: "Applier", group: "Apps" as const, to: "/applier" }]
        : []),
      { id: "app:arena", label: "Arena", group: "Apps", to: "/arena" },
    ];

    const chatEntries: PaletteItem[] = chats.map((c) => ({
      id: `chat:${c.id}`,
      label: c.title,
      group: "Chats",
      tag: APP_LABELS[c.app as HoltApp],
      chat: c,
      to: c.to,
    }));

    const sysEntries: PaletteItem[] = SYSTEM_PAGES.map((p) => ({
      id: `sys:${p.to}`,
      label: p.label,
      group: "System",
      tag: "System",
      to: p.to,
      ...(p.external === true ? { external: true } : {}),
    }));

    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const all = [...appEntries, ...chatEntries, ...sysEntries];
    if (words.length === 0) {
      return [...appEntries, ...chatEntries.slice(0, 8), ...sysEntries];
    }
    return all.filter((item) => {
      const hay = `${item.label} ${item.tag ?? ""} ${item.group}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [enabledApps, showScout, chats, query]);

  const activeIndex = items.length === 0 ? -1 : Math.min(selected, items.length - 1);

  if (!open) return null;

  const choose = (item: PaletteItem) => {
    onClose();
    if (item.external === true) {
      window.location.assign(item.to);
    } else {
      navigate(item.to);
    }
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (items.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((i) => (i + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((i) => (i - 1 + items.length) % items.length);
    } else if (e.key === "Enter" && activeIndex >= 0) {
      e.preventDefault();
      const target = items[activeIndex];
      if (target) choose(target);
    }
  };

  return (
    <div className="palette-backdrop" role="presentation" onClick={onClose}>
      <div
        className="palette-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Search and commands"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="palette-input-row">
          <SearchIcon />
          <input
            ref={inputRef}
            type="search"
            className="palette-input"
            placeholder="Jump to an app, chat, or setting…"
            aria-label="Jump to an app, chat, or setting"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
          />
          <button
            type="button"
            className="sidebar-icon-btn"
            aria-label="Close search"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>

        <ul className="palette-list" role="listbox" aria-label="Results">
          {items.length === 0 ? (
            <li className="palette-empty">No matches.</li>
          ) : (
            items.map((item, idx) => (
              <li key={item.id} role="option" aria-selected={idx === activeIndex}>
                <button
                  type="button"
                  className={`palette-item${idx === activeIndex ? " active" : ""}`}
                  onMouseEnter={() => setSelected(idx)}
                  onClick={() => choose(item)}
                >
                  {item.group !== "Chats" && <AppSymbol name={appOf(item.to)} />}
                  {item.chat === undefined ? null : <ChatMark {...item.chat} />}
                  <span className="palette-item-label">{item.label}</span>
                  {item.chat === undefined ? null : <ChatTag {...item.chat} />}
                  {item.tag ? <span className="palette-item-tag">{item.tag}</span> : null}
                </button>
              </li>
            ))
          )}
        </ul>

        <div className="palette-footer">
          <span className="sidebar-section-label">Theme</span>
          {themeSwitch}
        </div>
      </div>
    </div>
  );
}
