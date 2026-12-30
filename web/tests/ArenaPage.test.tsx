// @vitest-environment jsdom
import type { ArenaEstimateResponse, ArenaMatchDetailDto } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArenaPage } from "../src/arena/ArenaPage.js";
import { ARENA_POLL_MS } from "../src/arena/common.js";
import { setupModel } from "../src/arena/format.js";
import { verdictOf } from "../src/arena/verdict.js";
import {
  ESTIMATE,
  failedTests,
  FEW,
  FINISHED,
  hash,
  match,
  matchId,
  MODELS,
  recipe,
  RECIPES,
  results,
  run,
  RUNNING,
  setupResult,
  summary,
  TASKS,
  waitingRun,
  WON,
} from "./fixtures/arena.js";

type Answer = unknown | ((body: unknown) => Response | Promise<Response>);

/** A server that answers what the test gives it, and the requests it got. */
function serve(answers: Record<string, Answer> = {}) {
  const table: Record<string, Answer> = {
    "GET /api/arena/tasks": { tasks: TASKS },
    "GET /api/arena/recipes": { recipes: RECIPES },
    "GET /api/chat/models": MODELS,
    "GET /api/arena/matches": { matches: [] },
    "GET /api/arena/results": { ...FEW, groups: [] },
    ...answers,
  };
  const calls: { route: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit = {}) => {
      const route = `${init.method ?? "GET"} ${path.split("?")[0]}`;
      const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ route, body });
      const answer = table[route];
      if (answer === undefined) return Response.json({ error: "not found" }, { status: 404 });
      return typeof answer === "function"
        ? (answer as (body: unknown) => Response)(body)
        : Response.json(answer);
    }),
  );
  return {
    calls,
    count: (route: string) => calls.filter((call) => call.route === route).length,
    set: (route: string, answer: Answer) => {
      table[route] = answer;
    },
  };
}

const matches = (...list: ArenaMatchDetailDto[]): Record<string, Answer> => ({
  "GET /api/arena/matches": { matches: list.map(summary) },
  ...Object.fromEntries(
    list.map((entry) => [`GET /api/arena/matches/${entry.id}`, { match: entry }]),
  ),
});

function open(path: string): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/arena/*" element={<ArenaPage onUnauthorized={vi.fn()} />} />
      </Routes>
    </MemoryRouter>,
  );
}

const refuse = (status: number, body: object) => () => Response.json(body, { status });
const START = "POST /api/arena/matches";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Arena verdict", () => {
  const group = (answer: ReturnType<typeof results>) => answer.groups[0]!;

  it("names a winner only where the server's comparison names it", () => {
    expect(verdictOf(group(WON), 30)).toMatchObject({
      decided: true,
      headline: "Opus on its own wins",
      facts: ["Sonnet with a Haiku helper costs the least: $0.19 for a typical run."],
    });
    // A wide gap that the server does not call a difference is not a win.
    const open = verdictOf(
      group(results([setupResult("a", "A", 40, 40), setupResult("b", "B", 40, 20)])),
      30,
    );
    expect(open).toMatchObject({ decided: false, headline: "No clear winner" });
  });

  it("asks for more runs below the minimum, even with a perfect score", () => {
    expect(verdictOf(group(FEW), 30)).toMatchObject({
      decided: false,
      headline: "Too few runs to name a winner",
      reason:
        "So far Opus on its own passed 3 of 3 and Sonnet with a Haiku helper passed 1 of 3. Arena needs 30 runs of each setup on this task.",
    });
  });

  it("does not claim more than the pairs that were compared", () => {
    const setups = [
      setupResult("a", "A", 40, 38),
      setupResult("b", "B", 40, 20),
      setupResult("c", "C", 4, 4),
    ];
    const verdict = verdictOf(group(results(setups, { pass_rate: [["a", "b"]] })), 30);
    expect(verdict.headline).toBe("A beats B");
    expect(verdict.facts).toContain("Not compared yet: C (4 runs).");

    const three = [setups[0]!, setups[1]!, setupResult("c", "C", 40, 36)];
    expect(verdictOf(group(results(three, { pass_rate: [["a", "b"]] })), 30)).toMatchObject({
      decided: false,
      headline: "No clear winner",
      facts: ["A passes more often than B."],
    });
  });

  it("tells two setups of the same name apart", () => {
    const twins = [setupResult("a", "Same", 3, 1), setupResult("b", "Same", 3, 2)];
    expect(verdictOf(group(results(twins)), 30).reason).toContain(
      "Same (a) passed 1 of 3 and Same (b) passed 2 of 3",
    );
  });
});

describe("Arena overview", () => {
  it("says there are no matches yet and offers one", async () => {
    serve();
    open("/arena");
    expect(await screen.findByRole("heading", { name: "No matches yet" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Set up a match" }).getAttribute("href")).toBe(
      "/arena/new",
    );
  });

  it("puts the answer first, then the chart, then the matches, the running one on top", async () => {
    serve({ ...matches(FINISHED, RUNNING), "GET /api/arena/results": WON });
    open("/arena");
    const verdict = await screen.findByRole("heading", { name: "Opus on its own wins" });
    const chart = screen.getByRole("region", { name: "Results chart" });
    const rows = screen.getAllByRole("article");
    expect(verdict.compareDocumentPosition(chart)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(chart.compareDocumentPosition(rows[0]!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(rows[0]!.textContent).toContain("Running · 2 of 6");
    expect(rows[1]!.textContent).toContain("Finished");
    expect(await within(rows[1]!).findByText("Opus on its own: 3 of 3 passed")).toBeTruthy();

    // The best first, with the margin of error in words too.
    const bars = within(chart).getAllByRole("listitem");
    expect(bars.map((bar) => bar.querySelector("strong")?.textContent)).toEqual([
      "Opus on its own",
      "Sonnet with a Haiku helper",
      "Codex",
    ]);
    expect(bars[0]!.textContent).toContain("94%");
    expect(bars[0]!.textContent).toContain("Likely between 80% and 100%");
    fireEvent.click(within(chart).getByRole("button", { name: "Cost" }));
    expect(within(chart).getAllByRole("listitem")[0]!.textContent).toContain("$0.19");
  });

  it("names no winner after a few runs", async () => {
    serve({ ...matches(FINISHED), "GET /api/arena/results": FEW });
    open("/arena");
    expect(
      await screen.findByRole("heading", { name: "Too few runs to name a winner" }),
    ).toBeTruthy();
    expect(screen.queryByText(/ wins$/)).toBeNull();
  });

  it("says Arena is absent, or offers another try after a failure", async () => {
    serve({ "GET /api/arena/tasks": undefined, "GET /api/arena/recipes": undefined });
    open("/arena");
    expect(await screen.findByText("Arena is not available on this Holt.")).toBeTruthy();
    cleanup();

    const server = serve({ "GET /api/arena/matches": refuse(500, { error: "internal" }) });
    open("/arena");
    expect(await screen.findByText("Unable to load Arena.")).toBeTruthy();
    server.set("GET /api/arena/matches", { matches: [] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "No matches yet" })).toBeTruthy();
  });
});

describe("Arena result labels", () => {
  const said = (name: string, over: Parameters<typeof recipe>[2] = {}) =>
    setupModel(
      { recipe_id: "a", recipe_version: 1 },
      { tasks: TASKS, recipes: [recipe("a", name, over)], providers: MODELS.providers },
    );

  it("does not repeat what an automatic name already says", () => {
    expect(said("Opus 5.5, high effort")).toBeUndefined();
    expect(said("Opus 5.5", { effort: null })).toBeUndefined();
    expect(said("Opus 5.5, high effort", { helper_agents: [{ name: "c", model: "haiku" }] })).toBe(
      "1 helper",
    );
  });

  it("keeps the model and effort under any other name", () => {
    expect(said("Opus on its own")).toBe("Opus 5.5 · High effort");
    expect(said("Opus 5.5, high effort", { effort: "low" })).toBe("Opus 5.5 · Low effort");
    expect(said("Opus 5.5")).toBe("Opus 5.5 · High effort");
  });
});

describe("Arena chart", () => {
  it("draws values as bars with their ranges, and an unknown one as empty", async () => {
    const cost = setupResult("c", "Codex", 32, 16);
    cost.cost_usd = { ...cost.cost_usd, n: 0, mean: null, median: null, iqr: null };
    serve({
      ...matches(FINISHED),
      "GET /api/arena/results": results([setupResult("opus-high", "Opus", 32, 30), cost]),
    });
    open("/arena");
    const chart = await screen.findByRole("region", { name: "Results chart" });
    const bars = () => within(chart).getAllByRole("listitem");
    expect(chart.querySelector("circle")).toBeNull();
    expect(bars()[1]!.querySelector(".arena-fill")?.getAttribute("width")).toBe("50%");
    expect(bars()[1]!.querySelector(".arena-range")).toBeTruthy();

    fireEvent.click(within(chart).getByRole("button", { name: "Cost" }));
    expect(bars()[1]!.textContent).toContain("Unknown");
    expect(bars()[1]!.querySelector(".arena-track--unknown")).toBeTruthy();
    expect(bars()[1]!.querySelector(".arena-fill")).toBeNull();
  });
});

describe("Arena match page", () => {
  const path = `/arena/${FINISHED.id}`;

  it("shows the setups side by side with results, cost, time and tests", async () => {
    serve({ ...matches(FINISHED), "GET /api/arena/results": FEW });
    open(path);
    expect(
      await screen.findByRole("heading", { name: "Opus on its own passed the most runs" }),
    ).toBeTruthy();
    expect(await screen.findByText(/too few runs to name a winner/)).toBeTruthy();
    const opus = screen.getByRole("region", { name: "Opus on its own" });
    expect(opus.textContent).toContain("Opus 5.5 · High effort");
    expect(opus.textContent).toContain("3 of 3 passed the hidden tests");
    expect(opus.textContent).toContain("$1.26");
    const sonnet = screen.getByRole("region", { name: "Sonnet with a Haiku helper" });
    expect(sonnet.textContent).toContain("1 of 3 passed the hidden tests");
    expect(sonnet.textContent).toContain("Known for 2 of 3 runs");
    expect(sonnet.textContent).toContain("Ran out of time");
    expect(sonnet.textContent).toContain("Failed (exit code 1)");
    expect(sonnet.textContent).toContain("Unknown: no reading before the run");
    expect(screen.getByRole("link", { name: "Run it again" }).getAttribute("href")).toBe(
      "/arena/new?task=s-env-template&setup=opus-high&setup=sonnet-team&repeats=3",
    );
  });

  it("polls while the match runs and stops when it has finished", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const route = `GET /api/arena/matches/${RUNNING.id}`;
    const server = serve({ ...matches(RUNNING), "GET /api/arena/results": FEW });
    open(`/arena/${RUNNING.id}`);
    expect(await screen.findByRole("heading", { name: "2 of 6 runs done" })).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Runs finished" })).toBeTruthy();

    // A failed poll keeps what is shown and is tried again.
    server.set(route, refuse(500, {}));
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS));
    expect(screen.getByText("Couldn’t refresh. Trying again.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "2 of 6 runs done" })).toBeTruthy();

    server.set(route, { match: { ...FINISHED, id: RUNNING.id } });
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS));
    expect(screen.getByText("Finished")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel match" })).toBeNull();
    const asked = server.count(route);
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS * 5));
    expect(server.count(route)).toBe(asked);
  });

  it("cancels only after a second step", async () => {
    const cancel = `POST /api/arena/matches/${RUNNING.id}/cancel`;
    const server = serve({
      ...matches(RUNNING),
      [cancel]: {
        match: match(
          [run("opus-high", 1), run("codex", 1, { status: "cancelled", check_passed: null })],
          { id: RUNNING.id, status: "cancelled" },
        ),
      },
    });
    open(`/arena/${RUNNING.id}`);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel match" }));
    expect(server.count(cancel)).toBe(0);
    expect(document.activeElement?.textContent).toBe("Keep it running");
    fireEvent.click(screen.getByRole("button", { name: "Yes, cancel it" }));
    expect(await screen.findByRole("heading", { name: "This match was cancelled" })).toBeTruthy();
    expect(screen.getByText(/Before that, Opus on its own passed 1 of 1/)).toBeTruthy();
    expect(server.count(cancel)).toBe(1);
  });

  it("explains a match in which nothing worked, an interrupted one and a missing one", async () => {
    const broken = { status: "failed", failure: "login_unavailable", check_passed: null } as const;
    serve(matches(match([run("opus-high", 1, broken), run("codex", 1, broken)])));
    open(path);
    expect(await screen.findByRole("heading", { name: "No run worked" })).toBeTruthy();
    expect(screen.getAllByText(/could not use this account’s sign-in/).length).toBeGreaterThan(0);
    cleanup();

    const stopped = { ...waitingRun("codex", 1), status: "interrupted" as const };
    serve(matches(match([run("opus-high", 1), stopped], { status: "interrupted" })));
    open(path);
    expect(await screen.findByText(/Holt restarted while it was running/)).toBeTruthy();
    cleanup();

    serve();
    open(`/arena/${matchId("9")}`);
    expect(await screen.findByRole("heading", { name: "Match not found" })).toBeTruthy();
  });

  it("does not call a tie or a clean sweep of failures a win", async () => {
    serve(matches(match([run("opus-high", 1, failedTests), run("codex", 1, failedTests)])));
    open(path);
    expect(await screen.findByRole("heading", { name: "No setup passed" })).toBeTruthy();
  });
});

describe("starting an Arena match", () => {
  const choose = async () => {
    fireEvent.click(await screen.findByRole("checkbox", { name: /Opus on its own/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Sonnet with a Haiku helper/ }));
  };
  const seeCost = () => fireEvent.click(screen.getByRole("button", { name: "See the cost" }));

  it("keeps an automatic setup name concise in the match picker", async () => {
    serve({
      "GET /api/arena/recipes": { recipes: [recipe("a", "Opus 5.5, high effort"), RECIPES[2]] },
    });
    open("/arena/new");
    expect(await screen.findByRole("checkbox", { name: "Opus 5.5, high effort" })).toBeTruthy();
  });

  it("starts nothing before the owner confirms the server's estimate", async () => {
    const server = serve({
      "POST /api/arena/estimate": ESTIMATE,
      [START]: () => Response.json({ match: RUNNING }, { status: 201 }),
      ...matches(),
      [`GET /api/arena/matches/${RUNNING.id}`]: { match: RUNNING },
    });
    open("/arena/new");
    await choose();
    seeCost();
    const heading = await screen.findByRole("heading", { name: "About $1.83" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(server.count(START)).toBe(0);
    const request = {
      task_id: "s-env-template",
      setups: [
        { recipe_id: "opus-high", recipe_version: 1 },
        { recipe_id: "sonnet-team", recipe_version: 1 },
      ],
      repeats: 3,
    };
    expect(server.calls.find(({ route }) => route.endsWith("estimate"))?.body).toEqual(request);

    // Back to the form and here again: still nothing has started.
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    seeCost();
    fireEvent.click(await screen.findByRole("button", { name: "Start 6 runs" }));
    expect(await screen.findByRole("heading", { name: "2 of 6 runs done" })).toBeTruthy();
    expect(server.calls.filter(({ route }) => route === START).map(({ body }) => body)).toEqual([
      { ...request, estimate_hash: hash("e") },
    ]);
  });

  it("asks again when the estimate has changed", async () => {
    const changed: ArenaEstimateResponse = {
      ...ESTIMATE,
      estimate_hash: hash("f"),
      total_cost_usd: 4.5,
    };
    const server = serve({
      "POST /api/arena/estimate": ESTIMATE,
      [START]: refuse(409, { error: "estimate_changed", message: "x", estimate: changed }),
    });
    open("/arena/new");
    await choose();
    seeCost();
    fireEvent.click(await screen.findByRole("button", { name: "Start 6 runs" }));
    expect(await screen.findByRole("heading", { name: "About $4.50" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("The cost has changed");
    expect(server.count(START)).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Start 6 runs" }));
    await waitFor(() => expect(server.count(START)).toBe(2));
    expect(server.calls.at(-1)?.body).toMatchObject({ estimate_hash: hash("f") });
  });

  it("offers to wait for left over quota only when the owner lets Holt use it", async () => {
    const WAIT = "POST /api/arena/waiting";
    const waiting = {
      id: RUNNING.id,
      task_id: "s-env-template",
      setup_count: 2,
      repeats: 3,
      created_at: new Date().toISOString(),
      reason: "too_big",
    };
    const REMOVE = `DELETE /api/arena/waiting/${waiting.id}`;
    const server = serve({ "POST /api/arena/estimate": ESTIMATE });
    open("/arena/new");
    await choose();
    seeCost();
    await screen.findByRole("button", { name: "Start 6 runs" });
    expect(screen.queryByRole("button", { name: "Start when quota is left over" })).toBeNull();
    cleanup();

    const list = { matches: [], waiting: [waiting], leftover: true };
    server.set("GET /api/arena/matches", list);
    server.set(WAIT, () => Response.json(list, { status: 201 }));
    server.set(REMOVE, { ...list, waiting: [] });
    open("/arena/new");
    await choose();
    seeCost();
    fireEvent.click(await screen.findByRole("button", { name: "Start when quota is left over" }));
    const section = await screen.findByRole("region", { name: "Waiting for left over quota" });
    expect(within(section).getByText("It may not fit in what is left")).toBeTruthy();
    expect(server.calls.find(({ route }) => route === WAIT)?.body).toMatchObject({
      estimate_hash: ESTIMATE.estimate_hash,
      repeats: 3,
    });
    expect(server.count(START)).toBe(0);
    fireEvent.click(within(section).getByRole("button", { name: /^Remove/ }));
    await waitFor(() => expect(server.count(REMOVE)).toBe(1));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Waiting for left over quota" })).toBeNull(),
    );
  });

  it("cannot start where matches are not turned on", async () => {
    serve({
      "POST /api/arena/estimate": {
        ...ESTIMATE,
        status: "unknown",
        total_cost_usd: null,
        total_tokens: null,
        setups: ESTIMATE.setups.map((setup) => ({
          ...setup,
          sample_count: 0,
          estimated_cost_usd: null,
          estimated_tokens: null,
          estimated_duration_ms: null,
          unavailable_reason: "No Arena runner is configured.",
        })),
      },
    });
    open("/arena/new");
    await choose();
    seeCost();
    expect(await screen.findByRole("heading", { name: "This match cannot start" })).toBeTruthy();
    expect(screen.getByText("Matches are not turned on in this Holt’s server yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Start/ })).toBeNull();
  });

  it("waits for the match that is running", async () => {
    serve({ ...matches(RUNNING), "POST /api/arena/estimate": ESTIMATE });
    open("/arena/new");
    await choose();
    seeCost();
    expect(await screen.findByText(/Another match is running/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Start 6 runs" }).disabled).toBe(
      true,
    );
  });

  it("says what is missing, and takes over an earlier match's choices", async () => {
    const server = serve();
    open("/arena/new?task=m-mini-kv&setup=codex&repeats=5");
    expect((await screen.findByLabelText<HTMLSelectElement>("Task")).value).toBe("m-mini-kv");
    expect(screen.getByLabelText<HTMLInputElement>("Runs for each setup").value).toBe("5");
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Codex/ }).checked).toBe(true);
    seeCost();
    expect(screen.getByRole("alert").textContent).toBe("Choose at least two setups.");
    expect(server.count("POST /api/arena/estimate")).toBe(0);
  });

  it("adds a setup and comes back with it chosen", async () => {
    const server = serve({
      "GET /api/arena/recipes": { recipes: [RECIPES[2]] },
      "POST /api/arena/recipes": () => Response.json({ recipe: RECIPES[0] }, { status: 201 }),
    });
    open("/arena/new?setup=codex");
    fireEvent.click(await screen.findByRole("link", { name: "Add a setup" }));
    expect(screen.queryByRole("option", { name: "Default model" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Effort"), { target: { value: "high" } });
    fireEvent.click(screen.getByRole("button", { name: "Save setup" }));
    const added = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: /Opus on its own/,
    });
    expect(added.checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Codex/ }).checked).toBe(true);
    expect(server.calls.find(({ route }) => route === "POST /api/arena/recipes")?.body).toEqual({
      id: "opus-5-5-high-effort",
      name: "Opus 5.5, high effort",
      tool: "claude",
      provider_account: "claude",
      model: "opus",
      effort: "high",
      skill_files: [],
      helper_agents: [],
    });
  });

  it("supports custom provider account names using provider kind when adding a setup", async () => {
    const server = serve({
      "GET /api/arena/recipes": { recipes: [] },
      "GET /api/chat/models": {
        providers: [
          {
            provider: "claude-work",
            kind: "claude",
            label: "Claude Work",
            models: [
              {
                id: "opus",
                display_name: "Opus",
                supported_efforts: ["high"],
              },
            ],
            default_model: "opus",
            default_effort: null,
            source: "cli",
          },
        ],
        last_choice: null,
      },
      "POST /api/arena/recipes": () => Response.json({ recipe: RECIPES[0] }, { status: 201 }),
    });
    open("/arena/setups/new");
    fireEvent.click(await screen.findByRole("button", { name: "Save setup" }));
    await screen.findByRole("heading", { name: "New match" });
    expect(server.calls.find(({ route }) => route === "POST /api/arena/recipes")?.body).toEqual({
      id: "opus",
      name: "Opus",
      tool: "claude",
      provider_account: "claude-work",
      model: "opus",
      skill_files: [],
      helper_agents: [],
    });
  });

  it("renders Overview contenders without N+1 detail fetches when inline contenders are present", async () => {
    const server = serve({ ...matches(FINISHED, RUNNING), "GET /api/arena/results": WON });
    open("/arena");
    expect(await screen.findByText("Opus on its own: 3 of 3 passed")).toBeTruthy();
    expect(server.count(`GET /api/arena/matches/${FINISHED.id}`)).toBe(0);
    expect(server.count(`GET /api/arena/matches/${RUNNING.id}`)).toBe(0);
  });

  it("lists setups and saves edits as a new version with skill files and helper agents", async () => {
    const existing = RECIPES[0]!;
    const v2 = {
      ...existing,
      version: 2,
      skill_files: [{ path: "SKILL.md", content: "Use strict types" }],
      helper_agents: [{ name: "reviewer", model: "haiku", role: "Code review" }],
    };
    const server = serve({
      "GET /api/arena/recipes/opus-high": { recipe: existing, versions: [existing] },
      "PUT /api/arena/recipes/opus-high": () => Response.json({ recipe: v2 }, { status: 201 }),
    });
    open("/arena/setups");
    expect(await screen.findByRole("heading", { name: "Setups" })).toBeTruthy();
    const editLinks = screen.getAllByRole("link", { name: "Edit" });
    fireEvent.click(editLinks[0]!);
    expect(await screen.findByRole("heading", { name: "Opus on its own (v1)" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Version history" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add skill file" }));
    fireEvent.change(screen.getByLabelText("File path"), { target: { value: "SKILL.md" } });
    fireEvent.change(screen.getByLabelText("Content"), { target: { value: "Use strict types" } });
    fireEvent.click(screen.getByRole("button", { name: "Add helper agent" }));
    fireEvent.change(screen.getByLabelText("Helper name"), { target: { value: "reviewer" } });
    fireEvent.change(screen.getByLabelText("Helper model"), { target: { value: "haiku" } });
    fireEvent.change(screen.getByLabelText("Role (optional)"), {
      target: { value: "Code review" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save as v2" }));
    expect(await screen.findByRole("heading", { name: "Setups" })).toBeTruthy();
    expect(
      server.calls.find(({ route }) => route === "PUT /api/arena/recipes/opus-high")?.body,
    ).toEqual({
      name: "Opus on its own",
      tool: "claude",
      provider_account: "claude",
      model: "opus",
      effort: "high",
      skill_files: [{ path: "SKILL.md", content: "Use strict types" }],
      helper_agents: [{ name: "reviewer", role: "Code review", model: "haiku" }],
    });
  });
});
