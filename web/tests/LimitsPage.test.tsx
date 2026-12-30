// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LimitsResponse, LimitWindowView } from "@holt/shared";
import { App } from "../src/App.js";
import {
  BurnChart,
  coverageLabel,
  duration,
  LimitTile,
  ModelComparison,
  OnePercent,
} from "../src/components/LimitsPage.js";

const now = Date.parse("2026-12-17T10:00:00Z");
const emptyEstimate = {
  windows: [],
  tokens: null,
  dollars: null,
  confidence: "low",
  better_proxy: null,
} as const;

function windowView(overrides: Partial<LimitWindowView> = {}): LimitWindowView {
  const usage = { tokens: 587, cache_read_tokens: 5_000, cost_usd: 0.25, unpriced: 0 };
  return {
    provider: "claude",
    window: "5h",
    start: now - 5 * 60 * 60_000,
    end: now,
    latest: null,
    last_reset_at: null,
    reset_inferred: false,
    readings: [],
    cumulative_usage: [{ ts: now, ...usage }],
    usage,
    runway_at: null,
    estimate: { ...emptyEstimate, windows: [] },
    models: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function tile(view: LimitWindowView | undefined, settings?: LimitsResponse["settings"][number]) {
  const onAdd = vi.fn();
  render(
    <LimitTile
      provider={view?.provider ?? "claude"}
      window={view?.window ?? "5h"}
      view={view}
      settings={settings}
      now={now}
      onAdd={onAdd}
    />,
  );
  return onAdd;
}

const reading = (used_percent: number, source = "codex_log") => ({
  observed_at: now - 10 * 60_000,
  used_percent,
  source,
});
const settings = {
  provider: "codex",
  window: "5h",
  threshold: 70,
  second_threshold: 90,
} as const;

describe("limits page", () => {
  it("formats lengths of time in two units", () => {
    expect(duration(40 * 60_000)).toBe("40 min");
    expect(duration(130 * 60_000)).toBe("2 h 10 min");
    expect(duration(24 * 60 * 60_000)).toBe("1 day");
    expect(duration(84 * 60 * 60_000)).toBe("3 days 12 h");
  });

  it("offers to add a reading when a window has none, and shows no percentage", () => {
    const onAdd = tile(windowView());
    expect(screen.getByText("No reading")).toBeTruthy();
    expect(screen.queryByText(/%/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add a reading" }));
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it("shows a reset without retaining the expired percentage", () => {
    tile(windowView({ provider: "codex", last_reset_at: now / 1_000 - 3_600 }));
    expect(screen.getByText(/Reset/).textContent).toBe("Reset 1 h ago, nothing read since.");
    expect(screen.queryByText(/% used/)).toBeNull();
  });

  it.each([
    [32, null],
    [70, "Past your 70% alert"],
    [92, "Past your 90% alert"],
    [100, "Limit reached"],
    [103, "Limit reached"],
  ])("at %i%% used the status text is %s", (used, status) => {
    tile(
      windowView({ provider: "codex", latest: reading(used), end: now + 130 * 60_000 }),
      settings,
    );
    expect(screen.getByText(`${used}% used`)).toBeTruthy();
    expect(screen.getByText("Resets in 2 h 10 min").getAttribute("title")).toBeTruthy();
    if (status === null) expect(screen.queryByText(/alert|reached/)).toBeNull();
    else expect(screen.getByText(new RegExp(status))).toBeTruthy();
    expect(screen.queryByText("over 100%, as reported") !== null).toBe(used > 100);
  });

  it("marks an estimated reset and a reading entered by hand, and shows when it runs out", () => {
    tile(
      windowView({
        latest: reading(60, "manual"),
        end: now + 60 * 60_000,
        reset_inferred: true,
        runway_at: now + 45 * 60_000,
      }),
    );
    expect(screen.getByText("Resets in about 1 h (estimated)")).toBeTruthy();
    expect(screen.getByText("Could run out in 45 min")).toBeTruthy();
    expect(screen.getByText(/Read/).textContent).toBe("Read 10 min ago, by hand");
  });

  it("says where an imported reading came from and when it is old", () => {
    const latest = { observed_at: now - 3 * 60 * 60_000, used_percent: 20, source: "laptop" };
    tile(windowView({ provider: "codex", latest, end: now + 60 * 60_000 }), settings);
    expect(screen.getByText(/^Read/).textContent).toBe(
      "Read 3 h ago, imported from laptop logs. May have changed since.",
    );
    expect(screen.getByText("Warning marks at 70% and 90%")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  });

  it("explains the default mark and does not call a fresh reading old", () => {
    tile(windowView({ latest: reading(20), end: now + 60 * 60_000 }));
    expect(screen.getByText("Warning mark at 80%")).toBeTruthy();
    expect(screen.getByText(/^Read/).textContent).toBe(
      "Read 10 min ago, imported from mini PC logs",
    );
    expect(screen.queryByText(/May have changed/)).toBeNull();
  });

  it("shows logged usage without an invented percentage or estimate", () => {
    render(
      <>
        <BurnChart view={windowView()} unit="dollars" />
        <OnePercent view={windowView()} />
      </>,
    );
    expect(screen.getByText(/tokens logged/).textContent).toBe("$0.25, 587 tokens logged");
    expect(screen.getByText("No readings in this window.")).toBeTruthy();
    expect(screen.getByText(/Not enough data yet \(0 finished windows\)/)).toBeTruthy();
  });

  it("says when a window's cost is unknown instead of showing $0", () => {
    const usage = { tokens: 587, cache_read_tokens: 0, cost_usd: null, unpriced: 2 };
    render(
      <BurnChart
        view={windowView({ usage, cumulative_usage: [{ ts: now, ...usage }] })}
        unit="dollars"
      />,
    );
    expect(screen.getByText(/tokens logged/).textContent).toBe(
      "unknown, 587 tokens logged, 2 messages without a price",
    );
    expect(screen.queryByText(/\$0/)).toBeNull();
  });

  it("shows what 1% is worth and marks models with too few windows", () => {
    const range = { median: 100, q1: 80, q3: 120, spread: 0.4, samples: 3 };
    const view = windowView({
      estimate: { ...emptyEstimate, windows: [], tokens: range },
      models: [
        { model: "fictional-sonnet", windows: 3, tokens: 10_000, cost_usd: 4 },
        { model: "fictional-haiku", windows: 1, tokens: null, cost_usd: null },
      ],
    });
    render(
      <>
        <OnePercent view={view} />
        <ModelComparison view={view} />
      </>,
    );
    expect(screen.getByText("100 tokens")).toBeTruthy();
    expect(screen.getByText("an unknown cost")).toBeTruthy();
    expect(screen.getByText(/Mostly 80 to 120 tokens/)).toBeTruthy();
    expect(screen.getByRole("row", { name: /fictional-sonnet.*\$4\.00 10K/ })).toBeTruthy();
    expect(screen.getByRole("row", { name: /fictional-haiku.*1 window, too few/ })).toBeTruthy();
  });

  it("names the devices the costs cover, and mini PC only until one pushed recently", () => {
    expect(coverageLabel(undefined)).toBe("mini PC only");
    expect(coverageLabel([{ label: "laptop", last_push_at: null, recent: false }])).toBe(
      "mini PC only",
    );
    expect(
      coverageLabel([
        { label: "laptop", last_push_at: "2026-12-17T09:00:00.000Z", recent: true },
        { label: "desk", last_push_at: "2026-12-10T09:00:00.000Z", recent: false },
      ]),
    ).toBe("mini PC and laptop");
  });

  it.each([false, true])(
    "renders the Limits route with projection_deferred=%s",
    async (deferred) => {
      vi.spyOn(Date, "now").mockReturnValue(now);
      const latest = { observed_at: now, used_percent: 32, source: "manual" };
      const view = windowView({
        provider: "codex",
        latest,
        readings: [latest],
        end: now + 60 * 60_000,
        runway_at: now + 15 * 60_000,
      });
      const value = {
        cost_usd: 40,
        unpriced: 1,
        plan_usd: 20,
        projected_usd: deferred ? null : 80,
        ratio: 2,
        projected_ratio: deferred ? null : 4,
      };
      const response: LimitsResponse = {
        windows: [view],
        settings: [{ provider: "codex", window: "5h", threshold: 80, second_threshold: null }],
        monthly: {
          month: "2026-12",
          projection_deferred: deferred,
          providers: [
            {
              provider: "codex",
              plan: {
                provider: "codex",
                name: "Fictional plan",
                effective_date: "2026-12-01",
                price_usd: 20,
              },
              ...value,
            },
          ],
          total: value,
        },
      };
      const fetch = vi.fn(async (path: string) => {
        if (path === "/api/usage/limits") return Response.json(response);
        if (path === "/api/usage/limits/snapshots") return Response.json({ saved: true });
        return Response.json({ error: "unknown fixture" }, { status: 404 });
      });
      vi.stubGlobal("fetch", fetch);
      render(
        <App
          initialEntries={["/usage/limits"]}
          loadStatus={async () => ({
            version: "0.1.0",
            uptime_seconds: 10,
            database: { state: "ok", schema_version: 15 },
          })}
        />,
      );
      const card = await screen.findByRole("article", { name: "Codex 5 hours" });
      expect(within(card).getByText("32% used")).toBeTruthy();
      expect(within(card).getByText(/run out/)).toBeTruthy();
      // All six limits (Claude, Codex, Gemini × 5h/7d) are on the page at once, also the ones the server left out.
      expect(screen.getAllByRole("article")).toHaveLength(6);
      expect(screen.getByText(/Costs and tokens cover the mini PC only/)).toBeTruthy();

      fireEvent.click(screen.getByText("Usage over time"));
      expect(screen.getByRole("img", { name: /cost logged/ })).toBeTruthy();
      fireEvent.change(screen.getByLabelText("Show"), { target: { value: "tokens" } });
      expect(screen.getByRole("img", { name: /tokens logged/ })).toBeTruthy();

      const claudeWeek = screen.getByRole("article", { name: "Claude 7 days" });
      fireEvent.click(within(claudeWeek).getByRole("button", { name: "Add a reading" }));
      const percent = screen.getByLabelText("Used %");
      expect(percent.closest("details")!.open).toBe(true);
      expect(document.activeElement).toBe(percent);
      expect((screen.getByLabelText("Limit") as HTMLSelectElement).value).toBe("7d");

      fireEvent.change(percent, { target: { value: "40" } });
      fireEvent.click(screen.getByRole("button", { name: "Save reading" }));
      expect(await screen.findByText("Saved.")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Back to Claude 7 days" }));
      expect(document.activeElement).toBe(
        within(claudeWeek).getByRole("button", { name: "Add a reading" }),
      );

      const system = within(screen.getByRole("complementary", { name: "System" }));
      expect(system.getByRole("link", { name: "Cost" }).getAttribute("href")).toBe("/usage");
      expect(screen.getAllByText("2×")).toHaveLength(2);
      expect(screen.getAllByText("plus 1 message with unknown price")).toHaveLength(2);
      const projection = screen.queryByRole("columnheader", { name: "By month end" });
      const note = screen.queryByText(/month-end figure appears after the first 24 hours/);
      if (deferred) {
        expect(projection).toBeNull();
        expect(note).toBeTruthy();
      } else {
        expect(projection).toBeTruthy();
        expect(screen.getAllByText("4× the price")).toHaveLength(2);
        expect(note).toBeNull();
      }
    },
  );
});
