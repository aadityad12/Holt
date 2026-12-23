// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { EvaluationsPage } from "../src/components/EvaluationsPage.js";
import { EVALUATIONS } from "./fixtures/evaluations.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows counts for sparse samples and 95% intervals from ten observations", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(EVALUATIONS)),
  );
  render(
    <MemoryRouter initialEntries={["/evaluations"]}>
      <EvaluationsPage onUnauthorized={vi.fn()} />
    </MemoryRouter>,
  );
  await screen.findByRole("table");
  const [, nine, ten] = screen.getAllByRole("row");
  const cells = (row: HTMLElement) => within(row).getAllByRole("cell");
  // The row says once that its sample is too small.
  expect(cells(nine!)[0]!.textContent).toBe("9too few");
  expect(within(nine!).getAllByText(/too few/)).toHaveLength(1);
  expect(cells(nine!)[1]!.textContent).toBe("5 of 9");
  expect(cells(ten!)[0]!.textContent).toBe("10");
  expect(cells(ten!)[1]!.textContent).toBe("5 of 10likely 24% to 76%");
  // A figure with a smaller sample than its row says so itself.
  expect(cells(ten!)[3]!.textContent).toContain("$0.75");
  expect(cells(ten!)[3]!.textContent).toContain("price unknown for 2 more PRs");
  expect(cells(ten!)[3]!.textContent).toContain("too few (3 PRs)");
  expect(cells(ten!)[4]!.textContent).toBe("20 minmostly 15 min to 23 min");
  expect(screen.queryByText(/best|better|winner/i)).toBeNull();

  expect(screen.queryByText("Review rounds")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show other figures" }));
  const more = screen.getAllByRole("row")[4]!;
  const figure = (name: string) =>
    within(more).getByText(name).parentElement!.querySelector("dd")!.textContent;
  expect(figure("Changes requested")).toBe("unknown");
  expect(figure("Review rounds")).toContain("unknown");
  expect(figure("Cost per session")).toContain("price unknown for 1");
  expect(figure("Tokens per session")).toBe("1.2Kmostly 900 to 1.4K");
});

it("switches the grouping, rebuilds through the owner API, and links to the CSV", async () => {
  const fetch = vi.fn(async () => Response.json(EVALUATIONS));
  vi.stubGlobal("fetch", fetch);
  render(
    <MemoryRouter initialEntries={["/evaluations"]}>
      <EvaluationsPage onUnauthorized={vi.fn()} />
    </MemoryRouter>,
  );
  await screen.findByRole("table");
  fireEvent.click(screen.getByRole("button", { name: "Model and task" }));
  expect(screen.getByText(/draft · test/)).toBeDefined();
  expect(screen.getByRole("link", { name: "Download CSV" }).getAttribute("href")).toBe(
    "/api/evaluations.csv",
  );

  fireEvent.click(screen.getByRole("button", { name: "Update results" }));
  expect(await screen.findByText("Results updated.")).toBeDefined();
  expect(fetch).toHaveBeenCalledWith(
    "/api/evaluations/rebuild",
    expect.objectContaining({ method: "POST" }),
  );
});

it("lists, creates, stops experiments and links to private and public reports", async () => {
  const experiment: {
    id: number;
    name: string;
    variable: "model";
    task_kind: string;
    seed: number;
    status: "running" | "stopped";
    created_at: string;
    stopped_at: string | null;
    arms: readonly [
      {
        id: number;
        slot: 0;
        provider: string;
        model: string;
        assigned: number;
        included: number;
        excluded: number;
      },
      {
        id: number;
        slot: 1;
        provider: string;
        model: string;
        assigned: number;
        included: number;
        excluded: number;
      },
    ];
    skipped: number;
  } = {
    id: 3,
    name: "Sonnet vs Opus on docs",
    variable: "model",
    task_kind: "docs",
    seed: 1234,
    status: "running",
    created_at: "2026-12-20T00:00:00.000Z",
    stopped_at: null,
    arms: [
      {
        id: 10,
        slot: 0,
        provider: "claude",
        model: "sonnet",
        assigned: 4,
        included: 4,
        excluded: 0,
      },
      {
        id: 11,
        slot: 1,
        provider: "claude",
        model: "opus",
        assigned: 4,
        included: 3,
        excluded: 1,
      },
    ],
    skipped: 1,
  };
  const chatModels = {
    providers: [
      {
        provider: "claude",
        label: "Claude",
        models: [
          { id: "sonnet", display_name: "Sonnet", supported_efforts: ["low", "medium", "high"] },
          { id: "opus", display_name: "Opus", supported_efforts: ["low", "medium", "high"] },
        ],
        default_model: "sonnet",
        default_effort: null,
        source: "default",
      },
    ],
    last_choice: null,
  };
  let experimentsList = [experiment];
  const calls: { url: string; method: string; body?: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
      calls.push({ url: input, method, body });
      if (input === "/api/evaluations") return Response.json(EVALUATIONS);
      if (input === "/api/chat/models") return Response.json(chatModels);
      if (input === "/api/evaluations/experiments" && method === "GET") {
        return Response.json({ experiments: experimentsList, task_kinds: ["docs", "bugfix"] });
      }
      if (input === "/api/evaluations/experiments" && method === "POST") {
        const next = { ...experiment, id: 4, name: "New test" };
        experimentsList = [next, ...experimentsList];
        return Response.json({ experiment: next }, { status: 201 });
      }
      if (input === "/api/evaluations/experiments/3/stop" && method === "POST") {
        experimentsList = experimentsList.map((e) =>
          e.id === 3
            ? { ...e, status: "stopped" as const, stopped_at: "2026-12-21T00:00:00.000Z" }
            : e,
        );
        return Response.json({ experiment: experimentsList.find((e) => e.id === 3) });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  render(
    <MemoryRouter initialEntries={["/evaluations"]}>
      <EvaluationsPage onUnauthorized={vi.fn()} />
    </MemoryRouter>,
  );

  expect(await screen.findByText("Sonnet vs Opus on docs")).toBeDefined();
  // The list reads itself once: its own answer must not start the next request.
  await act(() => new Promise((done) => setTimeout(done, 50)));
  expect(calls.filter((c) => c.url === "/api/evaluations/experiments")).toHaveLength(1);
  expect(calls.filter((c) => c.url === "/api/evaluations")).toHaveLength(1);
  expect(screen.getByText(/1 session not counted/)).toBeDefined();
  expect(screen.getByText(/1 session left out by you/)).toBeDefined();
  expect(screen.getByRole("link", { name: "Download report" }).getAttribute("href")).toBe(
    "/api/evaluations/report.md?experiment=3",
  );
  expect(screen.getByRole("link", { name: "Version to share" }).getAttribute("href")).toBe(
    "/api/evaluations/report.md?experiment=3&public=1",
  );

  fireEvent.click(screen.getByRole("button", { name: "New experiment" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New test" } });
  fireEvent.click(screen.getByRole("button", { name: "Start experiment" }));
  expect(await screen.findByText("New test")).toBeDefined();
  expect(calls.some((c) => c.url === "/api/evaluations/experiments" && c.method === "POST")).toBe(
    true,
  );

  const stopButtons = screen.getAllByRole("button", { name: "Stop" });
  fireEvent.click(stopButtons[stopButtons.length - 1]!);
  await screen.findByText(/^Stopped/);
  expect(calls.some((c) => c.url === "/api/evaluations/experiments/3/stop")).toBe(true);
});
