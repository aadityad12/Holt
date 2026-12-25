// @vitest-environment jsdom
import type { SessionDto } from "@holt/shared";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { PrimaryNav, type NavSession } from "../src/components/PrimaryNav.js";
import { activeSessionsFirstWaiting } from "../src/components/SessionRow.js";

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
    ).toEqual(["Work", "Dashboard", "Usage", "Arena", "History", "Audit"]);
    expect(within(sheet).getByRole("button", { name: "Dark" })).toBeTruthy();
    expect(document.activeElement?.textContent).toBe("Work");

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

  it("has the daily pages first, and a page behind More only while it is open", () => {
    renderNav("/", ["applier"]);
    // Work is there for a phone, where the chats are not.
    expect(inRail()).toEqual(["New chat", "Picks", "Inbox", "Applier", "Work"]);
    cleanup();
    renderNav("/usage/limits", ["applier"]);
    expect(inRail()).toEqual(["New chat", "Picks", "Inbox", "Applier", "Work", "Usage"]);
    expect(current()).toEqual(["Usage"]);
  });

  const CHATS: NavSession[] = [
    { id: "a", to: "/work/holt-00000001/chat", title: "First", state: "waiting" },
    { id: "b", to: "/work/holt-00000002/chat", title: "Second", state: "active" },
    { id: "c", to: "/work/holt-00000003/chat", title: "Third", state: "ended" },
  ];

  it("marks the current place once", () => {
    renderNav("/work/holt-00000002/chat", [], CHATS);
    expect(current()).toEqual(["Second, running"]);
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
    expect(document.activeElement?.textContent).toBe("Dashboard");
    key({ key: "ArrowUp" });
    key({ key: "ArrowUp" });
    expect(document.activeElement?.textContent).toBe("Audit");
    key({ key: "u" });
    expect(isOpen()).toBe(false);
    expect(current()).toEqual(["Usage"]);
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
