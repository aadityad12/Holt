// @vitest-environment jsdom
import type { SessionDto } from "@holt/shared";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { PrimaryNav } from "../src/components/PrimaryNav.js";
import { activeSessionsFirstWaiting } from "../src/components/SessionRow.js";

function renderNav(path: string, apps: readonly string[] = []): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <PrimaryNav apps={apps} sessions={[]} themeSwitch={<button type="button">Dark</button>} />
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
    ).toEqual(["Usage", "Arena", "History", "Audit"]);
    expect(within(sheet).getByRole("button", { name: "Dark" })).toBeTruthy();
    expect(document.activeElement?.textContent).toBe("Usage");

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
    expect(more().className).toContain("active");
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
