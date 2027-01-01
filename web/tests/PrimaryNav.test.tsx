// @vitest-environment jsdom
import type { SessionDto } from "@holt/shared";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrimaryNav, type NavSession } from "../src/components/PrimaryNav.js";
import { activeSessionsFirstWaiting } from "../src/components/SessionRow.js";
import { stubPhone } from "./fixtures/phone.js";

function renderNav(
  path: string,
  apps: readonly string[] = [],
  sessions: readonly NavSession[] = [],
): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <PrimaryNav
        apps={apps}
        sessions={sessions}
        themeSwitch={<button type="button">Dark</button>}
      />
    </MemoryRouter>,
  );
}

const more = (): HTMLElement => screen.getByRole("button", { name: "More" });

const WAITING = { state: "waiting", label: "Needs approval", kind: "warn" } as const;
const WORKING = { state: "working", label: "Working", kind: "busy" } as const;
const ENDED = { state: "ended", label: "Ended", kind: "ended" } as const;

describe("PrimaryNav", () => {
  afterEach(cleanup);

  it("opens the other pages and the theme from More, and closes on Escape or a page change", () => {
    renderNav("/");
    expect(screen.queryByRole("group", { name: "More pages" })).toBeNull();
    fireEvent.click(more());
    const sheet = screen.getByRole("group", { name: "More pages" });
    expect(
      within(sheet)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Dashboard", "Arena", "History", "Audit"]);
    expect(within(sheet).getByRole("button", { name: "Dark" })).toBeTruthy();
    expect(document.activeElement?.textContent).toBe("Dashboard");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "More pages" })).toBeNull();
    expect(document.activeElement).toBe(more());

    fireEvent.click(more());
    fireEvent.click(
      within(screen.getByRole("group", { name: "More pages" })).getByRole("link", {
        name: "History",
      }),
    );
    expect(screen.queryByRole("group", { name: "More pages" })).toBeNull();
    expect(more().className).toContain("active");
  });

  it("puts Picks behind More when there can be none", () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <PrimaryNav apps={[]} sessions={[]} picks={false} themeSwitch={null} />
      </MemoryRouter>,
    );
    fireEvent.click(more());
    const sheet = screen.getByRole("group", { name: "More pages" });
    expect(within(sheet).getByRole("link", { name: "Picks" })).toBeTruthy();
  });

  it("marks Usage as current on the Evaluations page", () => {
    renderNav("/evaluations");
    expect(screen.getByRole("link", { name: "Usage" }).className).toContain("active");
  });

  it("lists Applier only when the server has it", () => {
    renderNav("/");
    expect(screen.queryByRole("link", { name: "Applier" })).toBeNull();
    cleanup();
    renderNav("/applier/context", ["applier"]);
    expect(screen.getByRole("link", { name: "Applier" }).className).toContain("active");
    expect(more().className).not.toContain("active");
  });

  const inRail = () =>
    within(screen.getByRole("navigation", { name: "Primary" }))
      .getAllByRole("link")
      .map((link) => link.textContent);
  const current = () =>
    [...document.querySelectorAll('[aria-current="page"]')].map((link) => link.textContent);

  const DAILY = ["New chat", "Work", "Usage", "Picks", "Inbox", "Applier"];

  it("has New chat, Work and Usage first, and a page behind More only while it is open", () => {
    renderNav("/", ["applier"]);
    expect(inRail()).toEqual(DAILY);
    cleanup();
    renderNav("/history", ["applier"]);
    expect(inRail()).toEqual([...DAILY, "History"]);
    expect(current()).toEqual(["History"]);
  });

  it("counts the active chats on Work", () => {
    renderNav("/", [], CHATS);
    expect(screen.getByRole("link", { name: /^Work/ }).textContent).toBe("Work2");
  });

  const CHATS: NavSession[] = [
    { id: "a", to: "/work/holt-00000001/chat", title: "First", ...WAITING },
    { id: "b", to: "/work/holt-00000002/chat", title: "Second", ...WORKING },
    { id: "c", to: "/work/holt-00000003/chat", title: "Third", ...ENDED },
  ];

  it("marks the current place once", () => {
    renderNav("/work/holt-00000002/chat", [], CHATS);
    expect(current()).toEqual(["Second, Working"]);
    cleanup();
    // Too old to be listed: Work is where it is.
    renderNav("/work/holt-0000000f/chat", [], CHATS);
    expect(current()).toHaveLength(1);
    expect(current()[0]).toContain("Work");
  });

  it("says over the chats how many wait for the owner", () => {
    renderNav("/", [], CHATS);
    expect(screen.getByRole("link", { name: "1 waiting for you" }).getAttribute("href")).toBe(
      "/work",
    );
    cleanup();
    renderNav("/", [], CHATS.slice(1));
    expect(screen.queryByText(/waiting for you/)).toBeNull();
  });

  const search = () => screen.getByRole("searchbox", { name: "Search chats" });
  const type = (value: string) => fireEvent.change(search(), { target: { value } });
  const listed = () =>
    [...document.querySelectorAll(".nav-session-title")].map((title) => title.textContent);

  it("searches the chats by title, and empties the search on Escape or its button", () => {
    renderNav("/", [], CHATS);
    type("  IR ");
    expect(listed()).toEqual(["First", "Third"]);
    type("ird th");
    expect(listed()).toEqual(["Third"]);
    type("nothing");
    expect(listed()).toEqual([]);
    expect(screen.getByRole("status").textContent).toBe("No matching chats.");
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(listed()).toHaveLength(3);
    expect(screen.getByRole("status").textContent).toBe("");

    type("sec");
    fireEvent.click(screen.getByRole("button", { name: "Clear chat search" }));
    expect(listed()).toHaveLength(3);
    expect(document.activeElement).toBe(search());
    expect(screen.queryByRole("button", { name: "Clear chat search" })).toBeNull();
  });

  it("has no search when there is no chat", () => {
    renderNav("/");
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("opens More with Ctrl+K, moves with the arrows and opens a page by its first letter", () => {
    renderNav("/");
    const key = (init: KeyboardEventInit) => fireEvent.keyDown(document.activeElement!, init);
    const isOpen = () => screen.queryByRole("group", { name: "More pages" }) !== null;
    key({ key: "k" });
    key({ key: "k", ctrlKey: true, shiftKey: true });
    expect(isOpen()).toBe(false);
    expect(key({ key: "k", ctrlKey: true }), "the browser's own search bar stays shut").toBe(false);
    expect(isOpen()).toBe(true);
    key({ key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("Arena");
    key({ key: "ArrowUp" });
    key({ key: "ArrowUp" });
    expect(document.activeElement?.textContent).toBe("Audit");
    key({ key: "h" });
    expect(isOpen()).toBe(false);
    expect(current()).toEqual(["History"]);
  });

  it.each(["Work", "Usage"])("keeps the Ctrl+K shortcut for %s", (label) => {
    renderNav("/");
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    fireEvent.keyDown(document.activeElement!, { key: label[0]!.toLowerCase() });
    expect(current()).toEqual([label]);
  });

  it("leaves Ctrl+K to a terminal", () => {
    renderNav("/");
    const terminal = document.createElement("div");
    terminal.className = "terminal";
    document.body.append(terminal);
    fireEvent.keyDown(terminal, { key: "k", ctrlKey: true });
    expect(screen.queryByRole("group", { name: "More pages" })).toBeNull();
    terminal.remove();
  });
});

describe("PrimaryNav on a phone", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const CHATS: NavSession[] = [
    { id: "a", to: "/work/holt-00000001/chat", title: "First", ...WAITING },
    { id: "b", to: "/work/holt-00000002/chat", title: "Second", ...WORKING },
    { id: "c", to: "/work/holt-00000003/chat", title: "Third", ...ENDED },
  ];
  const PAUSED: NavSession = {
    id: "d",
    to: "/work/holt-00000004/chat",
    title: "Fourth",
    state: "paused",
    label: "Paused",
    kind: "warn",
  };
  const chats = () => screen.getByRole("button", { name: /^Chats/ });
  const sheet = () => screen.queryByRole("group", { name: "Chats" });

  it("lists the chats in a sheet over the page, and the way to all of them", () => {
    stubPhone();
    renderNav("/picks", ["applier"], CHATS);
    expect(sheet()).toBeNull();
    expect(chats().textContent).toContain("2");
    fireEvent.click(chats());
    const links = within(sheet()!).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Work and projects", "/work"],
      ["FirstNeeds approval", CHATS[0]!.to],
      ["SecondWorking", CHATS[1]!.to],
      ["Third", CHATS[2]!.to],
    ]);
    fireEvent.click(links[2]!);
    expect(sheet()).toBeNull();
    expect(chats().className).toContain("active");

    // The open chat leads nowhere new, but is still a choice made.
    fireEvent.click(chats());
    fireEvent.click(within(sheet()!).getByRole("link", { name: /Second/ }));
    expect(sheet()).toBeNull();
  });

  it("says of a paused chat that it is paused, and counts it with those that wait", () => {
    stubPhone();
    renderNav("/picks", [], [PAUSED]);
    expect(within(chats()).getByLabelText("1 active, 1 waiting for you")).toBeTruthy();
    fireEvent.click(chats());
    expect(within(sheet()!).getByRole("link", { name: /Fourth/ }).textContent).toBe("FourthPaused");
  });

  it("searches in the sheet without opening the keyboard first, and forgets it on close", () => {
    const { resizeTo } = stubPhone();
    renderNav("/picks", [], CHATS);
    fireEvent.click(chats());
    const field = () => within(sheet()!).getByRole("searchbox", { name: "Search chats" });
    // The way to Work, not the field: that would raise the keyboard.
    expect(document.activeElement?.textContent).toBe("Work and projects");

    act(() => field().focus());
    act(() => resizeTo(390, 520));
    expect(sheet()!.className).toContain("nav-more--typing");
    fireEvent.change(field(), { target: { value: "third" } });
    expect(
      within(sheet()!)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Work and projects", "Third"]);

    // The first Escape empties the field, the next one closes the sheet.
    fireEvent.keyDown(field(), { key: "Escape" });
    expect((field() as HTMLInputElement).value).toBe("");
    fireEvent.change(field(), { target: { value: "third" } });
    fireEvent.keyDown(field(), { key: "Escape" });
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(chats());
    fireEvent.click(chats());
    expect((field() as HTMLInputElement).value).toBe("");
  });

  it("keeps the tabs of the bar, with Usage behind More", () => {
    stubPhone();
    renderNav("/new", ["applier"]);
    const rail = screen.getByRole("navigation", { name: "Primary" });
    expect([...rail.querySelectorAll(".nav-item")].map((item) => item.textContent)).toEqual([
      "New chat",
      "Picks",
      "Inbox",
      "Applier",
      "Chats",
      expect.stringMatching(/^More/),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("link", { name: "Usage" })).toBeTruthy();
  });

  it("does not repeat Work behind More, and says when there is no chat", () => {
    stubPhone();
    renderNav("/picks");
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.queryByRole("link", { name: "Work" })).toBeNull();
    fireEvent.click(chats());
    expect(screen.queryByRole("group", { name: "More pages" })).toBeNull();
    expect(within(sheet()!).getByText("No chats yet.")).toBeTruthy();
  });

  it("closes the sheet on the back gesture, and leaves none waiting for it after", () => {
    const { watchers } = stubPhone();
    renderNav("/picks", [], CHATS);
    fireEvent.click(chats());
    expect(watchers).toHaveLength(1);
    act(() => watchers[0]!.onclose?.());
    expect(sheet()).toBeNull();
    expect(watchers[0]!.destroy).toHaveBeenCalled();
  });

  it("makes room for the keyboard, and is back after it", () => {
    const { resizeTo } = stubPhone();
    renderNav("/picks");
    const rail = screen.getByRole("navigation", { name: "Primary" });
    // An address bar that comes back is no keyboard.
    act(() => resizeTo(390, 780));
    expect(rail.className).toBe("nav-rail");
    act(() => resizeTo(390, 520));
    expect(rail.className).toContain("nav-rail--away");
    act(() => resizeTo(390, 844));
    expect(rail.className).toBe("nav-rail");
    // Turned on its side it is lower, with no keyboard.
    act(() => resizeTo(600, 390));
    expect(rail.className).toBe("nav-rail");
  });
});

describe("activeSessionsFirstWaiting", () => {
  it("drops ended sessions and puts those that need the owner first", () => {
    const session = (id: string, status: SessionDto["status"]) => ({ id, status }) as SessionDto;
    const sorted = activeSessionsFirstWaiting([
      session("running", "running"),
      session("ended", "ended"),
      session("waiting", "waiting"),
      session("unopened", "pending_attach"),
    ]);
    expect(sorted.map(({ id }) => id)).toEqual(["waiting", "unopened", "running"]);
  });
});
