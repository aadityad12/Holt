// @vitest-environment jsdom
import type { SessionDto, SessionsResponse } from "@holt/shared";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";

const session = (id: string, status: SessionDto["status"]) =>
  ({ id, key: null, provider: "claude", status }) as SessionDto;

function show(sessions: SessionDto[]): void {
  const response: SessionsResponse = { max_sessions: 8, providers: [], sessions };
  render(<App initialEntries={["/dashboard"]} loadSessions={async () => response} />);
}

const working = () => screen.getByRole("region", { name: /Working now/ });
const toggle = () => within(working()).getByRole("button", { name: /Working now/ });
const rows = () => working().querySelectorAll(".session-row").length;

describe("Dashboard Working now", () => {
  afterEach(cleanup);

  it("starts open and keeps only waiting sessions when collapsed", async () => {
    show([session("a", "running"), session("b", "waiting"), session("c", "running")]);
    await screen.findByRole("heading", { name: /Working now/ });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(rows()).toBe(3);
    expect(within(working()).getByText("1 waiting for you")).toBeTruthy();
    expect(within(working()).getByRole("link", { name: "Open Work" }).getAttribute("href")).toBe(
      "/work",
    );

    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toBe(1);

    fireEvent.click(toggle());
    expect(rows()).toBe(3);
  });

  it("does not offer to hide a list made up entirely of waiting sessions", async () => {
    show([session("a", "waiting")]);
    await screen.findByRole("heading", { name: /Working now/ });
    expect(within(working()).queryByRole("button", { name: /Working now/ })).toBeNull();
    expect(rows()).toBe(1);
  });

  it("hides the whole list when nothing waits", async () => {
    show([session("a", "running")]);
    await screen.findByRole("heading", { name: /Working now/ });
    expect(within(working()).queryByText(/waiting for you/)).toBeNull();
    fireEvent.click(toggle());
    expect(rows()).toBe(0);
    expect(document.getElementById("working-list")!.hidden).toBe(true);
  });
});
