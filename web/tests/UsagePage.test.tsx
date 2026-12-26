// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { USAGE_ESTIMATE_NOTICE, type UsageResponse } from "@holt/shared";
import { App } from "../src/App.js";
import { UnauthorizedError } from "../src/api.js";
import { chartBars, periodParams, scaleMax } from "../src/components/UsagePage.js";

const okStatus = async () => ({
  version: "0.1.0",
  uptime_seconds: 10,
  database: { state: "ok" as const, schema_version: 14 },
});

function sampleUsage(over: Partial<UsageResponse> = {}): UsageResponse {
  return {
    disclaimer: USAGE_ESTIMATE_NOTICE,
    prices: {
      version: 1,
      hash: "abcdef012345",
      newest_checked: "2026-12-17",
      oldest_checked: "2026-12-17",
      stale: false,
    },
    has_active_sessions: false,
    summary: {
      input_tokens: 1500,
      cache_read_tokens: 500,
      cache_write_5m_tokens: 100,
      cache_write_1h_tokens: 0,
      output_tokens: 400,
      reasoning_tokens: 50,
      web_search_requests: 1,
      total_tokens: 2550,
      cost_usd: 1.25,
      known_count: 3,
      unknown_count: 0,
    },
    skipped: { unparsed: 0, unknown_shape: 0 },
    by_session: [
      {
        app: null,
        session_id: "holt-0a1b2c3d",
        key: "acme/app#1",
        repo: "acme/app",
        source: "box",
        provider: "claude",
        status: "exited",
        started_at: "2026-12-17T10:00:00.000Z",
        ended_at: "2026-12-17T10:05:00.000Z",
        input_tokens: 1000,
        cache_read_tokens: 500,
        cache_write_5m_tokens: 100,
        cache_write_1h_tokens: 0,
        output_tokens: 300,
        reasoning_tokens: 50,
        web_search_requests: 1,
        total_tokens: 1950,
        cost_usd: 1.0,
        known_count: 2,
        unknown_count: 0,
      },
      {
        app: null,
        session_id: null,
        key: null,
        repo: null,
        source: "laptop",
        provider: "codex",
        status: null,
        started_at: null,
        ended_at: null,
        input_tokens: 500,
        cache_read_tokens: 0,
        cache_write_5m_tokens: 0,
        cache_write_1h_tokens: 0,
        output_tokens: 100,
        reasoning_tokens: 0,
        web_search_requests: 0,
        total_tokens: 600,
        cost_usd: 0.25,
        known_count: 1,
        unknown_count: 0,
      },
    ],
    by_model: [
      {
        provider: "claude",
        model: "test-claude-1",
        input_tokens: 1000,
        cache_read_tokens: 500,
        cache_write_5m_tokens: 100,
        cache_write_1h_tokens: 0,
        output_tokens: 300,
        reasoning_tokens: 50,
        web_search_requests: 1,
        total_tokens: 1950,
        cost_usd: 1.0,
        known_count: 2,
        unknown_count: 0,
      },
    ],
    by_provider: [
      {
        provider: "claude",
        input_tokens: 1000,
        cache_read_tokens: 500,
        cache_write_5m_tokens: 100,
        cache_write_1h_tokens: 0,
        output_tokens: 300,
        reasoning_tokens: 50,
        web_search_requests: 1,
        total_tokens: 1950,
        cost_usd: 1.0,
        known_count: 2,
        unknown_count: 0,
      },
    ],
    by_app: [
      {
        app: "applier",
        input_tokens: 500,
        cache_read_tokens: 0,
        cache_write_5m_tokens: 0,
        cache_write_1h_tokens: 0,
        output_tokens: 100,
        reasoning_tokens: 0,
        web_search_requests: 0,
        total_tokens: 600,
        cost_usd: 0.25,
        known_count: 1,
        unknown_count: 0,
      },
    ],
    by_day: [
      {
        period: "2026-12-17",
        input_tokens: 1500,
        cache_read_tokens: 500,
        cache_write_5m_tokens: 100,
        cache_write_1h_tokens: 0,
        output_tokens: 400,
        reasoning_tokens: 50,
        web_search_requests: 1,
        total_tokens: 2550,
        cost_usd: 1.25,
        known_count: 3,
        unknown_count: 0,
      },
    ],
    by_week: [],
    by_month: [],
    by_project: [
      {
        project: "acme/app",
        input_tokens: 1000,
        cache_read_tokens: 500,
        cache_write_5m_tokens: 100,
        cache_write_1h_tokens: 0,
        output_tokens: 300,
        reasoning_tokens: 50,
        web_search_requests: 1,
        total_tokens: 1950,
        cost_usd: 1.0,
        known_count: 2,
        unknown_count: 0,
      },
    ],
    by_key: [
      {
        key: "acme/app#1",
        label: "acme/app#1",
        input_tokens: 1000,
        cache_read_tokens: 500,
        cache_write_5m_tokens: 100,
        cache_write_1h_tokens: 0,
        output_tokens: 300,
        reasoning_tokens: 50,
        web_search_requests: 1,
        total_tokens: 1950,
        cost_usd: 1.0,
        known_count: 2,
        unknown_count: 0,
      },
      {
        key: null,
        label: "other devices",
        input_tokens: 500,
        cache_read_tokens: 0,
        cache_write_5m_tokens: 0,
        cache_write_1h_tokens: 0,
        output_tokens: 100,
        reasoning_tokens: 0,
        web_search_requests: 0,
        total_tokens: 600,
        cost_usd: 0.25,
        known_count: 1,
        unknown_count: 0,
      },
    ],
    ...over,
  };
}

describe("UsagePage", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const show = async (data = sampleUsage()) => {
    const loadUsage = vi.fn(async () => data);
    render(<App initialEntries={["/usage"]} loadStatus={okStatus} loadUsage={loadUsage} />);
    await screen.findByTestId("usage-total-cost");
    return loadUsage;
  };

  it("shows cost, tokens, one estimate notice, and the warnings that apply", async () => {
    await show(
      sampleUsage({
        prices: { version: 1, hash: "abcdef012345", newest_checked: "2026-01-01", stale: true },
        summary: { ...sampleUsage().summary, unknown_count: 2 },
        skipped: { unparsed: 3, unknown_shape: 1 },
      }),
    );
    expect(screen.getByTestId("usage-total-cost").textContent).toBe("$1.25");
    const tokens = screen.getByTestId("usage-total-tokens");
    expect(tokens.textContent).toBe("2.6K tokens");
    expect(tokens.title).toBe("2,550 tokens");
    expect(screen.getAllByText(/not your bill/i)).toHaveLength(1);
    expect(screen.getByText(/more than 90 days ago/i)).toBeTruthy();
    expect(screen.getByText("plus 2 messages with unknown price")).toBeTruthy();
    expect(screen.getByText(/4 log lines could not be read/)).toBeTruthy();
    expect(screen.getByText(/Prices checked 2026-01-01 \(version 1\)/)).toBeTruthy();
  });

  it("says unknown, never $0, when no price is known, and sorts it last", async () => {
    const [session, laptop] = sampleUsage().by_session;
    await show(
      sampleUsage({
        summary: { ...sampleUsage().summary, cost_usd: null, known_count: 0, unknown_count: 3 },
        by_session: [{ ...session!, cost_usd: null, unknown_count: 2 }, laptop!],
      }),
    );
    expect(screen.getByTestId("usage-total-cost").textContent).toBe("unknown");
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(rows[1]!.textContent).toContain("laptop");
    expect(rows[2]!.textContent).toContain("unknown");
  });

  it("groups by session, model, project, day and app, and the CSV follows", async () => {
    await show();
    const csv = () => screen.getByRole("link", { name: "Download CSV" }).getAttribute("href");
    const row = (name: RegExp) => screen.getByRole("row", { name });

    expect(screen.getByRole("link", { name: "acme/app#1" }).getAttribute("href")).toBe(
      "/work/holt-0a1b2c3d",
    );
    expect(document.body.textContent).not.toContain("holt-0a1b2c3d");
    expect(row(/laptop.*other device.*Codex.*\$0\.25 600/)).toBeTruthy();
    expect(csv()).toMatch(/^\/api\/usage\.csv\?from=\d{4}-\d{2}-\d{2}&group=events$/);

    fireEvent.click(screen.getByRole("tab", { name: "Models" }));
    expect(row(/test-claude-1.*\$1\.00 2K/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Projects" }));
    expect(row(/acme\/app \$1\.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Days" }));
    expect(row(/Dec 17, 2026 \$1\.25/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Apps" }));
    expect(row(/applier \$0\.25 600/)).toBeTruthy();
    expect(csv()).toMatch(/group=app$/);

    fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" });
    const first = screen.getByRole("tab", { name: "Sessions" });
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(first);
  });

  it("keeps input, output and cache counts behind a toggle", async () => {
    await show();
    expect(screen.queryByText("Cache read")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show token detail" }));
    expect(screen.getAllByText("Cache read")).toHaveLength(2);
    // Output includes reasoning.
    expect(screen.getByText("350")).toBeTruthy();
  });

  it("shows ten rows until asked for all", async () => {
    const session = sampleUsage().by_session[0]!;
    await show(
      sampleUsage({
        by_session: Array.from({ length: 12 }, (_, index) => ({
          ...session,
          session_id: `holt-0000000${index.toString(16)}`,
          key: `acme/app#${index}`,
        })),
      }),
    );
    expect(screen.getAllByRole("row")).toHaveLength(11);
    fireEvent.click(screen.getByRole("button", { name: "Show all 12" }));
    expect(screen.getAllByRole("row")).toHaveLength(13);
  });

  it("asks for whole UTC days", () => {
    const now = Date.parse("2026-12-03T23:30:00.000Z");
    expect(periodParams("7d", {}, now)).toEqual({ from: "2026-11-27" });
    expect(periodParams("30d", {}, now)).toEqual({ from: "2026-11-04" });
    expect(periodParams("month", {}, now)).toEqual({ from: "2026-12-01" });
    expect(periodParams("all", {}, now)).toEqual({});
  });

  it("keeps days without usage in the chart, and shows months for a long range", async () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    const data = sampleUsage();
    const { unit, bars } = chartBars(data, { from: "2026-12-14" }, now);
    expect(unit).toBe("day");
    expect(bars).toHaveLength(7);
    expect(bars.filter((bar) => bar.row !== undefined).map((bar) => bar.period)).toEqual([
      "2026-12-17",
    ]);
    const months = chartBars(
      { by_day: [{ ...data.by_day[0]!, period: "2026-06-30" }], by_month: [] },
      {},
      now,
    );
    expect(months.unit).toBe("month");
    expect(months.bars).toHaveLength(7);

    await show();
    expect(screen.getByRole("slider", { name: /Cost per day/ })).toBeTruthy();
  });

  it("tops the chart at a round value close to the highest cost", () => {
    expect([25.52, 30, 31, 1.25, 0.0004, 0.3, 0].map(scaleMax)).toEqual([
      30, 30, 40, 1.6, 0.0004, 0.3, 1,
    ]);
  });

  it("explores the chart with keys and buttons, keeping empty days and unknown prices", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-18T12:00:00.000Z"));
    const day = sampleUsage().by_day[0]!;
    await show(
      sampleUsage({
        by_day: [
          { ...day, period: "2026-12-16", cost_usd: null, unknown_count: 3 },
          { ...day, cost_usd: 25.52, unknown_count: 1 },
        ],
      }),
    );
    const chart = screen.getByRole("slider", { name: /Cost per day/ });
    const readout = () => document.querySelector(".usage-chart-value")!.textContent;
    expect(screen.getByText("$30")).toBeTruthy();
    expect(screen.getByText("$15")).toBeTruthy();
    expect(readout()).toMatch(/^Highest day: Dec 17, 2026, \$25\.52$/);

    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    expect(readout()).toBe("Dec 16, 2026: unknown, 2.6K tokens");
    fireEvent.click(screen.getByRole("button", { name: "Next day" }));
    expect(readout()).toMatch(/^Dec 17, 2026/);
    fireEvent.pointerLeave(chart, { pointerType: "mouse" });
    fireEvent.focus(chart);
    fireEvent.keyDown(chart, { key: "End" });
    expect(readout()).toBe("Dec 18, 2026: no usage");
    fireEvent.keyDown(chart, { key: "ArrowLeft" });
    expect(readout()).toBe("Dec 17, 2026: $25.52 (plus 1 message with unknown price), 2.6K tokens");
    expect(chart.getAttribute("aria-valuetext")).toBe(readout());
    fireEvent.keyDown(chart, { key: "Home" });
    const lastAsked = Number(chart.getAttribute("aria-valuemax"));
    expect(chart.getAttribute("aria-valuenow")).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    expect(chart.getAttribute("aria-valuenow")).toBe("1");
    fireEvent.keyDown(chart, { key: "End" });
    expect(chart.getAttribute("aria-valuenow")).toBe(String(lastAsked));
    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    expect(readout()).toBe("Dec 16, 2026: unknown, 2.6K tokens");
  });

  it("does not show one period's cost under another period's dates", async () => {
    const answers: ((data: UsageResponse) => void)[] = [];
    const loadUsage = vi.fn(() => new Promise<UsageResponse>((done) => answers.push(done)));
    render(<App initialEntries={["/usage"]} loadStatus={okStatus} loadUsage={loadUsage} />);
    await waitFor(() => expect(answers).toHaveLength(1));
    await act(async () => answers[0]!(sampleUsage()));
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.queryByText(/All recorded usage/)).toBeNull();
    await act(async () => answers[1]!(sampleUsage()));
    expect(screen.getByText(/All recorded usage/)).toBeTruthy();
  });

  it("stops polling when the page closes, and hands a 401 to the app", async () => {
    vi.useFakeTimers();
    const loadUsage = vi.fn(async () => sampleUsage({ has_active_sessions: true }));
    const { unmount } = render(
      <App initialEntries={["/usage"]} loadStatus={okStatus} loadUsage={loadUsage} />,
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(loadUsage).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(loadUsage).toHaveBeenCalledTimes(2);

    const refused = vi.fn(async () => Promise.reject(new UnauthorizedError()));
    render(<App initialEntries={["/usage"]} loadStatus={okStatus} loadUsage={refused} />);
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(refused).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Unable to load usage.")).toBeNull();
  });

  it("polls every 5 seconds while a session is running", async () => {
    vi.useFakeTimers();
    const running = sampleUsage({
      by_session: [{ ...sampleUsage().by_session[0]!, status: "running" }],
    });
    const loadUsage = vi.fn(async () => running);
    render(<App initialEntries={["/usage"]} loadStatus={okStatus} loadUsage={loadUsage} />);

    await act(async () => {
      await Promise.resolve();
    });
    expect(loadUsage).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(loadUsage).toHaveBeenCalledTimes(2);
  });

  it("polls when has_active_sessions is true even with empty by_session, and skips partial date filter requests", async () => {
    vi.useFakeTimers();
    const emptyActive = sampleUsage({
      has_active_sessions: true,
      by_session: [
        { ...sampleUsage().by_session[1]!, source: "laptop", provider: "codex" },
        { ...sampleUsage().by_session[1]!, source: "desktop", provider: "codex" },
      ],
    });
    const loadUsage = vi.fn(async () => emptyActive);
    render(<App initialEntries={["/usage"]} loadStatus={okStatus} loadUsage={loadUsage} />);

    await act(async () => {
      await Promise.resolve();
    });
    expect(loadUsage).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(loadUsage).toHaveBeenCalledTimes(2);

    // Custom starts from the dates on screen. Today as "to" makes it a new request.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Custom" }));
      await Promise.resolve();
    });
    expect(loadUsage).toHaveBeenCalledTimes(3);

    // A half-typed year and a backwards range must NOT fire a request.
    for (const value of ["0002-12-01", "2999-01-01"]) {
      await act(async () => {
        fireEvent.change(screen.getByLabelText("From"), { target: { value } });
        await Promise.resolve();
      });
    }
    expect(screen.getByRole("alert").textContent).toMatch(/after the To date/);
    expect(loadUsage).toHaveBeenCalledTimes(3);

    await act(async () => {
      fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-01-17" } });
      await Promise.resolve();
    });
    expect(loadUsage).toHaveBeenCalledTimes(4);
    expect(loadUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: "2026-01-17" }),
      expect.anything(),
    );
  });
});
