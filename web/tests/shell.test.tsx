// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { act, useState, type ComponentProps, type ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavSession } from "../src/components/PrimaryNav.js";
import { UsageNav } from "../src/components/UsageNav.js";
import { WorkSessionsList } from "../src/components/WorkSessionsList.js";
import { appOf, chatApp, hasCodeWorkspace, type ChatOwnerSession } from "../src/shell/app-model.js";
import { AppStrip } from "../src/shell/AppStrip.js";
import { ChatSidebar } from "../src/shell/ChatSidebar.js";
import { CommandPalette, type PaletteChat } from "../src/shell/CommandPalette.js";
import { MobileBar } from "../src/shell/MobileBar.js";
import { SystemSidebar } from "../src/shell/SystemSidebar.js";
import { stubPhone } from "./fixtures/phone.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const general: ChatOwnerSession = { key: null, repo: null, mode: "draft" };
const own: ChatOwnerSession = { ...general, repo: "me/site", mode: "own" };
const oss: ChatOwnerSession = { ...general, repo: "org/library" };
const folder = { id: "notes", name: "Notes", repo: null };
const chatPath = "/work/holt-0123abcd/chat";
const systemPages = [
  ["Cost", "/usage"],
  ["Limits", "/usage/limits"],
  ["Devices", "/usage/devices"],
  ["Evaluations", "/evaluations"],
  ["History", "/history"],
  ["Activity", "/dashboard"],
  ["Audit", "/audit"],
] as const;

describe("chat ownership and code workspace", () => {
  it.each([
    ["general chat", general, "chat", false],
    ["folder", { ...general, project: folder }, "chat", false],
    ["own repository", own, "chat", true],
    ["OSS draft", oss, "scout", true],
    ["OSS pair", { ...oss, mode: "pair" }, "scout", true],
    ["project repository", { ...general, project: { ...folder, repo: "org/lib" } }, "scout", true],
    ["PR key alone", { ...general, key: "org/lib#42" }, "scout", true],
    ["pick overrides own mode", { ...own, key: "me/site#1" }, "scout", true],
    ["pick without a resolvable repo", { ...general, key: "pick" }, "scout", false],
  ] as const)("%s", (_, session, app, workspace) => {
    expect(chatApp(session)).toBe(app);
    expect(hasCodeWorkspace(session)).toBe(workspace);
  });
});

describe("appOf", () => {
  it.each([
    ["chat", ["/", "/new", "/work", "/work/holt-0123abcd", "/projects/notes", "/unknown"]],
    [
      "scout",
      [
        "/picks",
        "/picks/new",
        "/picks/work",
        "/picks/replies",
        "/picks/chats",
        "/picks/sent",
        "/picks/merged",
        "/picks/pull/org/lib/42",
      ],
    ],
    ["inbox", ["/inbox", "/inbox/42"]],
    ["applier", ["/applier", "/applier/context"]],
    ["arena", ["/arena", "/arena/matches"]],
    ["system", [...systemPages.map(([, path]) => path), "/audit/events"]],
  ] as const)("keeps %s routes independent of a previous chat", (app, paths) => {
    for (const path of paths) expect(appOf(path, oss), path).toBe(app);
  });

  it("waits for the session before switching a chat to Scout", () => {
    expect(appOf(chatPath, undefined)).toBe("chat");
    expect(appOf(chatPath, null)).toBe("chat");
    expect(appOf(chatPath, own)).toBe("chat");
    expect(appOf(chatPath, oss)).toBe("scout");
    expect(appOf(`${chatPath}/`, oss)).toBe("scout");
  });

  it("matches complete route segments and valid chat IDs only", () => {
    for (const path of ["/picksy", "/usage-old", "/work/holt-xyz/chat", `${chatPath}/extra`]) {
      expect(appOf(path, oss), path).toBe("chat");
    }
  });
});

const WAITING = { state: "waiting", label: "Needs approval", kind: "warn" } as const;
const WORKING = { state: "working", label: "Working", kind: "busy" } as const;
const ENDED = { state: "ended", label: "Ended", kind: "ended" } as const;
const sessions: NavSession[] = [
  { id: "1", to: chatPath, title: "Review release", ...WORKING },
  { id: "2", to: "/work/holt-00000002/chat", title: "Review docs", ...WAITING },
  { id: "3", to: "/work/holt-00000003/chat", title: "Old release", ...ENDED },
];
const themeSwitch = <button type="button">Dark</button>;
const apps = {
  enabledApps: ["applier"],
  showScout: true,
  chatWaiting: 2,
  scoutWaiting: 3,
  inboxCount: 104,
};

function Pathname() {
  return <span data-testid="pathname">{useLocation().pathname}</span>;
}

function renderAt(ui: ReactNode, path = "/") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      {ui}
      <Pathname />
    </MemoryRouter>,
  );
}

const link = (name: string) => screen.getByRole("link", { name });
const button = (name: string) => screen.getByRole("button", { name });
const search = () => screen.getByRole<HTMLInputElement>("searchbox");
const filter = (value: string) => fireEvent.change(search(), { target: { value } });
const press = (key: string) => fireEvent.keyDown(search(), { key });

describe("AppStrip", () => {
  function strip(overrides: Partial<ComponentProps<typeof AppStrip>> = {}) {
    const onOpenPalette = vi.fn();
    renderAt(
      <AppStrip
        {...apps}
        current="chat"
        syncState="synced"
        onOpenPalette={onOpenPalette}
        {...overrides}
      />,
    );
    return onOpenPalette;
  }

  it.each([
    ["chat", "Chat", "/new"],
    ["scout", "Scout", "/picks"],
    ["inbox", "Inbox", "/inbox"],
    ["applier", "Applier", "/applier"],
    ["arena", "Arena", "/arena"],
    ["system", "System", "/usage"],
  ] as const)("highlights only %s", (current, name, path) => {
    strip({ current });
    const nav = within(screen.getByRole("navigation", { name: "Apps" }));
    const active = nav.getByRole("link", { current: "page" });
    expect(active).toBe(link(name));
    expect(active.getAttribute("href")).toBe(path);
    expect(nav.getAllByRole("link").filter((l) => l.classList.contains("active"))).toEqual([
      active,
    ]);
  });

  it("hides Scout independently of Applier", () => {
    strip({ showScout: false });
    expect(screen.queryByRole("link", { name: "Scout" })).toBeNull();
    expect(link("Applier")).toBeTruthy();
  });

  it("hides disabled Applier and omits zero counts", () => {
    strip({ enabledApps: [], chatWaiting: 0, scoutWaiting: 0, inboxCount: 0 });
    expect(screen.queryByRole("link", { name: "Applier" })).toBeNull();
    expect(link("Scout")).toBeTruthy();
    expect(screen.queryByLabelText(/waiting for you|unhandled/)).toBeNull();
  });

  it("uses the amber waiting style only for Chat and Scout and caps the visible inbox count", () => {
    strip();
    for (const [name, count] of [
      ["Chat", 2],
      ["Scout", 3],
    ] as const) {
      const badge = within(link(name)).getByLabelText(`${count} waiting for you`);
      expect(badge.dataset.waiting).toBe("true");
      expect(badge.textContent).toBe(String(count));
    }
    const inbox = within(link("Inbox")).getByLabelText("104 unhandled");
    expect(inbox.dataset.waiting).toBe("false");
    expect(inbox.textContent).toBe("99+");
  });

  it("keeps successful sync quiet and opens search on request", () => {
    const open = strip();
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(button("Search and commands"));
    expect(open).toHaveBeenCalledOnce();
  });

  it.each([
    ["syncing", "Syncing"],
    ["error", "Connection problem"],
  ] as const)("announces %s", (syncState, name) => {
    strip({ syncState });
    expect(screen.getByRole("status", { name }).dataset.state).toBe(syncState);
  });
});

describe("ChatSidebar", () => {
  function Sidebar() {
    const [closed, setClosed] = useState(false);
    return <ChatSidebar sessions={sessions} closed={closed} onClosed={setClosed} />;
  }

  it("puts waiting chats first, with running and ended chats in Recent", () => {
    renderAt(<Sidebar />, chatPath);
    const waiting = screen.getByRole("region", { name: "Waiting for you" });
    const recent = screen.getByRole("region", { name: "Recent chats" });
    expect(screen.getAllByRole("region")).toEqual([waiting, recent]);
    expect(within(waiting).getByRole("link")).toBe(link("Review docs,Needs approval"));
    expect(within(recent).getByRole("heading", { name: "Recent" })).toBeTruthy();
    expect(within(recent).getAllByRole("link")).toEqual([
      link("Review release,Working"),
      link("Old release"),
    ]);
    expect(screen.getByRole("link", { current: "page" })).toBe(link("Review release,Working"));
    expect(link("New chat").getAttribute("href")).toBe("/new");
    expect(link("All work & projects").getAttribute("href")).toBe("/work");
    expect(link("Context").getAttribute("href")).toBe("/context");
  });

  it("matches all title words and restores chats on Escape or Clear", () => {
    renderAt(<Sidebar />);
    filter("  DOCS   rev ");
    expect(screen.queryByRole("region", { name: "Recent chats" })).toBeNull();
    expect(link("Review docs,Needs approval")).toBeTruthy();
    filter("nothing");
    expect(screen.getByText("No matching chats.")).toBeTruthy();
    press("Escape");
    expect(search().value).toBe("");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    filter("release");
    expect(screen.queryByRole("region", { name: "Waiting for you" })).toBeNull();
    fireEvent.click(button("Clear filter"));
    expect(document.activeElement).toBe(search());
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("collapses to a single control and expands again", () => {
    renderAt(<Sidebar />);
    fireEvent.click(button("Hide Chat sidebar"));
    expect(screen.queryByRole("link")).toBeNull();
    expect(button("Show Chat sidebar").ariaExpanded).toBe("false");
    fireEvent.click(button("Show Chat sidebar"));
    expect(button("Hide Chat sidebar").ariaExpanded).toBe("true");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });
});

describe("System navigation", () => {
  it("routes System pages internally except the server-rendered Audit link and exposes the theme switch", () => {
    // A basename distinguishes router links from the plain anchor to the server.
    render(
      <MemoryRouter basename="/holt" initialEntries={["/holt/usage/devices"]}>
        <SystemSidebar themeSwitch={themeSwitch} />
      </MemoryRouter>,
    );
    const nav = within(screen.getByRole("navigation", { name: "System pages" }));
    for (const [name, path] of systemPages) {
      expect(nav.getByRole("link", { name }).getAttribute("href")).toBe(
        name === "Audit" ? "/audit" : `/holt${path}`,
      );
    }
    expect(nav.getByRole("link", { current: "page" })).toBe(link("Devices"));
    expect(button("Dark")).toBeTruthy();
  });

  it("marks just the four quick tabs for mobile System navigation", () => {
    renderAt(<UsageNav />, "/usage/limits");
    const tabs = screen.getByRole("navigation", { name: "Usage pages" });
    expect(tabs.classList.contains("page-tabs--system")).toBe(true);
    expect(
      within(tabs)
        .getAllByRole("link")
        .map((item) => item.textContent),
    ).toEqual(["Cost", "Limits", "Devices", "Evaluations"]);
    expect(within(tabs).getByRole("link", { current: "page" })).toBe(link("Limits"));
  });
});

it("keeps the All view focused on existing projects when there are no sessions", () => {
  renderAt(
    <WorkSessionsList
      sessions={{ sessions: [], providers: [], max_sessions: 3 }}
      sessionsError={false}
      titles={new Map()}
      projects={[{ ...folder, dir: "/notes", created_at: "2026-12-01T00:00:00Z" }]}
      onRetry={vi.fn()}
    />,
  );
  expect(link("Notes").getAttribute("href")).toBe("/projects/notes");
  expect(screen.queryByText("No sessions yet")).toBeNull();
  fireEvent.click(button("Active 0"));
  expect(screen.getByText(/No active sessions/)).toBeTruthy();
  expect(link("new chat").getAttribute("href")).toBe("/new");
});

describe("CommandPalette", () => {
  const chats: PaletteChat[] = [
    { id: "1", to: chatPath, title: "Release notes", app: "chat", ...WORKING },
    {
      id: "2",
      to: "/work/holt-00000002/chat",
      title: "Release fix",
      app: "scout",
      ...WAITING,
    },
  ];

  function palette(overrides: Partial<ComponentProps<typeof CommandPalette>> = {}) {
    const onClose = vi.fn();
    renderAt(
      <CommandPalette
        open
        onClose={onClose}
        enabledApps={apps.enabledApps}
        showScout
        chats={chats}
        themeSwitch={themeSwitch}
        {...overrides}
      />,
    );
    return onClose;
  }

  const selected = () => screen.getByRole("option", { selected: true });
  function option(label: string, tag?: string) {
    const row = screen.getByText(label).closest<HTMLElement>('[role="option"]')!;
    if (tag) expect(within(row).getByText(tag)).toBeTruthy();
    return row;
  }

  it("filters app commands, System pages, and chats by title and owner", () => {
    const close = palette();
    expect(screen.getByRole("dialog", { name: "Search and commands" })).toBeTruthy();
    expect(button("Dark")).toBeTruthy();
    filter("apps applier");
    expect(option("Applier")).toBe(selected());
    filter("SYSTEM   lim");
    expect(option("Limits", "System")).toBe(selected());
    filter("release");
    expect(screen.getAllByRole("option")).toEqual([
      option("Release notes", "Chat"),
      option("Release fix", "Scout"),
    ]);
    filter("  sCoUt release ");
    expect(screen.getByRole("option")).toBe(option("Release fix", "Scout"));
    fireEvent.click(within(selected()).getByRole("button"));
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByTestId("pathname").textContent).toBe("/work/holt-00000002/chat");
  });

  it("omits disabled apps and searches beyond the initial eight chats", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({
      ...chats[0]!,
      id: String(i),
      title: `Task ${i + 1}`,
    }));
    palette({ showScout: false, enabledApps: [], chats: many });
    expect(screen.queryByRole("option", { name: /Scout|Applier/ })).toBeNull();
    expect(screen.getAllByRole("option", { name: /Task/ })).toHaveLength(8);
    expect(screen.queryByText("Task 9")).toBeNull();
    filter("task 9");
    expect(option("Task 9", "Chat")).toBe(selected());
  });

  it("wraps in both directions, resets selection on filtering and opens the selected page", () => {
    const close = palette();
    expect(selected()).toBe(option("New chat", "Chat"));
    press("ArrowUp");
    expect(selected()).toBe(option("Audit", "System"));
    press("ArrowDown");
    expect(selected()).toBe(option("New chat", "Chat"));
    press("ArrowDown");
    expect(selected()).toBe(option("All work & projects", "Chat"));
    press("ArrowDown");
    expect(selected()).toBe(option("Context", "Chat"));
    filter("system");
    expect(selected()).toBe(option("Cost", "System"));
    press("ArrowDown");
    press("Enter");
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByTestId("pathname").textContent).toBe("/usage/limits");
  });

  it("ignores Enter with no matches and still closes on Escape", () => {
    const close = palette();
    filter("does not exist");
    expect(screen.getByText("No matches.")).toBeTruthy();
    expect(screen.queryByRole("option")).toBeNull();
    press("ArrowDown");
    press("Enter");
    expect(close).not.toHaveBeenCalled();
    press("Escape");
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByTestId("pathname").textContent).toBe("/");
  });
});

describe("MobileBar", () => {
  function mobile(overrides: Partial<ComponentProps<typeof MobileBar>> = {}) {
    const phone = stubPhone();
    renderAt(
      <MobileBar
        {...apps}
        current="scout"
        chatSessions={sessions}
        themeSwitch={themeSwitch}
        {...overrides}
      />,
      "/picks",
    );
    return phone;
  }

  const primary = () => screen.getByRole("navigation", { name: "Primary" });
  const chat = () => screen.getByRole("button", { name: /^Chat/ });

  it("keeps the same primary apps and waiting badges in Scout", () => {
    mobile();
    expect(Array.from(primary().children).map((item) => item.textContent)).toEqual([
      "Chat2",
      "Scout3",
      "Inbox104",
      "Applier",
      "More",
    ]);
    expect(within(chat()).getByLabelText("2 waiting").dataset.waiting).toBe("true");
    const scout = within(primary()).getByRole("link", { current: "page" });
    expect(scout.getAttribute("href")).toBe("/picks");
    expect(within(scout).getByLabelText("3 waiting").dataset.waiting).toBe("true");
    expect(screen.getByLabelText("104 unhandled").closest("a")?.getAttribute("href")).toBe(
      "/inbox",
    );
    expect(link("Applier").getAttribute("href")).toBe("/applier");
  });

  it("keeps Chat, Inbox and More available without Scout or Applier", () => {
    mobile({
      current: "chat",
      showScout: false,
      enabledApps: [],
      chatSessions: [],
      chatWaiting: 0,
      inboxCount: 0,
    });
    expect(within(primary()).getByRole("link")).toBe(link("Inbox"));
    expect(button("Chat").classList.contains("active")).toBe(true);
    expect(button("More")).toBeTruthy();
    fireEvent.click(chat());
    expect(screen.getByText("No chats yet.")).toBeTruthy();
    fireEvent.click(link("New chat"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("pathname").textContent).toBe("/new");
  });

  it("toggles the Chat sheet and dismisses it on navigation", () => {
    mobile();
    fireEvent.click(chat());
    expect(chat().ariaExpanded).toBe("true");
    const sheet = within(screen.getByRole("dialog", { name: "Chats" }));
    expect(sheet.getByRole("link", { name: "New chat" }).getAttribute("href")).toBe("/new");
    expect(sheet.getByRole("link", { name: "All work & projects" }).getAttribute("href")).toBe(
      "/work",
    );
    expect(sheet.getByRole("link", { name: "Context" }).getAttribute("href")).toBe("/context");
    expect(sheet.getAllByRole("listitem")).toHaveLength(3);
    fireEvent.click(chat());
    expect(chat().ariaExpanded).toBe("false");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(chat());
    fireEvent.click(link("Review release,Working"));
    expect(screen.getByTestId("pathname").textContent).toBe(chatPath);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("replaces Chats with More, closes on Back, and opens a System page", () => {
    const { watchers } = mobile({ current: "system" });
    const more = button("More");
    expect(more.classList.contains("active")).toBe(true);
    fireEvent.click(chat());
    fireEvent.click(more);
    expect(chat().ariaExpanded).toBe("false");
    expect(more.ariaExpanded).toBe("true");
    const sheet = screen.getByRole("dialog", { name: "More apps and system" });
    expect(
      within(sheet)
        .getAllByRole("link")
        .map((item) => item.getAttribute("href")),
    ).toEqual(["/arena", ...systemPages.map(([, path]) => path)]);
    expect(within(sheet).getByRole("button", { name: "Dark" })).toBeTruthy();
    act(() => watchers.at(-1)?.onclose?.());
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(more);
    fireEvent.click(link("Activity"));
    expect(screen.getByTestId("pathname").textContent).toBe("/dashboard");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("hides while the keyboard is open and returns when it closes", () => {
    const { resizeTo } = mobile();
    const bar = primary();
    expect(bar.classList.contains("mobile-bar--away")).toBe(false);
    act(() => resizeTo(390, 480));
    expect(bar.classList.contains("mobile-bar--away")).toBe(true);
    act(() => resizeTo(390, 844));
    expect(bar.classList.contains("mobile-bar--away")).toBe(false);
  });
});
