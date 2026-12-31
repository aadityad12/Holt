// @vitest-environment jsdom
import type { ArenaMatchDetailDto } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArenaPage } from "../src/arena/ArenaPage.js";
import { ARENA_POLL_MS } from "../src/arena/common.js";
import { ESTIMATE_DELAY_MS } from "../src/arena/NewMatch.js";
import {
  answers,
  BROKEN,
  estimate,
  evidence,
  FINISHED,
  hash,
  many,
  match,
  matchId,
  MODELS,
  RECIPES,
  results,
  RESULTS,
  run,
  RUNNING,
  summary,
  TASKS,
  unfinished,
  UNCHECKED,
} from "./fixtures/arena.js";

type Answer = unknown | ((body: unknown) => Response | Promise<Response>);

const IDLE = [UNCHECKED, BROKEN, FINISHED];
const ESTIMATE = "POST /api/arena/estimate";
const START = "POST /api/arena/matches";
const MATCHES = "GET /api/arena/matches";

/** A server with the finished matches of the fixture, what the test adds, and the requests it got. */
function serve(over: Record<string, Answer> = {}, matches: ArenaMatchDetailDto[] = IDLE) {
  const table: Record<string, Answer> = {
    ...answers(matches),
    [ESTIMATE]: (body: never) => Response.json(estimate(body)),
    ...over,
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
    bodies: (route: string) => calls.filter((call) => call.route === route).map(({ body }) => body),
    set: (route: string, answer: Answer) => {
      table[route] = answer;
    },
  };
}

let place = "";
let go: ReturnType<typeof useNavigate>;
function Place() {
  go = useNavigate();
  const { pathname, search } = useLocation();
  place = pathname + search;
  return null;
}

function open(path: string): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Place />
      <Routes>
        <Route path="/arena/*" element={<ArenaPage onUnauthorized={vi.fn()} />} />
      </Routes>
    </MemoryRouter>,
  );
}

const refuse = (status: number, body: object) => () => Response.json(body, { status });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const follow = (name: string | RegExp) => fireEvent.click(screen.getByRole("link", { name }));
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const heading = (name: string | RegExp) => screen.findByRole("heading", { name });
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const href = (name: string | RegExp) => screen.getByRole("link", { name }).getAttribute("href");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Arena results", () => {
  const ENV = `s-env-template@${hash("a")}`;
  const unfold = (label: string | RegExp) => {
    fireEvent.click(screen.getByText(label));
    // jsdom opens it, and tells of it a task later.
    return waitFor(() => expect(screen.getByText(label).closest("details")!.open).toBe(true));
  };

  it("shows what runs, then the answer, the table, the folded chart and the matches", async () => {
    const server = serve({}, [RUNNING, ...IDLE]);
    open(`/arena?show=${ENV}`);
    const answer = await heading("Best score: Opus 5.6, 92% of tests at $1.40 a run.");
    const strip = await screen.findByText("Opus 5.6 working and GPT-6.3 Astra testing the result");
    const order = [
      strip,
      answer,
      screen.getByText("Early result · 3 runs each"),
      screen.getByRole("table", { name: /typical run, best/ }),
      screen.getByText("Result vs. usage"),
      screen.getByRole("heading", { name: "Matches" }),
    ];
    for (const [index, element] of order.slice(1).entries()) {
      expect(
        order[index]!.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    expect(screen.queryByRole("figure")).toBeNull();
    expect(href("Watch")).toBe(`/arena/${RUNNING.id}`);
    expect(href("New match")).toBe("/arena/new");
    // Only the match that runs is asked for by itself.
    expect(
      server.calls.filter(({ route }) => route.startsWith(`${MATCHES}/`)).map(({ route }) => route),
    ).toEqual([`${MATCHES}/${RUNNING.id}`]);
    follow("Tasks");
    expect(href("Match running")).toBe(`/arena/${RUNNING.id}`);
    expect(screen.queryByRole("link", { name: "Watch" })).toBeNull();
  });

  it("starts with the task of the last match that ended with a result", async () => {
    const broke = { status: "failed", failure: "runner_error" } as const;
    const failed = match("6", [unfinished("opus-high", 1, { ...broke, of: TASKS[2]! })]);
    serve({}, [RUNNING, failed, BROKEN, FINISHED]);
    open("/arena");
    const filter = await screen.findByLabelText<HTMLSelectElement>("Results for");
    expect(filter.value).toBe(`s-log-rollup@${hash("b")}`);
    expect([...filter.querySelectorAll("optgroup")].map(({ label }) => label)).toEqual([
      "Tasks",
      "Task types",
    ]);
  });

  it("shows the numbers of one task and its matches, or all", async () => {
    serve();
    open(`/arena?show=${ENV}`);
    const filter = await screen.findByLabelText("Results for");
    expect(href("See the task")).toBe("/arena/tasks/s-env-template");
    const columns = () =>
      within(screen.getByRole("table", { name: /best result first/ }))
        .getAllByRole("columnheader")
        .map(({ textContent }) => textContent);
    expect(columns()).toEqual(["Setup", "Tests passed", "Successful runs", "API cost", "Time"]);
    expect(screen.getAllByRole("link", { name: /days? ago$/ })).toHaveLength(1);

    fireEvent.change(filter, { target: { value: `s-log-rollup@${hash("b")}` } });
    await screen.findByText("2 broken runs excluded.");
    expect(screen.getByRole("row", { name: /ago/ }).textContent).toContain("2 broken runs");
    expect(screen.queryByText("Finished")).toBeNull();
    press("All matches (3)");
    await heading("All matches");
    expect(place).toContain("matches=all");
    expect(href("Env file parser")).toBe(`/arena/${FINISHED.id}`);

    // Nothing to draw where nothing is graded, and no other task's matches.
    fireEvent.change(filter, { target: { value: `own-settings-page@${hash("e")}` } });
    await heading("No automated check. Compare the work in each match.");
    expect(columns()).toEqual(["Setup", "Runs", "API cost", "Time"]);
    expect(screen.queryByText("Result vs. usage")).toBeNull();
    expect(place).not.toContain("matches=all");

    fireEvent.change(filter, { target: { value: "bulk-implementation.S" } });
    await screen.findByText("Early result · 10 runs each over 2 tasks");
    expect(screen.getByRole("link", { name: "Request log summary" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Rewrite the settings page intro" })).toBeNull();
  });

  it("does not show another task's results for one that has none", async () => {
    const late = unfinished("codex", 1, { of: TASKS[2]!, status: "cancelled" });
    const stopped = { ...match("6", [late]), status: "cancelled" as const };
    serve({}, [stopped, ...IDLE]);
    open(`/arena?show=m-mini-kv@${hash("c")}`);
    expect(await screen.findByText("No completed results for this task yet.")).toBeTruthy();
    expect(screen.getByLabelText<HTMLSelectElement>("Results for").selectedOptions[0]!.text).toBe(
      "Key-value store that survives a crash",
    );
    expect(screen.getAllByRole("table")).toHaveLength(1);
    expect(screen.getByRole("row", { name: /ago/ }).textContent).toContain("Cancelled");
  });

  it("says how many runs a number is from, where some have none", async () => {
    const partly = match("6", [
      run("opus-high", 1, { cost: 1 }),
      run("opus-high", 2, { cost: null }),
      run("codex", 1, { cost: null }),
    ]);
    serve({ "GET /api/arena/results": results([partly]) }, [partly]);
    open("/arena");
    const table = await screen.findByRole("table", { name: /best result first/ });
    expect(within(table).getByRole("row", { name: /^Opus/ }).textContent).toContain(
      "$1.00 1 of 2 runs",
    );
    expect(within(table).getByRole("row", { name: /^GPT/ }).textContent).toContain("Unknown");
  });

  it("draws each setup as a named point once opened, by any usage it can compare", async () => {
    serve();
    open("/arena?show=bulk-implementation.S");
    await screen.findByText("Result vs. usage");
    await unfold("Result vs. usage");
    const chart = await screen.findByRole("figure", { name: "Result vs. usage" });
    const points = () => within(chart).getAllByRole("img");
    expect(points()).toHaveLength(4);
    const codex = within(chart).getByRole("img", {
      name: "GPT-6.3 Astra: result 77%, $0.92 a run",
    });
    // By keyboard as with the mouse.
    expect(chart.textContent).toContain("Higher scores are better. Lower usage is farther left.");
    fireEvent.focus(codex);
    expect(within(chart).getByText(/result 77%, \$0\.92 a run\./)).toBeTruthy();

    fireEvent.click(within(chart).getByRole("button", { name: /^5-hour/ }));
    expect(points()).toHaveLength(3);
    expect(within(chart).getByText("No reading: Gemini 3.5 Flash")).toBeTruthy();
    cleanup();

    // One point is no comparison: Gemini has no reading of a limit.
    serve();
    open(`/arena?show=s-log-rollup@${hash("b")}`);
    await screen.findByText("Result vs. usage");
    await unfold("Result vs. usage");
    await screen.findByRole("figure");
    expect(screen.queryByRole("button", { name: /^5-hour/ })).toBeNull();
  });

  it("draws the chart as wide as its place at once, without waiting for a resize", async () => {
    const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(300);
    try {
      serve();
      open("/arena?show=bulk-implementation.S");
      await screen.findByText("Result vs. usage");
      await unfold("Result vs. usage");
      const plot = await screen.findByRole("group", { name: "API cost of a run, by result" });
      expect(plot.getAttribute("width")).toBe("300");
    } finally {
      width.mockRestore();
    }
  });

  it("says when the results are from before, and offers another try", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const RESULT = "GET /api/arena/results";
    const server = serve({}, [RUNNING, ...IDLE]);
    open("/arena");
    await screen.findByLabelText("Results for");
    server.set(RESULT, refuse(500, {}));
    server.set(MATCHES, {
      matches: [{ ...summary(RUNNING), completed_runs: 3 }, ...IDLE.map(summary)],
    });
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS));
    const stale = "Couldn’t refresh the results. These are from before.";
    expect(await screen.findByText(stale)).toBeTruthy();
    expect(screen.getByLabelText("Results for")).toBeTruthy();
    server.set(RESULT, RESULTS);
    press("Try again");
    await waitFor(() => expect(screen.queryByText(stale)).toBeNull());
  });

  it("starts with three steps and their state", async () => {
    serve({ "GET /api/arena/recipes": { recipes: [RECIPES[0]] } }, []);
    open("/arena");
    await heading("Find out which setup does your work best, and for how much");
    const [setups, tasks, start] = screen.getAllByRole("listitem");
    expect(setups!.textContent).toContain("You have one: Opus 5.6.");
    expect(setups!.dataset["done"]).toBe("false");
    expect(within(setups!).getByRole("link").className).toBe("btn-primary");
    expect(tasks!.dataset["done"]).toBe("true");
    expect(within(start!).getByRole("link", { name: "Set up a match" })).toBeTruthy();
  });

  it("says Arena is absent, or offers another try after a failure", async () => {
    serve({ "GET /api/arena/tasks": undefined, "GET /api/arena/recipes": undefined });
    open("/arena");
    expect(await screen.findByText("Arena is not available on this Holt.")).toBeTruthy();
    cleanup();

    const server = serve({ [MATCHES]: refuse(500, { error: "internal" }) });
    open("/arena");
    expect(await screen.findByText("Unable to load the matches.")).toBeTruthy();
    server.set(MATCHES, { matches: [] });
    press("Try again");
    await heading(/^Find out which setup/);
  });

  it("lists the matches that wait, why, and takes one off", async () => {
    const waiting = {
      id: matchId("9"),
      task_id: "m-mini-kv",
      setup_count: 2,
      repeats: 3,
      created_at: new Date().toISOString(),
      reason: "too_big",
    };
    const list = { matches: IDLE.map(summary), waiting: [waiting], leftover: false };
    const REMOVE = `DELETE /api/arena/waiting/${waiting.id}`;
    const server = serve({ [MATCHES]: list, [REMOVE]: refuse(500, {}) });
    open("/arena");
    const section = await screen.findByRole("region", { name: "Waiting for spare quota" });
    expect(section.textContent).toContain("It may not fit in what is left.");
    expect(section.textContent).toContain("Automatic starts are off.");
    expect(href("Turn them on in Limits")).toBe("/usage/limits");
    press(/^Remove/);
    expect(await within(section).findByText("Unable to remove the match.")).toBeTruthy();
    server.set(REMOVE, { ...list, waiting: [] });
    press(/^Remove/);
    await waitFor(() => expect(section.isConnected).toBe(false));
    cleanup();

    server.set(MATCHES, { ...list, waiting: [waiting, { ...waiting, id: matchId("8") }] });
    open("/arena");
    expect((await screen.findByText("Waiting (2)")).closest("details")!.open).toBe(false);
  });
});

describe("Arena tasks", () => {
  it("lists them with the best result, and a filter only when there are many", async () => {
    const server = serve();
    open("/arena/tasks");
    const row = await screen.findByRole("row", { name: /Env file parser/ });
    await waitFor(() => expect(row.textContent).toContain("92% Opus 5.6"));
    expect(screen.getByRole("row", { name: /Key-value store/ }).textContent).toContain(
      "Not run yet",
    );
    expect(screen.queryByLabelText("Kind")).toBeNull();
    cleanup();

    server.set("GET /api/arena/tasks", {
      tasks: [
        ...TASKS,
        ...["b", "c"].flatMap((copy) =>
          TASKS.map((task) => ({ ...task, id: `${task.id}-${copy}` })),
        ),
      ],
    });
    open("/arena/tasks");
    fireEvent.change(await screen.findByLabelText("Kind"), { target: { value: "refactor" } });
    expect(screen.getAllByRole("row")).toHaveLength(4);
  });

  it("shows what the setup is told and how it is judged, and leads back", async () => {
    serve();
    open("/arena/tasks");
    fireEvent.click(await screen.findByRole("link", { name: "Env file parser" }));
    expect(await screen.findByText(/a tool that reads an env file/)).toBeTruthy();
    expect(screen.getByText(/Holt runs 16 test cases the setup never saw/)).toBeTruthy();
    expect(href("Run a match")).toBe("/arena/new?task=s-env-template");
    // Only the owner's own tasks can go.
    expect(screen.queryByRole("button", { name: "Delete this task" })).toBeNull();
    follow("Run a match");
    await heading("New match");
    follow("Task");
    await waitFor(() => expect(place).toBe("/arena/tasks/s-env-template"));
    follow("Tasks");
    expect(place).toBe("/arena/tasks");
  });

  it("deletes the owner's own task after a second step", async () => {
    const DELETE = "DELETE /api/arena/tasks/own-settings-page";
    const server = serve({ [DELETE]: { tasks: TASKS.slice(0, 4) } });
    open("/arena/tasks/own-settings-page");
    fireEvent.click(await screen.findByRole("button", { name: "Delete this task" }));
    press("Keep it");
    expect(document.activeElement?.textContent).toBe("Delete this task");
    press("Delete this task");
    expect(server.count(DELETE)).toBe(0);
    press("Yes, delete it");
    await waitFor(() => expect(place).toBe("/arena/tasks"));
    expect(server.count(DELETE)).toBe(1);
  });

  it("makes a task from the owner's own work", async () => {
    const CREATE = "POST /api/arena/tasks";
    const server = serve({
      [CREATE]: { task: TASKS[4], instructions: "Do it", files: [] },
    });
    open("/arena/tasks/new");
    const save = await screen.findByRole("button", { name: "Save task" });
    const refused = (text: string) => {
      fireEvent.click(save);
      expect(screen.getByRole("alert").textContent).toBe(text);
    };
    refused("Give the task a title.");
    type("Title", " Fix the header ");
    refused("Say what to do.");
    type(/^What to do/, "Make it smaller.");
    refused("Give the command that must succeed, or choose to compare the results yourself.");
    type("Command", 'npm "test');
    refused("The command has a quote that is not closed.");
    type("Command", `node ${"x ".repeat(32)}`);
    refused("The command has 33 parts, and 32 are the most. Put it in a script of the project.");
    expect(document.activeElement).toBe(screen.getByLabelText("Command"));
    expect(button("Save task").disabled).toBe(false);
    type("Command", `npm ""`);
    refused("A part of the command is empty or too long.");
    type("Command", "npm test");
    type(/^Start at/, "--upload-pack=x");
    refused("Start at must be a branch, a tag or a commit.");
    type(/^Start at/, "main");
    press("Add a hidden file");
    type("Hidden file, path in the project", "test/new.test.mjs");
    type("Content", "ok");
    expect(server.count(CREATE)).toBe(0);
    fireEvent.click(save);
    await heading("Rewrite the settings page intro");
    const task = {
      title: "Fix the header",
      summary: "",
      tier: "S",
      kind: "bulk-implementation",
      time_limit_seconds: 600,
      project_id: "p1",
      start_at: "main",
      instructions: "Make it smaller.",
      check_command: ["npm", "test"],
      hidden_files: [{ path: "test/new.test.mjs", content: "ok" }],
    };
    expect(server.bodies(CREATE)).toEqual([task]);
    cleanup();

    open("/arena/tasks/new");
    await screen.findByRole("button", { name: "Save task" });
    type("Title", "Fix the header");
    type(/^What to do/, "Make it smaller.");
    fireEvent.click(screen.getByRole("radio", { name: /Compare the results myself/ }));
    server.set(CREATE, refuse(400, { error: "invalid", message: "This project has no commit." }));
    press("Save task");
    expect(await screen.findByText("This project has no commit.")).toBeTruthy();
    expect(server.bodies(CREATE)[1]).toMatchObject({ check_command: null, hidden_files: [] });
  });
});

const ready = async (name: string | RegExp = "Start 6 runs") => {
  await waitFor(() => expect(button(name).disabled).toBe(false));
  return button(name);
};

describe("a new Arena match", () => {
  const path = "/arena/new?task=s-env-template&setup=opus-high@1&setup=sonnet-team@2&repeats=3";
  const request = {
    task_id: "s-env-template",
    setups: [
      { recipe_id: "opus-high", recipe_version: 1 },
      { recipe_id: "sonnet-team", recipe_version: 2 },
    ],
    repeats: 3,
  };
  it("starts nothing before the owner has seen the estimate and presses Start", async () => {
    const server = serve({
      [START]: () => Response.json({ match: RUNNING }, { status: 201 }),
      [`${MATCHES}/${RUNNING.id}`]: { match: RUNNING },
    });
    open("/arena/new");
    // A small task comes first, and is the one chosen.
    const first = await screen.findByRole<HTMLInputElement>("radio", { name: /^Env file parser/ });
    expect(first.checked).toBe(true);
    expect(button("Start").disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /^Opus 5\.6/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /^Sonnet 5\.6/ }));
    expect(button("Start 6 runs").disabled).toBe(true);
    const start = await ready();
    expect(screen.getByText("About $5.61")).toBeTruthy();
    expect(
      screen.getByText(/^Opus 5\.6 and Sonnet 5\.6 with a reviewer use the same account/),
    ).toBeTruthy();
    // 3 runs of 4% and 3 of 1.5%, from the results of this task.
    expect(screen.getByText("Claude 5-hour limit").nextSibling?.textContent).toBe("About 16.5%");
    expect(server.count(START)).toBe(0);
    fireEvent.click(start);
    await heading("2 of 6 runs done.");
    expect(server.bodies(START)).toEqual([{ ...request, estimate_hash: hash("e") }]);
  });

  it("asks for the estimate once the choices stand still, and drops one that is out of date", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const slow: ((response: Response) => void)[] = [];
    const server = serve();
    open(path);
    await ready();
    const asked = server.count(ESTIMATE);
    server.set(ESTIMATE, () => new Promise<Response>((resolve) => slow.push(resolve)));
    const repeats = (meaning: string) =>
      fireEvent.click(screen.getByRole("radio", { name: new RegExp(meaning) }));
    for (const meaning of ["steadier", "Enough", "quick"]) repeats(meaning);
    // Until the new one is in, the old one starts nothing.
    expect(button("Start 2 runs").disabled).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(ESTIMATE_DELAY_MS));
    expect(server.count(ESTIMATE)).toBe(asked + 1);
    repeats("steadier");
    await act(() => vi.advanceTimersByTimeAsync(ESTIMATE_DELAY_MS));
    await act(async () => {
      slow[1]!(Response.json(estimate({ ...request, repeats: 5 })));
      slow[0]!(Response.json(estimate({ ...request, repeats: 1 })));
    });
    expect(await screen.findByText("About $9.35")).toBeTruthy();
    expect(button("Start 10 runs").disabled).toBe(false);
  });

  it("shows a changed estimate and asks again", async () => {
    const changed = { ...estimate(request), estimate_hash: hash("f"), total_cost_usd: 14.5 };
    const server = serve({
      [START]: refuse(409, { error: "estimate_changed", message: "x", estimate: changed }),
    });
    open(path);
    fireEvent.click(await ready());
    expect(await screen.findByText("About $14.50")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("The estimate has changed");
    expect(server.count(START)).toBe(1);
    fireEvent.click(await ready());
    await waitFor(() => expect(server.count(START)).toBe(2));
    expect(server.bodies(START)[1]).toMatchObject({ estimate_hash: hash("f") });
  });

  it("offers to wait for left over quota only when the owner lets Holt use it", async () => {
    const WAIT = "POST /api/arena/waiting";
    const LATER = "Start when quota is left over";
    const server = serve({ [MATCHES]: { matches: IDLE.map(summary), leftover: false } });
    open(path);
    await ready();
    expect(screen.queryByRole("button", { name: LATER })).toBeNull();
    cleanup();

    const list = { matches: IDLE.map(summary), waiting: [], leftover: true };
    server.set(MATCHES, list);
    server.set(WAIT, () => Response.json(list, { status: 201 }));
    open(path);
    fireEvent.click(await ready(LATER));
    await waitFor(() => expect(place).toBe("/arena"));
    expect(server.bodies(WAIT)).toEqual([{ ...request, estimate_hash: hash("e") }]);
    expect(server.count(START)).toBe(0);
  });

  it("says why a setup cannot run, and does not start", async () => {
    serve({
      [ESTIMATE]: (body: never) =>
        Response.json(estimate(body, { "opus-high": "The Claude sign-in has ended." })),
    });
    open(path);
    expect(await screen.findByText("The Claude sign-in has ended.")).toBeTruthy();
    expect(href("Open the setup")).toBe("/arena/setups/opus-high");
    expect(button("Start 6 runs").disabled).toBe(true);
    expect(button("Start when quota is left over").disabled).toBe(true);
    expect(screen.getByRole("checkbox", { name: /^Opus 5\.6.*Cannot run now/ })).toBeTruthy();
  });

  it("keeps every one of some quick changes, and goes back to earlier ones", async () => {
    const server = serve();
    open("/arena/new");
    const box = (name: RegExp) => screen.getByRole<HTMLInputElement>("checkbox", { name });
    await screen.findByRole("checkbox", { name: /^Opus/ });
    // The router takes over an address later than a click, so nothing is drawn between these.
    act(() => {
      fireEvent.click(box(/^Opus/));
      fireEvent.click(box(/^Sonnet/));
      fireEvent.click(box(/^GPT/));
      fireEvent.click(screen.getByRole("radio", { name: /^Key-value/ }));
      fireEvent.click(screen.getByRole("radio", { name: /steadier/ }));
      fireEvent.click(box(/^Sonnet/));
    });
    expect([/^Opus/, /^Sonnet/, /^GPT/].map((name) => box(name).checked)).toEqual([
      true,
      false,
      true,
    ]);
    await waitFor(() =>
      expect(place).toBe("/arena/new?task=m-mini-kv&setup=opus-high%401&setup=codex%401&repeats=5"),
    );
    await ready("Start 10 runs");
    expect(server.bodies(ESTIMATE).at(-1)).toMatchObject({ task_id: "m-mini-kv", repeats: 5 });

    // An address that did not come from this page is taken over.
    act(() => void go("/arena/new?setup=gemini"));
    await waitFor(() => expect(box(/^Gemini/).checked).toBe(true));
    expect(box(/^Opus/).checked).toBe(false);
    act(() => void go(-1));
    await waitFor(() => expect(box(/^Opus/).checked).toBe(true));
    expect(place).toContain("setup=opus-high%401&setup=codex%401&repeats=5");
  });

  it("asks for the chosen task, and about each setup once", async () => {
    const server = serve({
      [ESTIMATE]: (body: { task_id: string }) =>
        Response.json(
          estimate(
            body as never,
            body.task_id === "m-mini-kv" ? { codex: "The sign-in ends too soon." } : {},
          ),
        ),
    });
    const asked = () =>
      (server.bodies(ESTIMATE) as { task_id: string; setups: { recipe_id: string }[] }[]).map(
        ({ task_id, setups }) => [task_id, ...setups.map(({ recipe_id }) => recipe_id)],
      );
    open("/arena/new?task=m-mini-kv&setup=opus-high");
    await screen.findByRole("checkbox", { name: /^GPT.*Cannot run now/ });
    await screen.findByRole("checkbox", { name: /^Opus.*Ready/ });
    expect(asked()).toEqual([
      ["m-mini-kv", "sonnet-team", "codex", "gemini"],
      ["m-mini-kv", "opus-high"],
    ]);
    // What was said of one task is not shown for another.
    fireEvent.click(screen.getByRole("radio", { name: /^Env file parser/ }));
    expect(screen.queryByText("Cannot run now")).toBeNull();
    await screen.findByRole("checkbox", { name: /^Opus.*Ready/ });
    expect(asked()).toHaveLength(4);
    fireEvent.click(screen.getByRole("radio", { name: /^Key-value/ }));
    await waitFor(() => expect(asked()).toHaveLength(5));
    expect(asked()[4]).toEqual(["m-mini-kv", "opus-high"]);
  });

  it("waits for the match that is running", async () => {
    serve({}, [RUNNING, ...IDLE]);
    open(path);
    await ready("Start when quota is left over");
    expect(button("Start 6 runs").disabled).toBe(true);
    expect(href("Watch it")).toBe(`/arena/${RUNNING.id}`);
  });

  it("says in plain words why the server did not start it", async () => {
    serve({ [START]: refuse(503, { error: "runner_unavailable", message: "x" }) });
    open(path);
    fireEvent.click(await ready());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Matches are not turned on in this Holt’s server yet.",
    );
  });

  it("shows a failed estimate and tries again", async () => {
    const server = serve({ [ESTIMATE]: refuse(500, {}) });
    open(path);
    expect(await screen.findByText("Unable to work out the cost.")).toBeTruthy();
    expect(button("Start 6 runs").disabled).toBe(true);
    server.set(ESTIMATE, (body: never) => Response.json(estimate(body)));
    press("Try again");
    await ready();
  });

  it("does not make up a cost it does not know", async () => {
    serve();
    open("/arena/new?setup=gemini&setup=opus-high");
    expect(await screen.findByText("At least $4.20")).toBeTruthy();
    expect(screen.getByText("Never run")).toBeTruthy();
    expect(screen.getByText("Not known yet")).toBeTruthy();
    cleanup();
    open("/arena/new?setup=gemini");
    expect(await screen.findByText("Cost not known yet")).toBeTruthy();
  });

  it("keeps the versions of a link, and leaves out what it does not know", async () => {
    const server = serve();
    open("/arena/new?task=nope&setup=sonnet-team@1&setup=gone&setup=%3Cb%3E&repeats=999");
    const old = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: /^Sonnet 5\.6 with a reviewer \(version 1\)/,
    });
    expect(old.checked).toBe(true);
    await ready("Start 3 runs");
    expect(server.bodies(ESTIMATE).at(-1)).toEqual({
      task_id: "s-env-template",
      setups: [{ recipe_id: "sonnet-team", recipe_version: 1 }],
      repeats: 3,
    });
  });

  it("adds a setup and comes back with it chosen", async () => {
    const CREATE = "POST /api/arena/recipes";
    const server = serve({
      [CREATE]: () => Response.json({ recipe: RECIPES[0] }, { status: 201 }),
    });
    open("/arena/new?setup=codex");
    fireEvent.click(await screen.findByRole("link", { name: "Add a setup" }));
    // A setup names its model, so that later runs use the same one.
    expect(screen.queryByRole("option", { name: "Default model" })).toBeNull();
    type("Effort", "high");
    press("Save setup");
    const added = await screen.findByRole<HTMLInputElement>("checkbox", { name: /^Opus 5\.6/ });
    expect(added.checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /^GPT/ }).checked).toBe(true);
    expect(server.bodies(CREATE)).toEqual([
      {
        id: "opus-5-6-high-effort",
        name: "Opus 5.6, high effort",
        tool: "claude",
        provider_account: "claude",
        model: "opus",
        effort: "high",
        skill_files: [],
        helper_agents: [],
      },
    ]);
  });
});

describe("Arena match page", () => {
  const pane = (name: string) => screen.getByRole("region", { name });
  const pressed = (group: string) =>
    within(screen.getByRole("group", { name: group }))
      .getAllByRole("button", { pressed: true })
      .map(({ textContent }) => textContent);

  it("says what this match saw, then its numbers, and asks for no other results", async () => {
    const server = serve();
    open(`/arena/${FINISHED.id}`);
    await heading("Best score: Opus 5.6, 92% of tests at $1.40 a run.");
    const codex = screen.getByRole("row", { name: /^GPT-6\.3 Astra 77%/ });
    expect(codex.textContent).toBe("GPT-6.3 Astra77%1 of 3$0.924 min 12 s");
    expect(href("All results")).toBe(`/arena?show=s-env-template@${hash("a")}`);
    expect(server.count("GET /api/arena/results")).toBe(0);
    expect(href("Run again")).toBe(
      "/arena/new?task=s-env-template&setup=opus-high%401&setup=sonnet-team%402&setup=codex%401&repeats=3",
    );
    expect(screen.getByText("Match details").closest("details")!.open).toBe(false);
    expect(screen.getByText("Total API cost").nextSibling?.textContent).toBe("$8.54");
    expect(href("Add runs of GPT-6.3 Astra")).toBe(
      "/arena/new?task=s-env-template&setup=codex%401&repeats=3",
    );
  });

  it("shows the same part of the same run of two setups by name, and keeps it in the address", async () => {
    const server = serve();
    open(`/arena/${FINISHED.id}`);
    await waitFor(() => expect(screen.getAllByText("src/parse.mjs")).toHaveLength(2));
    expect(pane("Opus 5.6").textContent).toContain("16 of 16$1.40 · 3 min 36 s");
    expect(pane("Sonnet 5.6 with a reviewer").textContent).toContain("14 of 16$0.47");
    expect(pressed("What to show")).toEqual(["Code"]);

    press("Answer");
    await waitFor(() => expect(screen.getAllByText(/^The parser reads names/)).toHaveLength(2));
    press("Run 2: Opus 5.6 13 of 16, Sonnet 5.6 with a reviewer 13 of 16");
    await waitFor(() => expect(pane("Opus 5.6").textContent).toContain("13 of 16$1.57"));
    expect(pane("Sonnet 5.6 with a reviewer").textContent).toContain("13 of 16$0.53");
    type("Second setup to compare", "codex@1");
    await waitFor(() =>
      expect(pane("GPT-6.3 Astra").textContent).toContain("Out of time, 9 of 16"),
    );
    expect(screen.getByText("Run 2 of 3")).toBeTruthy();
    expect(place).toBe(`/arena/${FINISHED.id}?tab=answer&run=2&right=codex%401`);
    // One setup is not compared with itself.
    const first = screen.getByLabelText<HTMLSelectElement>("First setup to compare");
    expect([...first.options].filter(({ disabled }) => disabled).map(({ text }) => text)).toEqual([
      "GPT-6.3 Astra",
    ]);

    fireEvent.click(screen.getByRole("link", { name: "Steps and usage of GPT-6.3 Astra, run 2" }));
    await heading("GPT-6.3 Astra, run 2 of 3");
    follow("Match");
    await waitFor(() => expect(pane("GPT-6.3 Astra").textContent).toContain("9 of 16"));
    expect(pressed("What to show")).toEqual(["Answer"]);
    // Each run was asked for by itself, and only those that were shown.
    expect(server.calls.some(({ route }) => route.includes("codex-3"))).toBe(false);
  });

  it("keeps both of two quick changes", async () => {
    serve();
    open(`/arena/${FINISHED.id}`);
    await screen.findByRole("region", { name: "Opus 5.6" });
    act(() => {
      press("Tests");
      press(/^Run 3/);
    });
    await waitFor(() => expect(place).toBe(`/arena/${FINISHED.id}?tab=tests&run=3`));
  });

  it("switches one pane at a time by the names of the setups", async () => {
    serve();
    open(`/arena/${FINISHED.id}?right=codex@1`);
    const sides = await screen.findByRole("group", { name: "Setup to show" });
    fireEvent.click(within(sides).getByRole("button", { name: "GPT-6.3 Astra" }));
    await waitFor(() => expect(pressed("Setup to show")).toEqual(["GPT-6.3 Astra"]));
    expect(pane("GPT-6.3 Astra").parentElement!.dataset["side"]).toBe("right");
  });

  it("shows nothing in place of a run or a setup that is not there", async () => {
    const [one, two, broken] = [
      run("opus-high", 1),
      { ...run("opus-high", 2), has_evidence: false },
      unfinished("codex", 1, { status: "failed", failure: "runner_error" }),
    ];
    const uneven = match("6", [one, two, broken]);
    serve({}, [uneven]);
    open(`/arena/${uneven.id}`);
    await screen.findByText("src/parse.mjs");
    expect(pane("GPT-6.3 Astra").textContent).toContain(
      "This run broke and does not count. Holt hit an error of its own.",
    );
    press(/^Run 2/);
    expect(
      await screen.findByText("Code, answer and steps weren’t saved for this run."),
    ).toBeTruthy();
    expect(pane("GPT-6.3 Astra").textContent).toContain("This setup has no run 2.");
    act(() => void go(`/arena/${uneven.id}?right=gone@1`));
    expect(await screen.findByText("This setup is not in this match.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "GPT-6.3 Astra" })).toBeNull();
    type("Second setup to compare", "codex@1");
    await screen.findByRole("region", { name: "GPT-6.3 Astra" });
  });

  it("starts with the answer where no file changed", async () => {
    const same = match("6", [run("opus-high", 1, { files_changed: 0 })]);
    serve({}, [same]);
    open(`/arena/${same.id}`);
    await screen.findByText(/^The parser reads names/);
    // One run of one setup has nothing to choose and nothing to add up.
    expect(screen.queryByText(/^Run 1 of/)).toBeNull();
    expect(screen.queryByRole("table", { name: /typical run in this match/ })).toBeNull();
    expect(screen.queryByRole("group", { name: "Setup to show" })).toBeNull();
  });

  it("claims no winner, whatever all runs of the task say", async () => {
    const wide = many(95, 60);
    serve(
      { [`GET /api/arena/results`]: results([wide], { score: [["opus-high", "sonnet-team"]] }) },
      [wide],
    );
    open(`/arena/${wide.id}`);
    await heading(/^Opus 5\.6 passed 95% of tests at \$1\.40 a run\. Sonnet 5\.6/);
    expect(screen.queryByText(/is better/)).toBeNull();
  });

  it("shows a run out of time that no test judged without a cross, a score or tests", async () => {
    const [one, ...others] = UNCHECKED.runs;
    const late = { ...UNCHECKED, runs: [{ ...one!, status: "timed_out" as const }, ...others] };
    serve({}, [late]);
    open(`/arena/${late.id}?tab=tests`);
    await heading("No automated check. Compare the work below.");
    expect(pane("Opus 5.6").textContent).toContain("Out of time");
    expect(pane("Opus 5.6").querySelector("[data-verdict=failed]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Tests" })).toBeNull();
    expect(pressed("What to show")).toEqual(["Code"]);
    expect(screen.getAllByRole("columnheader").map(({ textContent }) => textContent)).not.toContain(
      "Tests passed",
    );
  });

  it("does not offer to retry a deleted task, nor show its id", async () => {
    const gone = { "GET /api/arena/tasks": { tasks: [] } };
    serve(gone);
    open(`/arena/${BROKEN.id}`);
    await heading("Deleted task");
    expect(await screen.findByText("GPT-6.3 Astra couldn’t run. 2 runs excluded.")).toBeTruthy();
    for (const name of [/Run again/, /Add runs/, /Retry/, /See the task/])
      expect(screen.queryByRole("link", { name })).toBeNull();
    cleanup();

    const groups = RESULTS.groups.map((group) => ({ ...group, task_title: null }));
    serve({ ...gone, "GET /api/arena/results": { ...RESULTS, groups } });
    open("/arena");
    expect(await screen.findByRole("option", { name: "Deleted task 1" })).toBeTruthy();
    expect(screen.getAllByRole("option", { name: /^Deleted task \d$/ })).toHaveLength(4);
    expect(document.querySelector("main, body")!.textContent).not.toMatch(/s-log-rollup|own-/);
  });

  it("sets broken runs apart, with what to do and a way to retry them", async () => {
    serve();
    open(`/arena/${BROKEN.id}`);
    expect(await screen.findByText("GPT-6.3 Astra couldn’t run. 2 runs excluded.")).toBeTruthy();
    expect(screen.getAllByText(/Sign in to the tool again, then repeat/)).not.toHaveLength(0);
    expect(href("Retry 2 runs of GPT-6.3 Astra")).toBe(
      "/arena/new?task=s-log-rollup&setup=codex%401&repeats=2",
    );
    expect(screen.getByRole("row", { name: "GPT-6.3 Astra Couldn’t run" })).toBeTruthy();
    const codex = pane("GPT-6.3 Astra");
    expect(codex.querySelectorAll("[data-verdict=broken]")).toHaveLength(1);
    expect(codex.querySelector("[data-verdict=failed]")).toBeNull();
    cleanup();

    const broken = { status: "failed", failure: "runner_error" } as const;
    const none = match("6", [
      unfinished("opus-high", 1, broken),
      ...[1, 2].map((repeat) => unfinished("codex", repeat, broken)),
    ]);
    serve({}, [none]);
    open(`/arena/${none.id}`);
    await heading("No results to compare.");
    // As many runs as broke of each setup, and never more.
    expect(href("Retry 1 run of Opus 5.6")).toContain("setup=opus-high%401&repeats=1");
    expect(href("Retry 2 runs of GPT-6.3 Astra")).toContain("setup=codex%401&repeats=2");
    cleanup();

    const partly = match("7", [run("codex", 1), unfinished("codex", 2, broken)]);
    serve({}, [partly]);
    open(`/arena/${partly.id}`);
    await screen.findByText("GPT-6.3 Astra: 1 run broke and is excluded.");
  });

  it("says that a cancelled match still stops, and asks until it has ended", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const over = { status: "cancelled" as const, ended_at: "2026-12-22T10:14:20.000Z" };
    const stopping = { ...RUNNING, ...over };
    const route = `${MATCHES}/${RUNNING.id}`;
    const server = serve({}, [stopping]);
    open(`/arena/${RUNNING.id}`);
    await heading("Stopping remaining runs…");
    expect(screen.queryByRole("button", { name: /match/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Run again|Add runs/ })).toBeNull();
    const ended = match("2", [
      RUNNING.runs[0]!,
      unfinished("codex", 1, { of: TASKS[3]!, status: "cancelled" }),
    ]);
    server.set(route, { match: { ...ended, ...over } });
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS));
    expect(await screen.findByRole("button", { name: "Delete match" })).toBeTruthy();
    cleanup();

    // The lists wait for it too, and no other match can start.
    open("/arena/new?setup=codex");
    expect(await screen.findByText(/^Another match is stopping/)).toBeTruthy();
    await ready("Start when quota is left over");
    expect(button("Start 3 runs").disabled).toBe(true);
    const asked = server.count(MATCHES);
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS));
    expect(server.count(MATCHES)).toBeGreaterThan(asked);
    cleanup();
    open("/arena");
    expect(await screen.findByText("Stopping remaining runs…")).toBeTruthy();
  });

  it("says at least where a cost is not known", async () => {
    const entry = match("8", [
      run("opus-high", 1, { cost: 1 }),
      run("opus-high", 2, { cost: null }),
    ]);
    serve({}, [entry]);
    open(`/arena/${entry.id}`);
    const total = await screen.findByText("Total API cost");
    expect(total.nextSibling?.textContent).toBe("At least $1.00");
  });

  it("asks again while the match runs, and stops when it has ended", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const route = `${MATCHES}/${RUNNING.id}`;
    const server = serve({}, [RUNNING]);
    open(`/arena/${RUNNING.id}`);
    await heading("2 of 6 runs done.");
    const [opus, codex] = screen.getAllByRole("listitem");
    expect(opus!.textContent).toMatch(/^Opus 5\.6, run 2 · Working · 2 min \d+ s of 5 min$/);
    // The limit is on the work, not on testing it.
    expect(codex!.textContent).toMatch(/run 2 · Testing the result · 4 min(?: \d+ s)?$/);
    // What has ended can be read already, and what has not says so.
    await waitFor(() => expect(screen.getAllByText("src/parse.mjs")).toHaveLength(2));
    press(/^Run 3/);
    await waitFor(() =>
      expect(screen.getAllByText("This run has not started yet.")).toHaveLength(2),
    );

    // A failed poll keeps what is shown and is tried again.
    server.set(route, refuse(500, {}));
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS));
    expect(screen.getByText("Couldn’t refresh. Trying again.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "2 of 6 runs done." })).toBeTruthy();

    server.set(route, { match: { ...FINISHED, id: RUNNING.id } });
    server.set(MATCHES, { matches: [] });
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS));
    expect(screen.queryByRole("button", { name: "Cancel match" })).toBeNull();
    expect(screen.getByText("Run 3 of 3")).toBeTruthy();
    const asked = server.count(route);
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS * 5));
    expect(server.count(route)).toBe(asked);
  });

  it("compares nothing before the first run has ended", async () => {
    const going = { ...RUNNING, runs: RUNNING.runs.slice(2), completed_runs: 0 };
    serve({}, [going]);
    open(`/arena/${going.id}`);
    await heading("0 of 6 runs done.");
    expect(screen.queryByRole("region", { name: "What they made" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("cancels only after a second step", async () => {
    const CANCEL = `${START}/${RUNNING.id}/cancel`;
    const stopped = unfinished("codex", 1, { status: "cancelled" });
    const server = serve(
      {
        [CANCEL]: {
          match: { ...match("2", [run("opus-high", 1), stopped]), status: "cancelled" },
        },
      },
      [RUNNING],
    );
    open(`/arena/${RUNNING.id}`);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel match" }));
    expect(server.count(CANCEL)).toBe(0);
    expect(document.activeElement?.textContent).toBe("Keep it running");
    press("Yes, cancel it");
    expect(await screen.findByText(/^Cancelled /)).toBeTruthy();
    await heading(/^Opus 5\.6 passed 100% of tests/);
    expect(screen.getByRole("row", { name: "GPT-6.3 Astra Cancelled" })).toBeTruthy();
    expect(server.count(CANCEL)).toBe(1);
  });

  it("deletes only after a second step, and says when it could not", async () => {
    const DELETE = `DELETE /api/arena/matches/${FINISHED.id}`;
    const server = serve({ [DELETE]: refuse(500, {}) });
    open(`/arena/${FINISHED.id}`);
    fireEvent.click(await screen.findByRole("button", { name: "Delete match" }));
    expect(
      screen.getByText(/This deletes the runs and their saved work\. Usage records remain\./),
    ).toBeTruthy();
    expect(server.count(DELETE)).toBe(0);
    press("Yes, delete it");
    expect((await screen.findByRole("alert")).textContent).toBe("Unable to delete the match.");
    server.set(DELETE, { matches: [] });
    press("Yes, delete it");
    await waitFor(() => expect(place).toBe("/arena"));
  });

  it("says when there is no such match", async () => {
    serve();
    open(`/arena/${matchId("9")}`);
    await heading("Match not found");
  });
});

describe("Arena run page", () => {
  const second = FINISHED.runs[1]!;
  const path = `/arena/${FINISHED.id}/runs/${second.id}`;
  const EVIDENCE = `GET /api/arena/runs/${second.id}/evidence`;

  const tab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
  const value = (name: string) => screen.getByText(name).nextSibling?.textContent;

  it("shows the code, the answer, the failed tests, the steps and what it used", async () => {
    serve();
    open(path);
    expect(
      await screen.findByText("Passed 14 of 16 test cases in 2 min 24 s for $0.47."),
    ).toBeTruthy();
    expect(await screen.findByText("src/parse.mjs")).toBeTruthy();
    const panel = screen.getByRole("tabpanel");
    expect(panel.textContent).toContain("3 files changed +159 −6");
    expect(panel.tabIndex).toBe(0);
    tab("Answer");
    expect(panel.textContent).toMatch(/^The parser reads names and values/);

    tab("Tests");
    const cases = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(cases.slice(0, 2)).toEqual([
      "Failedkeeps a # inside quotes",
      "Failedrefuses a name that starts with a digit",
    ]);
    for (const label of ["Passed (4)", "Check output"])
      expect(screen.getByText(label).closest("details")!.open).toBe(false);
    expect(panel.textContent).toContain("not ok 3");
    expect(panel.textContent).not.toContain("[31m");

    tab("Steps");
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "0:02MessageI will look at the starting files first.",
      "0:05Read src/cli.mjs",
      "0:21Write src/parse.mjs",
      "0:58Refusednpm install dotenv",
      "1:14node --test",
      expect.stringMatching(/^2:11Message/),
    ]);

    tab("Usage");
    const parts = ["New input", "Cached reads", "Cache writes", "Output", "Reasoning"].map((name) =>
      Number(value(name)!.replaceAll(",", "")),
    );
    expect(parts.reduce((sum, part) => sum + part, 0).toLocaleString("en-US")).toBe(
      value("Tokens"),
    );
    expect(value("API cost")).toBe("$0.47");
    expect(
      screen.getAllByText("5-hour limit").map((name) => name.nextSibling?.textContent),
    ).toEqual(["1.5%", "From 20% to 21.5%"]);
    for (const label of ["Token breakdown", "Plan details", "Run details"])
      expect(screen.getByText(label).closest("details")!.open).toBe(false);
  });

  it("moves between the tabs by keyboard", async () => {
    serve();
    open(path);
    const tabs = await screen.findByRole("tablist");
    const focused = (key: string) => {
      fireEvent.keyDown(tabs, { key });
      return document.activeElement?.textContent;
    };
    expect(focused("ArrowLeft")).toBe("Usage");
    await waitFor(() => expect(place).toContain("tab=usage"));
    expect(focused("ArrowRight")).toBe("Code");
    await waitFor(() => expect(place).toContain("tab=code"));
    expect(focused("End")).toBe("Usage");
    expect(focused("Home")).toBe("Code");
  });

  it("goes through the runs of one setup, and keeps the tab and the focus", async () => {
    serve();
    open(`${path}?tab=usage`);
    await heading("Sonnet 5.6 with a reviewer, run 1 of 3");
    expect(button("Previous").getAttribute("aria-disabled")).toBe("true");
    press("Previous");
    expect(place).toBe(`${path}?tab=usage`);
    button("Next").focus();
    press("Next");
    await heading("Sonnet 5.6 with a reviewer, run 2 of 3");
    press("Next");
    await heading("Sonnet 5.6 with a reviewer, run 3 of 3");
    expect(place).toContain("tab=usage");
    expect(document.activeElement).toBe(button("Next"));
    expect(button("Next").getAttribute("aria-disabled")).toBe("true");
    follow("Match");
    expect(place).toBe(`/arena/${FINISHED.id}`);
  });

  it("has no tests for work that nothing checks", async () => {
    serve();
    open(`/arena/${UNCHECKED.id}/runs/${UNCHECKED.runs[0]!.id}`);
    await screen.findByText(/^Finished in .*, without an automated check\.$/);
    expect(screen.getAllByRole("tab").map(({ textContent }) => textContent)).toEqual([
      "Code",
      "Answer",
      "Steps",
      "Usage",
    ]);
  });

  it("says when evidence was cut, is empty, is missing or could not be loaded", async () => {
    const server = serve({
      [EVIDENCE]: {
        ...evidence(second.id),
        diff_cut: true,
        steps_cut: true,
        error: "\u001b[1mout",
      },
    });
    open(path);
    expect(await screen.findByText(/Only the first part is shown/)).toBeTruthy();
    expect(screen.getByText("out")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Steps" }));
    expect(screen.getByText(/Only a part of the steps/)).toBeTruthy();
    cleanup();

    server.set(EVIDENCE, {
      ...evidence(second.id),
      diff: "",
      steps: [],
      cases: [],
      check_output: "",
    });
    open(path);
    // Its counts say that files changed.
    expect(await screen.findByText("No saved changes.")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Tests" }));
    // Silence is not absence: this run was tested.
    expect(screen.getByText("The check failed, and printed nothing.")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Steps" }));
    expect(screen.getByText("No step was recorded.")).toBeTruthy();
    // The answer does not depend on the steps.
    tab("Answer");
    expect(screen.getByText(/^The parser reads names/)).toBeTruthy();
    cleanup();

    server.set(EVIDENCE, { ...evidence(second.id), cases: [], answer: "" });
    open(`${path}?tab=tests`);
    // Output that nothing sums up is not folded away.
    expect((await screen.findByText(/not ok 3/)).closest("details")).toBeNull();
    tab("Answer");
    expect(screen.getByText("It ended without a message.")).toBeTruthy();
    cleanup();

    server.set(EVIDENCE, undefined);
    open(path);
    expect(
      await screen.findByText("Code, answer and steps weren’t saved for this run."),
    ).toBeTruthy();
    cleanup();

    server.set(EVIDENCE, refuse(500, {}));
    open(path);
    expect(await screen.findByText("Unable to load what this run left.")).toBeTruthy();
  });

  it("loads what a run left once it has ended", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const going = RUNNING.runs[2]!;
    const LEFT = `GET /api/arena/runs/${going.id}/evidence`;
    const server = serve({}, [RUNNING]);
    open(`/arena/${RUNNING.id}/runs/${going.id}`);
    expect(
      await screen.findByText("Code, answer and steps show when the run has ended."),
    ).toBeTruthy();
    expect(server.count(LEFT)).toBe(0);
    const done = { ...run("opus-high", 2, { of: TASKS[3]! }), id: going.id };
    server.set(LEFT, evidence(going.id));
    server.set(`${MATCHES}/${RUNNING.id}`, {
      match: { ...RUNNING, runs: RUNNING.runs.map((entry) => (entry === going ? done : entry)) },
    });
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS));
    expect(await screen.findByText("src/parse.mjs")).toBeTruthy();
    expect(server.count(LEFT)).toBe(1);
  });

  it("gives the reason of a blank number, never a zero", async () => {
    const blank = run("gemini", 1, {
      cost: null,
      limit_7d: {
        before_percent: 20,
        after_percent: 1,
        delta_percent: null,
        blank_reason: "window_reset",
      },
    });
    const silent = { ...run("opus-high", 1), has_evidence: false };
    silent.usage = { ...silent.usage, usage_events: 0 };
    const broken = unfinished("codex", 1, { status: "failed", failure: "start_failed" });
    const entry = match("7", [blank, silent, broken]);
    serve({}, [entry]);
    const page = (index: number) => `/arena/${entry.id}/runs/${entry.runs[index]!.id}?tab=usage`;
    open(page(0));
    expect(await screen.findByText("Unknown: Holt has no price for this model")).toBeTruthy();
    expect(screen.getByText("Unknown: Holt has no plan readings for this tool")).toBeTruthy();
    expect(screen.getByText("Unknown: the plan’s limit reset during the run")).toBeTruthy();
    cleanup();

    // Without anything saved there is only what it used.
    open(page(1));
    expect(await screen.findByText("Unknown: the tool reported none")).toBeTruthy();
    expect(screen.getByText("Code, answer and steps weren’t saved for this run.")).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
    cleanup();
    open(page(2));
    expect(await screen.findByText(/^This run broke and does not count/)).toBeTruthy();
    expect(screen.queryByText(/weren’t saved/)).toBeNull();
    expect(value("Failure")).toBe("start_failed");
  });

  it("shows what is unusual, and says one reason once", async () => {
    const odd = run("gemini", 1, { refusals: 2 });
    const entry = match("7", [odd]);
    serve({}, [entry]);
    open(`/arena/${entry.id}/runs/${entry.runs[0]!.id}?tab=usage`);
    await heading("Gemini 3.5 Flash");
    expect(screen.getByText("Commands it was refused").closest("details")).toBeNull();
    expect(screen.getByText("Questions it asked").closest("details")).not.toBeNull();
    expect(value("Both limits")).toBe("Unknown: Holt has no plan readings for this tool");
  });

  it("says when the match has no such run", async () => {
    serve();
    open(`/arena/${FINISHED.id}/runs/run-x`);
    await heading("Run not found");
  });
});

describe("Arena setups", () => {
  const UPDATE = "PUT /api/arena/recipes/opus-high";

  it("asks once whether each can run now", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = serve({
      [ESTIMATE]: (body: never) => Response.json(estimate(body, { codex: "Sign in again." })),
    });
    open("/arena/setups");
    expect(await screen.findByText("Sign in again.")).toBeTruthy();
    expect(screen.getAllByText("Ready")).toHaveLength(3);
    expect(href("Duplicate Opus 5.6")).toBe("/arena/setups/new?copy=opus-high");
    await act(() => vi.advanceTimersByTimeAsync(ARENA_POLL_MS * 5));
    expect(server.count(ESTIMATE)).toBe(1);
  });

  it("saves a new version with a skill by its name and a helper, and goes back", async () => {
    const server = serve({ [UPDATE]: { recipe: { ...RECIPES[0], version: 2 } } });
    open("/arena/setups");
    fireEvent.click(await screen.findByRole("link", { name: "Opus 5.6" }));
    const save = await screen.findByRole("button", { name: "Save version 2" });
    press("Add a skill");
    type("Skill name", "../x");
    type("What it says", "Use strict types");
    fireEvent.click(save);
    expect(screen.getByRole("alert").textContent).toContain("Give each skill a name");
    type("Skill name", "types");
    press("Add a file to it");
    type("File in this skill", "list.md");
    press("Add a helper");
    type("Helper name", "Bad Name");
    fireEvent.click(save);
    expect(screen.getByRole("alert").textContent).toContain("Give each helper a name");
    type("Helper name", "reviewer");
    type("Helper model", "haiku");
    type("Helper effort", "low");
    expect(server.count(UPDATE)).toBe(0);
    fireEvent.click(save);
    await waitFor(() => expect(place).toBe("/arena/setups"));
    expect(server.bodies(UPDATE)).toEqual([
      {
        name: "Opus 5.6",
        tool: "claude",
        provider_account: "claude",
        model: "opus",
        effort: "high",
        skill_files: [
          { path: "types/SKILL.md", content: "Use strict types" },
          { path: "types/list.md", content: "" },
        ],
        helper_agents: [{ name: "reviewer", model: "haiku", effort: "low" }],
      },
    ]);
  });

  it("keeps a model that is not offered now, and marks it", async () => {
    const stored = { ...RECIPES[0]!, model: "opus-old", effort: "max" as const };
    const server = serve({
      "GET /api/arena/recipes/opus-high": { recipe: stored, versions: [stored] },
      [UPDATE]: { recipe: stored },
    });
    open("/arena/setups/opus-high");
    const model = await screen.findByLabelText<HTMLSelectElement>("Model");
    expect(model.selectedOptions[0]!.textContent).toBe("opus-old (not available now)");
    expect(screen.getByText(/keeps it until you choose another/)).toBeTruthy();
    press("Save version 2");
    await waitFor(() => expect(server.count(UPDATE)).toBe(1));
    expect(server.bodies(UPDATE)[0]).toMatchObject({ model: "opus-old", effort: "max" });
  });

  it("has helpers only for Claude, and says what a copy and a version changed", async () => {
    const CREATE = "POST /api/arena/recipes";
    const server = serve({ [CREATE]: refuse(409, { error: "recipe_exists", message: "x" }) });
    open("/arena/setups/new?copy=sonnet-team");
    await heading("Copy of Sonnet 5.6 with a reviewer");
    expect(screen.getByLabelText<HTMLInputElement>("Helper name").value).toBe("reviewer");
    type("Model", "codex/gpt-6.3-astra");
    expect(screen.queryByLabelText("Helper name")).toBeNull();
    expect(screen.getByText(/The ones of this setup are left out/)).toBeTruthy();
    press("Save setup");
    expect((await screen.findByRole("alert")).textContent).toContain("already a setup");
    expect(server.bodies(CREATE)[0]).toMatchObject({
      tool: "codex",
      helper_agents: [],
      skill_files: [{ path: "review/SKILL.md" }],
    });
    cleanup();

    open("/arena/setups/sonnet-team");
    expect(
      await screen.findByText(/Effort: Low → Medium\. Extra instructions added\./),
    ).toBeTruthy();
    expect(screen.getByText("First version.")).toBeTruthy();
  });

  it("knows the tool of an account with a name of its own", async () => {
    const CREATE = "POST /api/arena/recipes";
    const claude = { ...MODELS.providers[0]!, provider: "claude-work", kind: "claude" };
    const server = serve({
      "GET /api/chat/models": { providers: [claude], last_choice: null },
      [CREATE]: () => Response.json({ recipe: RECIPES[0] }, { status: 201 }),
    });
    open("/arena/setups/new");
    fireEvent.click(await screen.findByRole("button", { name: "Save setup" }));
    await waitFor(() => expect(place).toBe("/arena/setups"));
    expect(server.bodies(CREATE)[0]).toMatchObject({
      tool: "claude",
      provider_account: "claude-work",
      model: "opus",
    });
  });
});
