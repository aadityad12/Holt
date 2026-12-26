// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewChatPage } from "../src/components/NewChatPage.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show(coarse: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: coarse && query === "(pointer: coarse)",
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  render(
    <MemoryRouter>
      <NewChatPage
        catalog={null}
        onPreference={() => {}}
        onStarted={() => Promise.resolve()}
        onUnauthorized={() => {}}
      />
    </MemoryRouter>,
  );
  return screen.getByRole("textbox", { name: "Message" });
}

describe("new chat composer", () => {
  it("tells a keyboard user what Enter does", () => {
    const message = show(false);
    const hint = screen.getByText("Enter to send · Shift+Enter for a new line");
    expect(message.getAttribute("aria-describedby")).toBe(hint.id);
  });

  it("gives no keyboard hint by touch, where Enter is a new line", () => {
    const message = show(true);
    expect(screen.queryByText(/Enter to send/)).toBeNull();
    expect(message.hasAttribute("aria-describedby")).toBe(false);
  });
});
