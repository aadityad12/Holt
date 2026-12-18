// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LimitsResponse, LimitWindowView } from "@holt/shared";
import { App } from "../src/App.js";
import { LimitWindowCard } from "../src/components/LimitsPage.js";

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
});

describe("subscription limits page", () => {
  it("shows rolling Claude token usage for both windows and no percentage or invented estimate", () => {
    render(
      <>
        <LimitWindowCard view={windowView()} unit="dollars" />
        <LimitWindowCard view={windowView({ window: "7d" })} unit="dollars" />
      </>,
    );
    expect(screen.getAllByText("No percentage available")).toHaveLength(2);
    expect(screen.getByText(/Rolling 5h.*587 tokens.*5,000 cache reads/)).toBeTruthy();
    expect(screen.getByText(/Rolling 7d.*587 tokens/)).toBeTruthy();
    expect(screen.queryByText("100%")).toBeNull();
    expect(screen.getAllByText(/Not enough data/)).toHaveLength(2);
  });

  it("shows a reset message without retaining the expired percentage", () => {
    render(
      <LimitWindowCard
        view={windowView({ provider: "codex", last_reset_at: now / 1_000 })}
        unit="tokens"
      />,
    );
    expect(screen.getByText(/Window reset at .*no data since/)).toBeTruthy();
    expect(screen.queryByText(/% used/)).toBeNull();
    expect(screen.queryByText("100%")).toBeNull();
  });

  it("labels rolling usage, usage per 1%, and model estimates as mini PC only", () => {
    const range = { median: 100, q1: 80, q3: 120, spread: 0.4, samples: 3 };
    render(
      <LimitWindowCard
        view={windowView({
          estimate: { ...emptyEstimate, windows: [], tokens: range },
          models: [{ model: "fictional-sonnet", windows: 3, tokens: 10_000, cost_usd: 4 }],
        })}
        unit="tokens"
      />,
    );
    expect(screen.getByText(/Rolling 5h.*mini PC only/)).toBeTruthy();
    const estimate = screen.getByRole("heading", { name: "Usage per 1% of the cap" });
    expect(within(estimate.closest("section")!).getByText(/mini PC only/)).toBeTruthy();
    const models = screen.getByRole("heading", { name: "Which model goes furthest" });
    expect(within(models.closest("section")!).getByText(/Mini PC only\./)).toBeTruthy();
    expect(
      within(models.closest("section")!).getByRole("rowheader", { name: "fictional-sonnet" }),
    ).toBeTruthy();
  });

  it.each([false, true])(
    "renders the Limits route with projection_deferred=%s",
    async (deferred) => {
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
      const card = await screen.findByRole("article", { name: "5-hour window" });
      expect(within(card).getByText("32% used · manual")).toBeTruthy();
      expect(within(card).getByText(/Projected cap at/)).toBeTruthy();
      expect(within(card).getByRole("img", { name: /API-equivalent USD/ })).toBeTruthy();
      fireEvent.change(screen.getByLabelText("Chart usage"), { target: { value: "tokens" } });
      expect(within(card).getByRole("img", { name: /Tokens excluding cache reads/ })).toBeTruthy();
      expect(screen.getByRole("link", { name: "Usage & cost" }).getAttribute("href")).toBe(
        "/usage",
      );
      expect(screen.getAllByText("2×")).toHaveLength(2);
      const projection = screen.queryByRole("columnheader", { name: "Month-end projection" });
      const note = screen.queryByText(/Month-end projections appear after the first 24 hours/);
      if (deferred) {
        expect(projection).toBeNull();
        expect(note).toBeTruthy();
      } else {
        expect(projection).toBeTruthy();
        expect(screen.getAllByText("4×")).toHaveLength(2);
        expect(note).toBeNull();
      }
    },
  );
});
