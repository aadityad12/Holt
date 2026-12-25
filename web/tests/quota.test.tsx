// @vitest-environment jsdom
/** The jobs Holt starts, on the Limits page, and what a job that waits says in its app. */
import type { QuotaResponse } from "@holt/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { InboxPage } from "../src/components/InboxPage.js";
import { QuotaPanel } from "../src/components/QuotaPanel.js";

const READINGS = "Claude Code: 5-hour 91% used (read 4 min ago), weekly reading too old to use";
const VIEW: QuotaResponse = {
  settings: { threshold_percent: 80, leftover: false, leftover_hours: 2 },
  apps: [
    {
      app: "applier",
      when_low: "wait",
      also: [],
      first: "orchard",
      others: ["quarry", "tide"],
      waiting: 3,
      next: null,
      held_until: 1_766_700_000,
    },
    {
      app: "inbox",
      when_low: "run",
      also: [],
      first: "orchard",
      others: [],
      waiting: 0,
      next: "orchard",
      held_until: null,
    },
  ],
  matches: 2,
  decisions: [
    {
      at: "2026-12-24T10:00:00.000Z",
      app: "applier",
      outcome: "wait",
      provider: null,
      reason: "all_over",
      readings: READINGS,
    },
    {
      at: "2026-12-24T09:00:00.000Z",
      app: "inbox",
      outcome: "start",
      provider: "orchard",
      reason: "no_reading",
      readings: "Claude Code: no 5-hour reading, no weekly reading",
    },
  ],
};

function serve(answers: Record<string, unknown>) {
  const sent: { route: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit = {}) => {
      const route = `${init.method ?? "GET"} ${path.split("?")[0]}`;
      if (typeof init.body === "string")
        sent.push({ route, body: JSON.parse(init.body) as unknown });
      return route in answers
        ? Response.json(answers[route])
        : Response.json({ error: "Unable to record audit entry." }, { status: 503 });
    }),
  );
  return sent;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows what waits, where the next job runs, and the last choices with their readings", async () => {
  serve({ "GET /api/usage/quota": VIEW });
  render(<QuotaPanel now={1} onUnauthorized={vi.fn()} />);
  const panel = await screen.findByRole("region", { name: "Jobs Holt starts" });
  expect(
    await within(panel).findByText(/^3 waiting for room, until .* at the latest$/),
  ).toBeTruthy();
  expect(within(panel).getByText("None waiting. The next one uses orchard")).toBeTruthy();
  expect(within(panel).getByText("2 waiting for quota that is left over")).toBeTruthy();
  expect(
    within(panel).getByText("A role in Prepare all waits: every subscription it may use is full."),
  ).toBeTruthy();
  expect(
    within(panel).getByText(
      "An Inbox summary started on orchard: no recent reading, so none was used.",
    ),
  ).toBeTruthy();
  expect(within(panel).getByText(new RegExp("91% used .read 4 min ago."))).toBeTruthy();
});

it("saves the rules, with the other providers in the order they were ticked", async () => {
  const sent = serve({
    "GET /api/usage/quota": VIEW,
    "PUT /api/usage/quota": VIEW,
    "PUT /api/usage/quota/apps": VIEW,
  });
  render(<QuotaPanel now={1} onUnauthorized={vi.fn()} />);
  const leftover = await screen.findByLabelText<HTMLInputElement>("Use quota up in those hours");
  expect(leftover.checked).toBe(false);
  fireEvent.click(leftover);
  fireEvent.change(screen.getByLabelText("Full at % used"), { target: { value: "70" } });
  fireEvent.submit(leftover.closest("form")!);
  await screen.findByText("Saved.");

  const applier = screen.getByRole("region", { name: "Applier, Prepare all" });
  fireEvent.click(within(applier).getByLabelText("tide"));
  fireEvent.click(within(applier).getByLabelText("quarry"));
  expect(within(applier).getByLabelText("quarry (choice 3)")).toBeTruthy();
  fireEvent.submit(within(applier).getByLabelText("When all are full").closest("form")!);
  await within(applier).findByText("Saved.");
  // An app with one provider has nothing to choose from.
  const inbox = screen.getByRole("region", { name: "Inbox summaries" });
  expect(within(inbox).queryByRole("checkbox")).toBeNull();
  expect(sent).toEqual([
    {
      route: "PUT /api/usage/quota",
      body: { threshold_percent: 70, leftover: true, leftover_hours: 2 },
    },
    {
      route: "PUT /api/usage/quota/apps",
      body: { app: "applier", when_low: "wait", also: ["tide", "quarry"] },
    },
  ]);
});

it("says when a rule was not saved", async () => {
  serve({ "GET /api/usage/quota": VIEW });
  render(<QuotaPanel now={1} onUnauthorized={vi.fn()} />);
  const low = await screen.findByLabelText("When it is full");
  fireEvent.submit(low.closest("form")!);
  expect((await screen.findByRole("alert")).textContent).toBe("Unable to record audit entry.");
});

it("tells in Inbox that a summary waits for room", async () => {
  const item = {
    id: "inb_0a1b2c3d4e5f0a1b2c3d4e5f",
    text: "Tide clock",
    note: "",
    url: null,
    status: "new",
    created_at: "2026-12-24T10:00:00.000Z",
    updated_at: "2026-12-24T10:00:00.000Z",
    summary_status: "pending",
    summary_title: null,
    summary_text: null,
    suggested_action: null,
    summary_error: null,
    chat_session_id: null,
    archived_at: null,
  };
  const counts = { new: 1, kept: 0, done: 0, archived: 0 };
  serve({
    "GET /api/inbox": { items: [item], counts, summarizer_available: true, held: [item.id] },
  });
  render(
    <MemoryRouter>
      <InboxPage onUnauthorized={vi.fn()} />
    </MemoryRouter>,
  );
  await waitFor(() =>
    expect(screen.getByText("Summary waits for room in your subscription")).toBeTruthy(),
  );
  expect(screen.queryByText("Summarizing…")).toBeNull();
});
