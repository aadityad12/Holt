// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { USAGE_ESTIMATE_NOTICE, type UsageResponse } from "@holt/shared";
import { App } from "../src/App.js";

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

  it("renders notice, price metadata, stale banner, unknown count, skipped warning, tabs, and CSV link", async () => {
    const data = sampleUsage({
      prices: { version: 1, hash: "abcdef012345", newest_checked: "2026-01-01", stale: true },
      summary: {
        ...sampleUsage().summary,
        unknown_count: 2,
      },
      skipped: { unparsed: 3, unknown_shape: 1 },
    });
    const loadUsage = vi.fn(async () => data);
    render(<App initialEntries={["/usage"]} loadStatus={okStatus} loadUsage={loadUsage} />);

    await waitFor(() => {
      expect(screen.getByTestId("usage-total-cost").textContent).toBe("$1.25");
    });

    expect(screen.getAllByText(USAGE_ESTIMATE_NOTICE).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Prices v1 \(abcdef012345\)/)).toBeTruthy();
    expect(screen.getByText(/more than 90 days ago/i)).toBeTruthy();
    expect(screen.getByText(/plus 2 messages with unknown price/)).toBeTruthy();
    expect(screen.getByText(/Skipped log lines: 3 unparsed, 1 unknown shape/i)).toBeTruthy();

    const csvLink = screen.getByRole("link", { name: "Download CSV" });
    expect(csvLink.getAttribute("href")).toContain("/api/usage.csv");

    // Switch to Models & Providers tab
    fireEvent.click(screen.getByRole("tab", { name: "Models & Providers" }));
    expect(screen.getByText("test-claude-1")).toBeTruthy();

    // Switch to Daily / Weekly / Monthly (UTC)
    fireEvent.click(screen.getByRole("tab", { name: "Daily / Weekly / Monthly (UTC)" }));
    expect(screen.getByText("2026-12-17")).toBeTruthy();

    // Switch to Projects & Keys
    fireEvent.click(screen.getByRole("tab", { name: "Projects & Keys" }));
    expect(screen.getByText("other devices")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Apps" }));
    expect(screen.getByRole("row", { name: "applier 600 $0.25" })).toBeTruthy();
    expect(csvLink.getAttribute("href")).toBe("/api/usage.csv?group=app");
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

    const fromInput = screen.getByLabelText(/From \(UTC date\/ISO\)/i);
    await act(async () => {
      fireEvent.change(fromInput, { target: { value: "2026-1" } });
      await Promise.resolve();
    });
    // Partial date keystroke must NOT fire a request
    expect(loadUsage).toHaveBeenCalledTimes(2);

    await act(async () => {
      fireEvent.change(fromInput, { target: { value: "2026-12-17" } });
      await Promise.resolve();
    });
    expect(loadUsage).toHaveBeenCalledTimes(3);
  });
});
