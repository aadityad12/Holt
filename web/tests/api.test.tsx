// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  apiRequest,
  fetchScout,
  fetchStatus,
  redirectToPair,
  UnauthorizedError,
} from "../src/api.js";
import { deleteArenaMatch, deleteArenaTask, removeWaitingArenaMatch } from "../src/api/arena.js";
import { App } from "../src/App.js";

describe("API client", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each([deleteArenaMatch, deleteArenaTask, removeWaitingArenaMatch])(
    "sends JSON with a delete, which the server takes nothing else for",
    async (remove) => {
      const fetchFn = vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify({ matches: [], tasks: [] }), { status: 404 }),
      );
      await expect(remove("some-id", { fetchFn })).rejects.toThrow();
      expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
      });
    },
  );

  it("enables zod jitless mode and sets Content-Type only when a request body is present", async () => {
    expect(z.config().jitless).toBe(true);

    const fetchSpy = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          version: "0.1.0",
          uptime_seconds: 120,
          database: { state: "ok", schema_version: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const status = await fetchStatus({ fetchFn: fetchSpy });
    expect(status).toEqual({
      version: "0.1.0",
      uptime_seconds: 120,
      database: { state: "ok", schema_version: 3 },
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/status",
      expect.objectContaining({
        method: "GET",
        credentials: "same-origin",
      }),
    );
    const getHeaders = fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(getHeaders["Content-Type"]).toBeUndefined();

    const postNoBodySpy = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    await apiRequest("/api/ping", {
      method: "POST",
      schema: z.object({ ok: z.boolean() }),
      fetchFn: postNoBodySpy,
    });
    const postNoBodyInit = postNoBodySpy.mock.calls[0]?.[1];
    expect(postNoBodyInit?.body).toBeUndefined();
    expect((postNoBodyInit?.headers as Record<string, string>)["Content-Type"]).toBeUndefined();

    const postSpy = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const res = await apiRequest("/api/test", {
      method: "POST",
      json: { hello: "world" },
      schema: z.object({ ok: z.boolean() }),
      fetchFn: postSpy,
    });
    expect(res).toEqual({ ok: true });
    expect(postSpy).toHaveBeenCalledWith(
      "/api/test",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
        }),
        body: '{"hello":"world"}',
      }),
    );
  });

  it("uses window.location.replace('/pair') for redirectToPair and preserves deep links", () => {
    const replaceSpy = vi.fn();
    const originalLocation = window.location;
    vi.stubGlobal("location", { ...originalLocation, replace: replaceSpy });
    try {
      redirectToPair();
      expect(replaceSpy).toHaveBeenCalledWith("/pair");
      vi.stubGlobal("location", {
        ...originalLocation,
        pathname: "/applier",
        search: "",
        hash: "#save=abc",
        replace: replaceSpy,
      });
      redirectToPair();
      expect(replaceSpy).toHaveBeenLastCalledWith("/pair?next=%2Fapplier#save=abc");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects invalid payloads with zod", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ version: 123 }), { status: 200 });
    });
    await expect(fetchStatus({ fetchFn: fetchSpy })).rejects.toThrow();
  });

  it("redirects to /pair on 401 without parsing the response body", async () => {
    const jsonSpy = vi.fn(async () => ({ secret: "stale-data" }));
    const onUnauthorized = vi.fn();
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      return {
        status: 401,
        ok: false,
        json: jsonSpy,
      } as unknown as Response;
    });

    await expect(fetchStatus({ fetchFn: fetchSpy, onUnauthorized })).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(jsonSpy).not.toHaveBeenCalled();
  });

  it("clears previously rendered API state and redirects to /pair on a 401", async () => {
    const onUnauthorized = vi.fn();
    let call = 0;
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({
            version: "9.9.9-live",
            uptime_seconds: 75,
            database: { state: "ok", schema_version: 3 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ version: "stale-401-body", error: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    });

    const loadStatus = (signal: AbortSignal) =>
      fetchStatus({ signal, fetchFn: fetchSpy, onUnauthorized });

    const { container, rerender } = render(
      <App initialEntries={["/dashboard"]} loadStatus={loadStatus} />,
    );
    await waitFor(() => {
      expect(screen.getByText("9.9.9-live")).toBeTruthy();
    });

    // Trigger a fresh status load (new loader identity) that hits 401.
    const nextLoadStatus = (signal: AbortSignal) =>
      fetchStatus({ signal, fetchFn: fetchSpy, onUnauthorized });
    rerender(<App initialEntries={["/dashboard"]} loadStatus={nextLoadStatus} />);

    await waitFor(() => {
      expect(onUnauthorized).toHaveBeenCalledOnce();
    });
    expect(screen.queryByText("9.9.9-live")).toBeNull();
    expect(screen.queryByText("stale-401-body")).toBeNull();
    expect(container.innerHTML).toBe("");
  });

  it("fetchScout performs a GET /api/scout request and validates with scoutSummaryResponseSchema", async () => {
    const scoutBody = {
      generated_at: "2026-12-01T00:00:00Z",
      to_do: 1,
      note: "",
      login: "owner",
      submit_url: "https://scout.example.com",
      inbox: [],
      in_flight: [],
      limits: { featured: 3, summary: 200 },
      portfolio: { merged_prs: 0, open_prs: 0, projects_with_merged_pr: 0, total_projects: 0 },
      log: { actions: [], runs: [] },
      sync: { last_ok_at: null, last_error: null, commit: null, schema: "ok" as const },
    };
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify(scoutBody), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await fetchScout({ fetchFn: fetchSpy });
    expect(result).toEqual(scoutBody);
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/scout",
      expect.objectContaining({
        method: "GET",
        credentials: "same-origin",
      }),
    );

    const invalidSpy = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ invalid: true }), { status: 200 });
    });
    await expect(fetchScout({ fetchFn: invalidSpy })).rejects.toThrow();
  });
});
