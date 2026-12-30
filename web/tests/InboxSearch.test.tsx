// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { InboxPage } from "../src/components/InboxPage.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function entry(id: string, status: string, fields: Record<string, unknown>) {
  return {
    id: `inb_${[...id]
      .map((c) => c.charCodeAt(0).toString(16))
      .join("")
      .padEnd(24, "0")
      .slice(0, 24)}`,
    text: id,
    note: "",
    url: null,
    status,
    summary_status: "failed",
    summary_title: null,
    summary_text: null,
    summary_error: null,
    suggested_action: null,
    chat_session_id: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    archived_at: null,
    ...fields,
  };
}

const items = [
  entry("alpha", "new", { note: "from the Newsletter" }),
  entry("beta", "kept", { url: "https://example.org/needle" }),
  entry("gamma", "done", {
    summary_status: "ready",
    summary_title: "Gamma title",
    summary_text: "About a needle.",
  }),
];
const counts = { new: 1, kept: 1, done: 1, archived: 0 };

async function open() {
  const onCountChange = vi.fn();
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    const body =
      init?.method === "POST"
        ? { item: entry("delta", "new", {}), counts: { ...counts, new: 2 } }
        : { items, counts, summarizer_available: true };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  render(
    <MemoryRouter>
      <InboxPage onUnauthorized={() => undefined} onCountChange={onCountChange} />
    </MemoryRouter>,
  );
  await screen.findByText("alpha");
  fireEvent.click(screen.getByRole("button", { name: "Search Inbox" }));
  return { onCountChange, input: screen.getByRole("searchbox") };
}

const tab = (name: RegExp) => screen.getByRole("tab", { name });
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

it("searches every tab and counts the matches without changing the badge", async () => {
  const { input, onCountChange } = await open();
  expect(document.activeElement).toBe(input);

  type(input, " NEEDLE ");
  expect(tab(/^Inbox/).textContent).toBe("Inbox 0");
  expect(tab(/^Kept/).textContent).toBe("Kept 1");
  expect(tab(/^Done/).textContent).toBe("Done 1");
  expect(screen.getByText("No matches in Inbox. Try a tab with matches.")).toBeTruthy();
  fireEvent.click(tab(/^Done/));
  expect(screen.getByText("Gamma title")).toBeTruthy();

  type(input, "newsletter");
  expect(tab(/^Inbox/).textContent).toBe("Inbox 1");

  type(input, "nowhere");
  expect(screen.getByText("No saved items match your search.")).toBeTruthy();
  expect(onCountChange.mock.calls.every(([count]) => count === 1)).toBe(true);
});

it("clears with the button and closes with Escape", async () => {
  const { input } = await open();
  type(input, "needle");
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect((input as HTMLInputElement).value).toBe("");
  expect(screen.getByText("alpha")).toBeTruthy();

  type(input, "needle");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.getByText("alpha")).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Search Inbox" }));
});

it("drops the search once an item is saved", async () => {
  const { input } = await open();
  type(input, "needle");
  fireEvent.change(screen.getByLabelText("Text or link"), { target: { value: "delta" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("delta")).toBeTruthy();
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(tab(/^Inbox/).textContent).toBe("Inbox 2");
});

it("offers Open in Applier and inline note editing on expanded items", async () => {
  await open();
  fireEvent.click(screen.getByRole("button", { name: "alpha" }));
  expect(screen.getByRole("link", { name: "Open in Applier" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Edit note" })).toBeTruthy();
});
