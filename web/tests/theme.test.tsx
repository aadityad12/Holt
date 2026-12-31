// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { applyTheme, readStoredTheme, THEME_STORAGE_KEY, writeStoredTheme } from "../src/theme.js";

function createMockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();

  const mql = {
    get matches() {
      return matches;
    },
    media: "(prefers-color-scheme: dark)",
    onchange: null,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      if (typeof listener === "function") {
        listeners.add(listener as (event: MediaQueryListEvent) => void);
      }
    },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      if (typeof listener === "function") {
        listeners.delete(listener as (event: MediaQueryListEvent) => void);
      }
    },
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  } as unknown as MediaQueryList;

  return {
    matchMedia: vi.fn(() => mql),
    setMatches: (next: boolean) => {
      matches = next;
      const event = { matches: next, media: "(prefers-color-scheme: dark)" } as MediaQueryListEvent;
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
  };
}

describe("Theme persistence and OS prefers-color-scheme", () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete document.documentElement.dataset["theme"];
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps the browser chrome in sync with the shell background", () => {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    const style = document.createElement("style");
    style.textContent =
      ':root[data-theme="light"] { --bg: #ebefed } :root[data-theme="dark"] { --bg: #0f1514 }';
    document.head.append(meta, style);
    try {
      applyTheme("dark");
      expect(meta.content).toBe("#0f1514");
      applyTheme("light");
      expect(meta.content).toBe("#ebefed");
    } finally {
      meta.remove();
      style.remove();
    }
  });

  it("defaults to system and persists choices under holt.theme", () => {
    expect(readStoredTheme()).toBe("system");
    writeStoredTheme("dark");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(readStoredTheme()).toBe("dark");

    window.localStorage.setItem(THEME_STORAGE_KEY, "invalid-value");
    expect(readStoredTheme()).toBe("system");
  });

  it("follows OS prefers-color-scheme live when set to system", async () => {
    const media = createMockMatchMedia(false);
    vi.stubGlobal("matchMedia", media.matchMedia);

    render(
      <App
        initialEntries={["/usage"]}
        loadStatus={async () => ({
          version: "0.1.0",
          uptime_seconds: 10,
          database: { state: "ok", schema_version: 3 },
        })}
      />,
    );

    expect(document.documentElement.dataset["theme"]).toBe("light");
    expect(screen.getByRole("button", { name: "System" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    act(() => {
      media.setMatches(true);
    });
    expect(document.documentElement.dataset["theme"]).toBe("dark");

    act(() => {
      media.setMatches(false);
    });
    expect(document.documentElement.dataset["theme"]).toBe("light");

    // Switching explicitly to dark ignores OS light changes and persists to localStorage.
    fireEvent.click(screen.getByRole("button", { name: "Dark" }));
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(document.documentElement.dataset["theme"]).toBe("dark");

    act(() => {
      media.setMatches(false);
    });
    expect(document.documentElement.dataset["theme"]).toBe("dark");

    // Switching back to system resumes live OS tracking.
    fireEvent.click(screen.getByRole("button", { name: "System" }));
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
    expect(document.documentElement.dataset["theme"]).toBe("light");

    act(() => {
      media.setMatches(true);
    });
    expect(document.documentElement.dataset["theme"]).toBe("dark");
  });
});
