// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunsResponse, ScoutSummaryResponse, WorkflowRun } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiResponseError, postRunAgain, UnauthorizedError } from "../src/api.js";
import {
  DashboardHeader,
  evaluateRunAgainLimits,
  pacificMidnightUtcMs,
} from "../src/components/DashboardHeader.js";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** 12:00 Pacific on 2026-12-03. Pacific midnight was 08:00 UTC. */
const NOW = Date.parse("2026-12-03T20:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

function makeScout(overrides: Partial<ScoutSummaryResponse> = {}): ScoutSummaryResponse {
  return {
    generated_at: ago(12 * MINUTE),
    to_do: 0,
    note: "",
    login: "owner",
    inbox: [],
    in_flight: [],
    limits: { featured: 3, summary: 200 },
    run_again: { daily_cap: 1, cooldown_minutes: 60 },
    portfolio: { merged_prs: 0, open_prs: 0, projects_with_merged_pr: 0, total_projects: 0 },
    log: { actions: [], runs: [] },
    sync: { last_ok_at: ago(MINUTE), last_error: null, commit: "abc", schema: "ok" },
    ...overrides,
  };
}

function nightly(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 1,
    workflow: "nightly",
    status: "completed",
    conclusion: "success",
    html_url: "https://github.com/o/r/actions/runs/1",
    created_at: ago(3 * HOUR),
    updated_at: ago(3 * HOUR),
    display_title: "nightly",
    event: "workflow_dispatch",
    ...overrides,
  };
}

function makeRuns(
  runs: WorkflowRun[] = [],
  dispatch: RunsResponse["nightly_dispatch"] = null,
): RunsResponse {
  return {
    workflows: { act: [], nightly: runs, track: [] },
    runs,
    polled_at: ago(MINUTE),
    poll_interval_seconds: 60,
    last_error: null,
    nightly_dispatch: dispatch,
  };
}

const items = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ key: `o/r#${i}`, slug: `o__r__${i}` }));

function show(
  props: Partial<Parameters<typeof DashboardHeader>[0]> = {},
): ReturnType<typeof render> {
  return render(
    <DashboardHeader
      scout={makeScout()}
      runs={makeRuns()}
      onRunAgain={async () => {}}
      now={NOW}
      {...props}
    />,
  );
}

const button = () => screen.getByRole("button", { name: /Run again|Running\.\.\./ });
const isDisabled = () => (button() as HTMLButtonElement).disabled;
const card = (title: string) =>
  screen.getByRole("heading", { name: title }).parentElement as HTMLElement;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DashboardHeader contents", () => {
  it("counts what needs the owner: 2 waiting, 1 ready, 1 pairing, 3 briefings", () => {
    const group = (id: string, n: number) => ({ id, label: id, items: items(n) });
    show({
      scout: makeScout({
        to_do: 7,
        inbox: [group("waiting", 2), group("ready", 1), group("pairing", 1), group("briefings", 3)],
      }),
    });
    expect(screen.getByTestId("needs-you-total").textContent).toBe("7");
    const rows = within(card("Needs you"))
      .getAllByRole("listitem")
      .map((row) => row.textContent);
    expect(rows).toEqual(["2 waiting", "1 ready", "1 pairing", "3 briefings"]);
  });

  it("shows the contribution stats", () => {
    show({
      scout: makeScout({
        portfolio: { merged_prs: 14, open_prs: 3, projects_with_merged_pr: 6, total_projects: 9 },
      }),
    });
    const values = within(card("Contribution stats"))
      .getAllByRole("definition")
      .map((value) => value.textContent);
    expect(values).toEqual(["14", "3", "6"]);
  });

  it("shows dashes, not zeros, before anything has loaded", () => {
    show({ scout: null, runs: null });
    expect(screen.getByTestId("needs-you-total").textContent).toBe("—");
    expect(screen.getByText("No scout data synced yet")).toBeTruthy();
    expect(screen.getByText("No scan recorded yet")).toBeTruthy();
    expect(screen.getAllByText("Checking workflow runs…")).toHaveLength(2);
    expect(isDisabled()).toBe(true);
  });

  it("shows the newest scan in local time with Pacific time in a tooltip", () => {
    const at = "2026-12-03T05:30:00+00:00";
    show({
      scout: makeScout({
        log: { actions: [], runs: [{ at, raw: 120, eligible: 14, candidates: 5 }] },
      }),
    });
    const time = card("Last run").querySelector(`time[datetime="${at}"]`)!;
    expect(time.textContent).toBe(
      new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
        new Date(at),
      ),
    );
    expect(time.getAttribute("title")).toMatch(/^Pacific: Dec 2, 2026.*9:30\sPM PST$/);
    expect(screen.getByText("raw: 120 · eligible: 14 · candidates: 5")).toBeTruthy();
  });

  it("shows a scan time it cannot read as it is, and ignores odd records", () => {
    show({ scout: makeScout({ log: { actions: [], runs: [{ at: "last night" }] } }) });
    expect(screen.getByText("last night")).toBeTruthy();
    cleanup();
    show({ scout: makeScout({ log: { actions: [], runs: ["text"] } }) });
    expect(screen.getByText("No scan recorded yet")).toBeTruthy();
  });

  it.each([
    ["queued", null, "queued"],
    ["in_progress", null, "running"],
    ["completed", "success", "done"],
    ["completed", "failure", "failed"],
  ])("shows a %s run (%s) as %s, with a link", (status, conclusion, label) => {
    show({ runs: makeRuns([nightly({ status, conclusion })]) });
    expect(within(card("Last run")).getByText(label)).toBeTruthy();
    const link = screen.getByRole("link", { name: "View run" });
    expect(link.getAttribute("href")).toBe("https://github.com/o/r/actions/runs/1");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer nofollow");
  });

  it.each([
    "https://evil.example/x",
    "javascript:alert(1)",
    "not a url",
    "http://github.com/o/r",
    "https://github.com:8443/o/r",
    "https://someone@github.com/o/r",
    "https://:secret@github.com/o/r",
  ])("does not link to %s", (url) => {
    show({ runs: makeRuns([nightly({ html_url: url })]) });
    expect(screen.queryByRole("link", { name: "View run" })).toBeNull();
  });

  it.each([
    [30_000, "scout data from just now"],
    [12 * MINUTE, "scout data from 12 minutes ago"],
    [HOUR, "scout data from 1 hour ago"],
    [72 * HOUR, "scout data from 3 days ago"],
  ])("says how old the data is (%d ms)", (age, text) => {
    show({ scout: makeScout({ generated_at: ago(age) }) });
    expect(screen.getByText(text)).toBeTruthy();
  });

  it("warns about data older than 36 hours, and not about younger data", () => {
    show({ scout: makeScout({ generated_at: ago(37 * HOUR) }) });
    expect(screen.getByText("Scout data is stale (older than 36 hours).")).toBeTruthy();
    cleanup();
    show({ scout: makeScout({ generated_at: ago(35 * HOUR) }) });
    expect(screen.queryByText(/stale/)).toBeNull();
  });

  it("warns when the last sync failed", () => {
    const scout = makeScout();
    show({ scout: { ...scout, sync: { ...scout.sync, last_error: "git fetch failed" } } });
    expect(screen.getByText("Sync error: git fetch failed")).toBeTruthy();
  });

  it("drops a refusal after a day, unless Holt's latest dispatch is that run", () => {
    const old = nightly({
      id: 7,
      conclusion: "failure",
      created_at: ago(25 * HOUR),
      refusal_reason: "Daily limit reached.",
    });
    const dispatch = (runId: number): RunsResponse["nightly_dispatch"] => ({
      id: 1,
      dispatched_at: ago(25 * HOUR),
      run_id: runId,
      run_url: null,
      status: "failed",
      finished_at: ago(HOUR),
      error: null,
    });
    show({ runs: makeRuns([old]) });
    expect(screen.queryByText(/Refused:/)).toBeNull();
    cleanup();
    show({ runs: makeRuns([old], dispatch(8)) });
    expect(screen.queryByText(/Refused:/)).toBeNull();
    cleanup();
    show({ runs: makeRuns([old], dispatch(7)) });
    expect(screen.getByText("Refused: Daily limit reached.")).toBeTruthy();
    cleanup();
    show({ runs: makeRuns([{ ...old, created_at: ago(24 * HOUR) }]) });
    expect(screen.getByText("Refused: Daily limit reached.")).toBeTruthy();
  });

  it("shows why the gate refused the newest manual run", () => {
    const refused = nightly({
      id: 2,
      conclusion: "failure",
      created_at: ago(HOUR),
      refusal_reason: "Daily limit reached: 1 extra run per Pacific day, 1 used.",
    });
    const scheduled = nightly({ id: 3, event: "schedule", created_at: ago(MINUTE) });
    show({ runs: makeRuns([scheduled, refused]) });
    expect(
      screen.getByText("Refused: Daily limit reached: 1 extra run per Pacific day, 1 used."),
    ).toBeTruthy();
    cleanup();
    // A newer manual run replaces it.
    show({ runs: makeRuns([nightly({ id: 4, created_at: ago(MINUTE) }), refused]) });
    expect(screen.queryByText(/Refused:/)).toBeNull();
    cleanup();
    show({ runs: makeRuns([nightly({ conclusion: "failure" })]) });
    expect(screen.queryByText(/Refused:/)).toBeNull();
  });
});

describe("Run again pre-check", () => {
  it("disables the button and names the cap after one manual run today", () => {
    show({ runs: makeRuns([nightly()]) });
    expect(isDisabled()).toBe(true);
    expect(screen.getByText("Daily cap reached: 1 of 1 extra per Pacific day used.")).toBeTruthy();
  });

  it("does not count scheduled runs, or runs before Pacific midnight", () => {
    show({
      runs: makeRuns([
        nightly({ event: "schedule" }),
        nightly({ id: 2, created_at: "2026-12-03T07:59:59Z", updated_at: ago(4 * HOUR) }),
      ]),
    });
    expect(isDisabled()).toBe(false);
  });

  it("takes the cap and the cooldown from the scout data, with defaults without them", () => {
    const runs = makeRuns([nightly()]);
    expect(
      evaluateRunAgainLimits({
        now: NOW,
        runs,
        scout: makeScout({ run_again: { daily_cap: 2, cooldown_minutes: 240 } }),
      }),
    ).toMatchObject({ cap: 2, used: 1, cooldownMinutes: 240, disabled: true });
    const scout = makeScout();
    delete scout.run_again;
    expect(evaluateRunAgainLimits({ now: NOW, runs, scout })).toMatchObject({
      cap: 1,
      cooldownMinutes: 60,
    });
  });

  it.each([
    [
      "a scheduled run",
      makeRuns([nightly({ event: "schedule", updated_at: ago(59 * MINUTE) })]),
      [],
    ],
    ["a scan record", makeRuns(), [{ at: ago(59 * MINUTE) }]],
    [
      "a run with no end time",
      makeRuns([nightly({ event: "schedule", created_at: ago(59 * MINUTE), updated_at: null })]),
      [],
    ],
  ])("names the cooldown 59 minutes after a routine start (%s)", (_label, runs, log) => {
    show({ runs, scout: makeScout({ log: { actions: [], runs: log } }) });
    expect(isDisabled()).toBe(true);
    expect(screen.getByText("Cooldown: 1 minute left of 60 after a routine start.")).toBeTruthy();
  });

  it("enables the button 61 minutes after a routine start, and after a failed run", () => {
    show({
      runs: makeRuns([
        nightly({ event: "schedule", updated_at: ago(61 * MINUTE) }),
        nightly({
          id: 2,
          event: "schedule",
          conclusion: "failure",
          updated_at: ago(MINUTE),
          routine_started_at: null,
        }),
      ]),
    });
    expect(isDisabled()).toBe(false);
  });

  const refusedToday = (overrides: Partial<WorkflowRun> = {}): WorkflowRun =>
    nightly({
      conclusion: "failure",
      created_at: ago(2 * HOUR),
      updated_at: ago(MINUTE),
      refusal_reason: "Wait until later.",
      ...overrides,
    });

  it("leaves Run again enabled after a manual run the gate refused today", () => {
    show({ runs: makeRuns([refusedToday()]) });
    expect(isDisabled()).toBe(false);
  });

  it("does not count a refused run toward the cap", () => {
    const limits = evaluateRunAgainLimits({
      now: NOW,
      runs: makeRuns([refusedToday(), nightly({ id: 2 })]),
      scout: makeScout({ run_again: { daily_cap: 2, cooldown_minutes: 60 } }),
    });
    expect(limits).toMatchObject({ used: 1, disabled: false });
  });

  it.each([
    ["a later step failed", { conclusion: "failure", updated_at: ago(MINUTE) }],
    ["the run succeeded much later", { updated_at: ago(MINUTE) }],
  ])("counts the cooldown from the routine step when %s", (_label, overrides) => {
    const limitsAt = (startedAgo: number) =>
      evaluateRunAgainLimits({
        now: NOW,
        runs: makeRuns([
          nightly({ event: "schedule", routine_started_at: ago(startedAgo), ...overrides }),
        ]),
        scout: makeScout(),
      });
    expect(limitsAt(59 * MINUTE).reason).toBe(
      "Cooldown: 1 minute left of 60 after a routine start.",
    );
    expect(limitsAt(61 * MINUTE).disabled).toBe(false);
  });

  it.each([
    ["a failed run whose jobs were not read", { conclusion: "failure" }, true],
    ["a refused run", { conclusion: "failure", refusal_reason: "no" }, false],
    ["a run with an unknown status", { status: null, conclusion: null }, false],
  ])("treats %s as a possible routine start: %s", (_label, overrides, counts) => {
    const limits = evaluateRunAgainLimits({
      now: NOW,
      runs: makeRuns([nightly({ event: "schedule", updated_at: ago(MINUTE), ...overrides })]),
      scout: makeScout(),
    });
    expect(limits.disabled).toBe(counts);
  });

  it.each([
    ["an active run", makeRuns([nightly({ status: "queued", conclusion: null })])],
    [
      "a dispatch still syncing",
      makeRuns([], {
        id: 1,
        dispatched_at: ago(MINUTE),
        run_id: 1,
        run_url: null,
        status: "running",
        finished_at: null,
        error: null,
      }),
    ],
  ])("says Running... during %s", (_label, runs) => {
    show({ runs });
    expect(button().textContent).toBe("Running...");
    expect(isDisabled()).toBe(true);
  });

  it("lets the cooldown run out while the page stays open", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    render(
      <DashboardHeader
        scout={makeScout({ log: { actions: [], runs: [{ at: ago(59 * MINUTE) }] } })}
        runs={makeRuns()}
        onRunAgain={async () => {}}
      />,
    );
    expect(isDisabled()).toBe(true);
    act(() => {
      vi.advanceTimersByTime(2 * MINUTE);
    });
    expect(isDisabled()).toBe(false);
  });

  it.each([
    ["2026-12-03T20:00:00Z", "2026-12-03T08:00:00.000Z"],
    ["2026-12-03T07:59:00Z", "2026-12-02T08:00:00.000Z"],
    ["2026-07-01T12:00:00Z", "2026-07-01T07:00:00.000Z"],
    // The clocks change at 2am on these days.
    ["2026-03-08T20:00:00Z", "2026-03-08T08:00:00.000Z"],
    ["2026-11-01T20:00:00Z", "2026-11-01T07:00:00.000Z"],
  ])("finds Pacific midnight for %s", (now, midnight) => {
    expect(new Date(pacificMidnightUtcMs(Date.parse(now))).toISOString()).toBe(midnight);
  });

  it("does not trigger cooldown from a scan when a nightly run confirmed the routine did not start", () => {
    const result = evaluateRunAgainLimits({
      now: NOW,
      scout: makeScout({ log: { actions: [], runs: [{ at: ago(15 * MINUTE) }] } }),
      runs: makeRuns([
        nightly({
          event: "schedule",
          status: "completed",
          conclusion: "failure",
          created_at: ago(20 * MINUTE),
          updated_at: ago(10 * MINUTE),
          routine_started_at: null,
        }),
      ]),
    });
    expect(result.disabled).toBe(false);
    expect(result.reason).toBeNull();
  });

  it("rejects blob: URLs with a github.com origin in the run link", () => {
    show({
      runs: makeRuns([
        nightly({
          html_url: "blob:https://github.com/550e8400-e29b-41d4-a716-446655440000",
        }),
      ]),
    });
    expect(screen.queryByRole("link")).toBeNull();
  });
});

describe("Run again confirmation", () => {
  const okResponse = () =>
    new Response(
      JSON.stringify({
        ok: true,
        dispatch: {
          id: 1,
          dispatched_at: ago(0),
          run_id: null,
          run_url: null,
          status: "dispatched",
          finished_at: null,
          error: null,
        },
      }),
    );

  it("sends no request until Run again is confirmed in the dialog", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => okResponse());
    show({
      onRunAgain: async () => {
        await postRunAgain();
      },
    });
    fireEvent.click(button());
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("p")!.textContent).toBe(
      "Run the scan now and start the Claude routine. Each extra run uses your Claude quota. " +
        "Allowed: 1 extra per Pacific day (0 used today). " +
        "Cooldown: 60 minutes after a routine start. Run again?",
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(button());
    fireEvent.keyDown(window, { key: "Enter" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(button());
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Run again" }),
      );
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe("/api/run-again");
    expect(init).toMatchObject({
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json" },
    });
  });

  it("cannot be confirmed once a run has started meanwhile", () => {
    const onRunAgain = vi.fn(async () => {});
    const view = show({ onRunAgain });
    fireEvent.click(button());
    view.rerender(
      <DashboardHeader
        scout={makeScout()}
        runs={makeRuns([nightly({ status: "queued", conclusion: null })])}
        onRunAgain={onRunAgain}
        now={NOW}
      />,
    );
    const confirm = within(screen.getByRole("dialog")).getByRole("button", { name: "Run again" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(confirm);
    expect(onRunAgain).not.toHaveBeenCalled();
  });

  async function confirmWith(error: unknown) {
    show({
      onRunAgain: async () => {
        throw error;
      },
    });
    fireEvent.click(button());
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Run again" }),
      );
    });
  }

  it.each([
    [new ApiResponseError(409, "a nightly run is already in progress"), /already in progress/],
    [new ApiResponseError(500), "Could not start run (500)."],
    [new Error("offline"), "offline"],
    ["odd", "Could not start run."],
  ])("says why the run could not start (%s)", async (error, text) => {
    await confirmWith(error);
    expect(screen.getByRole("alert").textContent).toMatch(text);
  });

  it("shows nothing for an unauthorized answer", async () => {
    await confirmWith(new UnauthorizedError());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Dashboard header styles", () => {
  it("wraps on a phone", () => {
    const css = readFileSync(resolve(WEB_DIR, "src/styles/app.css"), "utf8");
    expect(css).toContain("minmax(min(14rem, 100%), 1fr)");
    const rule = (selector: string) =>
      css.slice(css.indexOf(`\n${selector} {`)).split("}", 1)[0] ?? "";
    expect(rule(".dashboard-header")).toContain("overflow-wrap: anywhere");
    expect(rule(".dashboard-header-top")).toContain("flex-wrap: wrap");
  });
});
