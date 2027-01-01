/** Arena's rules without a page: what results may claim, how things read, where points go. */
import type { ArenaMatchDetailDto, ArenaRecipeDto, ArenaRunDto } from "@holt/shared";
import { describe, expect, it } from "vitest";
import {
  answerOf,
  answerOfGroup,
  contendersOf,
  earlyLabel,
  heldBackText,
  observed,
  rowsOfGroup,
  rowsOfRanking,
  topRows,
} from "../src/arena/answer.js";
import { runSentence, splitDiff } from "../src/arena/evidence.js";
import {
  changesBetween,
  differenceOf,
  freeName,
  idOf,
  skillsOf,
  variationName,
} from "../src/arena/difference.js";
import {
  chatHandoffOf,
  describeRecipe,
  formatDuration,
  plainText,
  runLabel,
  setupNames,
} from "../src/arena/format.js";
import { linesOf } from "../src/arena/NewMatch.js";
import { splitCommand } from "../src/arena/NewTask.js";
import { placePoints, ticksTo, type PlotPoint } from "../src/arena/plot.js";
import {
  DIFF,
  estimate,
  FINISHED,
  many,
  match,
  missed,
  MODELS,
  recipe,
  RECIPES,
  results,
  RESULTS,
  run,
  TASKS,
  unfinished,
  UNCHECKED,
} from "./fixtures/arena.js";

/** What the results page says of one match, when the server names `better`. */
function say(entry: ArenaMatchDetailDto, better: Parameters<typeof results>[1] = {}) {
  const answer = results([entry], better);
  const group = answer.groups[0]!;
  return answerOfGroup(
    group,
    rowsOfGroup(group, RECIPES),
    answer,
    TASKS.find(({ id }) => id === group.task_id),
  );
}

describe("what results say", () => {
  it("says what was seen first, then how little a few runs say", () => {
    const { lead, label } = say(FINISHED);
    expect(lead).toBe("Best score: Opus 5.6, 92% of tests at $1.40 a run.");
    expect(label?.text).toBe("Early result · 3 runs each");
    expect(label?.why).toContain(
      "Holt compares setups from 10 runs each on a task, and can name a better one from 30.",
    );
  });

  it("says better only where the server names the better setup", () => {
    const wide = many(95, 60);
    const seen =
      "Opus 5.6 passed 95% of tests at $1.40 a run. Sonnet 5.6 with a reviewer passed 60% of tests at $0.47 a run.";
    const open = { lead: seen, label: { text: "No clear difference · 32 runs each" } };
    expect(say(wide)).toMatchObject(open);
    expect(say(many(95, 60, 12)).label?.text).toBe("No clear difference · 12 runs each");
    expect(say(wide, { score: [["opus-high", "sonnet-team"]] })).toMatchObject({
      lead: "Opus 5.6 is better: 95% of tests at $1.40 a run.",
      label: { text: "Clear difference · 32 runs each" },
    });
    // Named, but for the other setup, or for what it costs.
    for (const better of [
      { score: [["sonnet-team", "opus-high"]] },
      { cost_usd: [["opus-high", "sonnet-team"]] },
    ] as const) {
      expect(say(wide, better)).toMatchObject(open);
    }
    // By the score that is shown, not by the runs that passed every test.
    expect(say(wide, { pass_rate: [["opus-high", "sonnet-team"]] })).toMatchObject(open);
    // Never on fewer runs than the server compares.
    expect(say(many(95, 60, 5), { score: [["opus-high", "sonnet-team"]] })).toMatchObject({
      lead: seen,
      label: { text: "Early result · 5 runs each" },
    });
  });

  it("names no winner where the score and the runs passed whole point apart", () => {
    const runs = Array.from({ length: 30 }, (_, index) => [
      run("opus-high", index + 1, { cases_total: 10, ...missed(9) }),
      run("sonnet-team", index + 1, {
        cases_total: 10,
        ...(index < 15 ? { cases_passed: 10 } : missed(0)),
      }),
    ]).flat();
    expect(
      say(match("5", runs), {
        score: [["opus-high", "sonnet-team"]],
        pass_rate: [["sonnet-team", "opus-high"]],
      }),
    ).toMatchObject({
      lead: "Opus 5.6 has the better score, 90% against 50% of tests. Sonnet 5.6 with a reviewer passed every test more often, in 15 of 30 runs against 0 of 30.",
      label: { text: "Mixed result · 30 runs each" },
    });
  });

  it("keeps the order of the server's ranking, and leaves out a cost it does not know", () => {
    const [first, second] = RESULTS.rankings[0]!.rows;
    const rows = rowsOfRanking(
      {
        ...RESULTS.rankings[0]!,
        rows: [
          { ...first!, score: 0.9, pass_rate: 0.9, cost_usd: null },
          { ...second!, score: 0.9, pass_rate: 0.3, cost_usd: 1 },
        ],
      },
      RECIPES,
    );
    expect(observed(rows, true)).toBe(
      "Opus 5.6 passed 90% of tests. Sonnet 5.6 with a reviewer passed 90% of tests at $1.00 a run.",
    );
  });

  it("calls a setup what it was called when it ran", () => {
    const old = match("1", [run("opus-high", 1)]);
    old.contenders[0]!.recipe_name = "Old name";
    const now = [recipe("opus-high", "New name", { version: 2 })];
    expect(contendersOf(old, now)[0]!.name).toBe("Old name");
    expect([...setupNames([{ recipe_id: "opus-high", recipe_version: 1 }], now).values()]).toEqual([
      "opus-high",
    ]);
  });

  it("names no winner over several tasks, where the server compares nothing", () => {
    const answer = results([many(95, 60)], { score: [["opus-high", "sonnet-team"]] });
    const group = answer.groups[0]!;
    const over = (comparisons: typeof group.comparisons) =>
      answerOf(rowsOfGroup(group, RECIPES), {
        comparisons,
        limits: answer,
        tasks: 2,
        hasCases: true,
      });
    const text = (comparisons: typeof group.comparisons) => over(comparisons).label?.text;
    expect(over([...group.comparisons, ...group.comparisons]).lead).not.toContain("better");
    expect(text([...group.comparisons, ...group.comparisons])).toBe(
      "No clear difference · 32 runs each over 2 tasks",
    );
    // One task with too few runs is enough.
    const few = results([many(95, 60, 3)]).groups[0]!.comparisons;
    expect(text([...group.comparisons, ...few])).toMatch(/^Early result/);
    expect(text([])).toMatch(/^Early result/);
  });

  it("needs the best setup to beat every other one", () => {
    const three = many(95, 60);
    three.runs.push(
      ...Array.from({ length: 32 }, (_, index) =>
        run("codex", index + 1, { cases_total: 100, ...missed(90) }),
      ),
    );
    expect(say(three, { score: [["opus-high", "sonnet-team"]] }).label?.text).toMatch(
      /^No clear difference/,
    );
  });

  it("names a tie as one", () => {
    const row = contendersOf(FINISHED, RECIPES)[0]!;
    const rows = (...scores: number[]) =>
      scores.map((score, index) => ({ ...row, name: `S${index + 1}`, score }));
    expect(observed(rows(0.8, 0.8, 0.5), true)).toBe("Best score: S1 and S2, 80% of tests each.");
    expect(observed(rows(0.8, 0.8, 0.8), true)).toBe("All 3 setups passed 80% of tests.");
    expect(observed(rows(0, 0), true)).toBe("No test passed.");
  });

  it("speaks of runs where the check has no test cases, and leaves the rest to the owner", () => {
    const plainly = { comparisons: [], limits: results([]), tasks: 1, hasCases: false };
    const plain = [{ ...contendersOf(FINISHED, RECIPES)[0]!, score: 1 }];
    expect(answerOf(plain, plainly)).toEqual({
      lead: "Opus 5.6 passed 100% of runs at $1.40 a run.",
    });
    expect(say(UNCHECKED)).toEqual({ lead: "No automated check. Compare the work in each match." });
  });

  it("leaves broken runs out of a setup's numbers", () => {
    const [opus] = contendersOf(
      match("1", [
        run("opus-high", 1),
        unfinished("opus-high", 2, { status: "failed", failure: "runner_error" }),
      ]),
      RECIPES,
    );
    expect(opus).toMatchObject({ runs: 1, passed: "1 of 1", score: 1 });
    expect(opus!.broken).toHaveLength(1);
    expect(opus!.note).toBeUndefined();
  });

  it.each([
    ["Couldn’t run", { status: "failed", failure: "start_failed" }],
    ["Cancelled", { status: "cancelled" }],
    ["No result yet", { status: "running" }],
  ] as const)("says %s for a setup without a run that counts", (note, over) => {
    const [opus] = contendersOf(match("1", [unfinished("opus-high", 1, over)]), RECIPES);
    expect(opus).toMatchObject({ runs: 0, note });
  });

  it("calls a match early until every setup with a result has ten runs", () => {
    const label = (runs: number) => earlyLabel(contendersOf(many(95, 60, runs), RECIPES));
    expect(label(9)).toEqual({
      text: "Early result · 9 runs each",
      why: "The same setup does better on one run and worse on the next. Holt compares setups from 10 runs each on a task, and can name a better one from 30.",
    });
    expect(label(10)).toBeUndefined();
    const alone = match("6", [
      run("opus-high", 1),
      unfinished("codex", 1, { status: "failed", failure: "runner_error" }),
    ]);
    expect(earlyLabel(contendersOf(alone, RECIPES))).toBeUndefined();
    expect(earlyLabel(contendersOf(UNCHECKED, RECIPES))).toBeUndefined();
  });

  it("says what went against a setup, and that it was held back only when it left no work", () => {
    const refused = { refusals: 2, files_changed: 0, ...missed(1) };
    const say = (...runs: ArenaRunDto[]) => {
      const contenders = contendersOf(match("6", runs), RECIPES);
      return [contenders[0]!.trouble, heldBackText(contenders)];
    };
    expect(say(run("codex", 1))).toEqual([undefined, ""]);
    expect(say(run("codex", 1, { refusals: 1 }))).toEqual(["1 command refused", ""]);
    expect(say(run("codex", 1, { files_changed: 0 }))).toEqual(["Changed no files", ""]);
    expect(say(run("codex", 1, { files_changed: null }))).toEqual([undefined, ""]);
    expect(
      say(run("codex", 1, { ...refused, status: "timed_out" }), run("codex", 2, refused)),
    ).toEqual([
      "Ran out of time in 1 of 2 runs · 4 commands refused in 2 of 2 runs · changed no files in 2 of 2 runs",
      "GPT-6.3 Astra was refused a command and changed no files, so this may not show what it can do.",
    ]);
    // One of its runs shows what it can do.
    expect(say(run("codex", 1, refused), run("codex", 2))[1]).toBe("");
    expect(say(run("codex", 1, refused), run("gemini", 1, refused))[1]).toBe(
      "GPT-6.3 Astra and Gemini 3.5 Flash were refused a command and changed no files, so this may not show what they can do.",
    );
  });

  it("counts the tests of a single run, and gives a share of several", () => {
    const lead = (...runs: ArenaRunDto[]) =>
      observed(contendersOf(match("6", runs), RECIPES), true);
    expect(lead(run("opus-high", 1), run("codex", 1, missed(1)))).toBe(
      "Opus 5.6 passed all 16 tests at $1.40 a run. GPT-6.3 Astra passed 1 of 16 tests at $0.92 a run.",
    );
    expect(lead(run("opus-high", 1), run("codex", 1), run("gemini", 1))).toBe(
      "All 3 setups passed all 16 tests.",
    );
    expect(lead(run("opus-high", 1), run("opus-high", 2))).toMatch(/passed 100% of tests/);
  });

  it("knows how many of the runs have each reading", () => {
    const [opus] = contendersOf(
      match("1", [run("opus-high", 1, { cost: 1 }), run("opus-high", 2, { cost: null })]),
      RECIPES,
    );
    expect(opus).toMatchObject({ cost: 1, readings: { cost: 1, time: 2 } });
  });
});

describe("a run in words", () => {
  const timedOut = { status: "timed_out", duration_ms: 300_000 } as const;
  const cases: [ArenaRunDto, string, string][] = [
    [run("codex", 1), "16 of 16", "Passed all 16 test cases in "],
    [run("codex", 1, missed(14)), "14 of 16", "Passed 14 of 16 test cases in "],
    [
      run("codex", 1, { ...timedOut, ...missed(9) }),
      "Out of time, 9 of 16",
      "Ran out of time after 5 min. What it left passes 9 of 16 test cases.",
    ],
    [
      run("codex", 1, { check_passed: false, cases_passed: null, cases_total: null }),
      "Failed",
      "Failed the check in ",
    ],
    [UNCHECKED.runs[0]!, "Finished", "Finished in "],
    [
      { ...UNCHECKED.runs[0]!, ...timedOut },
      "Out of time",
      "Ran out of time after 5 min, without an automated check.",
    ],
    [
      unfinished("codex", 1, { status: "failed", failure: "login_unavailable" }),
      "Broken",
      "This run broke and does not count. Holt could not use this account’s sign-in.",
    ],
    // A code this page does not know is not shown as it is.
    [
      unfinished("codex", 1, { status: "failed", failure: "constructor" }),
      "Broken",
      "This run broke and does not count. The run stopped for a reason Holt does not know.",
    ],
    [unfinished("codex", 1, { status: "queued" }), "Waiting", "This run has not started yet."],
    [
      unfinished("codex", 1, { status: "running", phase: "checking" }),
      "Testing the result",
      "This run is still going.",
    ],
    [
      unfinished("codex", 1, { status: "cancelled" }),
      "Cancelled",
      "This run was cancelled and does not count.",
    ],
  ];
  it.each(cases)("%#", (entry, label, sentence) => {
    expect(runLabel(entry)).toBe(label);
    expect(runSentence(entry)).toContain(sentence);
  });

  it("takes terminal codes and hidden characters out of what an agent wrote", () => {
    expect(plainText("\u001b[31mred\u001b[0m \u001b]0;title\u0007ok\r\nnext\u202egpj")).toBe(
      "red ok\nnextgpj",
    );
  });

  it("splits a diff by file, with its counts", () => {
    expect(splitDiff(DIFF)).toMatchObject([
      { path: "src/parse.mjs", added: 16, removed: 0 },
      { path: "src/cli.mjs", added: 4, removed: 1 },
    ]);
    expect(
      splitDiff("diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n"),
    ).toMatchObject([{ path: "x.png", added: 0, text: "Binary files a/x.png and b/x.png differ" }]);
    // Text that is no diff is shown whole.
    expect(splitDiff("not a diff\nat all")).toMatchObject([
      { path: "", text: "not a diff\nat all" },
    ]);
  });

  it("reads a time as people say it", () => {
    expect([42_000, 300_000, 216_000, 7_260_000].map(formatDuration)).toEqual([
      "42 s",
      "5 min",
      "3 min 36 s",
      "2 h 1 min",
    ]);
  });
});

describe("setups in words", () => {
  it("tells two of the same name apart, and only those", () => {
    const names = setupNames(
      [
        { recipe_id: "a", recipe_version: 1, recipe_name: "Same" },
        { recipe_id: "b", recipe_version: 1, recipe_name: "Same" },
        { recipe_id: "c", recipe_version: 1, recipe_name: "Other" },
        { recipe_id: "c", recipe_version: 2, recipe_name: "Other" },
        { recipe_id: "d", recipe_version: 4, recipe_name: "Alone" },
      ],
      null,
    );
    expect([...names.values()]).toEqual([
      "Same (a)",
      "Same (b)",
      "Other (version 1)",
      "Other (version 2)",
      "Alone",
    ]);
  });

  it("does not repeat what the name already says", () => {
    expect(describeRecipe(RECIPES[0]!, MODELS.providers)).toEqual(["High effort"]);
    expect(describeRecipe(RECIPES[1]!, MODELS.providers)).toEqual([
      "Sonnet 5.6",
      "Medium effort",
      "Extra instructions",
      "review skill",
      "1 helper",
    ]);
    const auto = { ...RECIPES[0]!, name: "Opus 5.6, high effort + review" };
    expect(describeRecipe(auto, MODELS.providers)).toEqual([]);
    const usual = { ...RECIPES[0]!, name: "Opus 5.6, default effort", effort: null };
    expect(describeRecipe(usual, MODELS.providers)).toEqual([]);
    // The name stayed when the effort was changed.
    expect(describeRecipe({ ...auto, effort: null }, MODELS.providers)).toEqual([
      "Opus 5.6",
      "Default effort",
    ]);
    // Unmapped model id matches its human-spaced setup name without repeating it.
    const carbon = recipe("carbon", "Gemini 4 Carbon, default effort", {
      tool: "gemini",
      model: "gemini-4-carbon",
      effort: null,
      provider_account: "gemini",
    });
    expect(describeRecipe(carbon, MODELS.providers)).toEqual([]);
    expect(
      describeRecipe({ ...carbon, name: "Gemini 4 Carbon", effort: "high" }, MODELS.providers),
    ).toEqual(["High effort"]);
    expect(
      describeRecipe({ ...carbon, name: "Gemini 4 Carbon, high effort" }, MODELS.providers),
    ).toEqual(["gemini-4-carbon", "Default effort"]);
  });

  it("prepares a chat handoff with model, effort, prompt and one-line note of uncarried parts", () => {
    expect(chatHandoffOf(RECIPES[0]!, MODELS.providers)).toEqual({
      modelChoice: { provider: "claude", model: "opus", effort: "high" },
    });
    expect(chatHandoffOf(RECIPES[1]!, MODELS.providers)).toEqual({
      modelChoice: { provider: "claude", model: "sonnet", effort: "medium" },
      prefillMessage: "Ask the reviewer to read the code before you finish.",
      prefillNote: "Not carried over to chat: the review skill and the reviewer helper.",
    });
    // Unsupported effort falls back to default and is noted.
    expect(chatHandoffOf({ ...RECIPES[0]!, effort: "max" }, MODELS.providers)).toEqual({
      modelChoice: { provider: "claude", model: "opus", effort: null },
      prefillNote: "Not carried over to chat: max effort.",
    });
    // Unavailable provider or unknown model returns null.
    expect(
      chatHandoffOf({ ...RECIPES[3]!, model: "gemini-4-carbon" }, MODELS.providers),
    ).toBeNull();
    expect(
      chatHandoffOf(RECIPES[0]!, [{ ...MODELS.providers[0]!, unavailable: "off" }]),
    ).toBeNull();
  });

  it("carries trouble text and run link into group rows and detects ties", () => {
    const troubled = match("9", [
      run("opus-high", 1),
      run("codex", 1, { refusals: 1, files_changed: 0, ...missed(0) }),
    ]);
    const rows = rowsOfGroup(results([troubled]).groups[0]!, RECIPES);
    expect(rows[1]).toMatchObject({
      trouble: "1 command refused · changed no files",
      troubleTo: `/arena/${troubled.id}/runs/${troubled.runs[1]!.id}?tab=steps`,
    });
    expect(topRows(rows).map((r) => r.key)).toEqual(["opus-high@1"]);
    const tied = match("8", [run("opus-high", 1), run("codex", 1)]);
    expect(topRows(contendersOf(tied, RECIPES)).map((r) => r.key)).toEqual([
      "opus-high@1",
      "codex@1",
    ]);
  });

  it("reads stored skill files by their folder, also those from before folders", () => {
    expect(
      skillsOf([
        { path: "review/list.md", content: "b" },
        { path: "review/SKILL.md", content: "a" },
        { path: "SKILL.md", content: "old" },
      ]),
    ).toEqual([
      {
        name: "review",
        files: [
          { path: "SKILL.md", content: "a" },
          { path: "list.md", content: "b" },
        ],
      },
      { name: "skill", files: [{ path: "SKILL.md", content: "old" }] },
    ]);
  });

  it("says what a version changed", () => {
    const before = recipe("a", "One", {
      prompt: "x",
      skill_files: [{ path: "s/SKILL.md", content: "1" }],
    });
    expect(changesBetween(before, before, MODELS.providers)).toEqual([]);
    expect(
      changesBetween(
        before,
        recipe("a", "Two", {
          model: "sonnet",
          effort: "low",
          skill_files: [{ path: "s/SKILL.md", content: "2" }],
          helper_agents: [{ name: "reviewer", model: "haiku" }],
        }),
        MODELS.providers,
      ),
    ).toEqual([
      "Name: One → Two",
      "Model: Opus 5.6 → Sonnet 5.6",
      "Effort: High → Low",
      "Extra instructions removed",
      "Skill “s” changed",
      "Helper “reviewer” added",
    ]);
  });

  it("says what two setups differ in, and calls it the only thing only when it is", () => {
    const one = recipe("a", "One", {
      prompt: "x",
      skill_files: [{ path: "review/SKILL.md", content: "1" }],
      helper_agents: [{ name: "coder", model: "haiku" }],
    });
    const but = (over: Partial<ArenaRecipeDto>) => differenceOf(one, { ...one, ...over });
    // Names say nothing about a run, and a field left out is the same as an empty one.
    expect(but({ id: "b", version: 4, name: "Two", prompt: " x\n" })).toBeNull();
    expect(but({ helper_agents: [{ model: "haiku", effort: null, name: "coder" }] })).toBeNull();
    expect(but({ skill_files: [] })).toBe("Only difference: review skill.");
    expect(but({ skill_files: [{ path: "review/SKILL.md", content: "2" }] })).toBe(
      "Only difference: contents of the review skill.",
    );
    expect(but({ prompt: undefined })).toBe("Only difference: extra instructions.");
    expect(but({ provider_account: "claude-work", helper_agents: [] })).toBe(
      "Differences: account and coder helper.",
    );
    // Another tool is never the model alone.
    const [opus, , codex] = RECIPES as [ArenaRecipeDto, ArenaRecipeDto, ArenaRecipeDto];
    expect(differenceOf(opus, { ...codex, effort: opus.effort! })).toBe(
      "Different tools and models.",
    );
    expect(differenceOf(opus, { ...codex, prompt: "x" })).toBe(
      "Different tools and models. Also different: effort and extra instructions.",
    );
    expect(but({ model: "sonnet" })).toBe("Only difference: model.");
  });

  it("names a variation by what was changed, and never as another setup", () => {
    const auto = recipe("opus-5-6-high-effort", "Opus 5.6, high effort");
    const name = (source: ArenaRecipeDto, over: Partial<ArenaRecipeDto>) =>
      variationName(source, { ...source, ...over }, MODELS.providers);
    const review = [{ path: "review/SKILL.md", content: "1" }];
    const added = recipe("b", "Opus 5.6, high effort + review", { skill_files: review });
    expect(name(auto, { skill_files: review })).toBe(added.name);
    expect(name(added, { skill_files: [] })).toBe(auto.name);
    expect(name(added, { model: "sonnet", effort: "low" })).toBe("Sonnet 5.6, low effort + review");
    const own = recipe("c", "My usual", { prompt: "x" });
    expect(name(own, { prompt: "y" })).toBe("My usual, other instructions");
    expect(name(own, { model: "sonnet" })).toBe("My usual, on Sonnet 5.6");
    expect(name(own, { effort: null })).toBe("My usual, default effort");

    expect(freeName(auto.name, [auto])).toEqual({
      name: "Opus 5.6, high effort 2",
      id: "opus-5-6-high-effort-2",
    });
    const long = "x".repeat(120);
    const free = freeName(long, [recipe("x".repeat(64), long)]);
    expect(free.name).toHaveLength(120);
    expect(free.id).toBe(`${"x".repeat(62)}-2`);
  });

  it("makes an id the server takes from any name", () => {
    expect(idOf("Opus 5.6, high effort")).toBe("opus-5-6-high-effort");
    expect(idOf("日本")).toMatch(/^setup-[a-z0-9]+$/);
    expect(idOf("x".repeat(90))).toHaveLength(64);
  });
});

describe("the new task's command", () => {
  it.each([
    ["node --test", ["node", "--test"]],
    [`npm run "my test" -- 'a b'c ""`, ["npm", "run", "my test", "--", "a bc", ""]],
    // Nothing a shell would do something with is special.
    ["echo $HOME; rm *", ["echo", "$HOME;", "rm", "*"]],
    ["  ", []],
    [`node "open`, undefined],
  ])("splits %s", (text, words) => {
    expect(splitCommand(text)).toEqual(words);
  });
});

describe("setups that take turns", () => {
  it("puts those that share an account, even through a third, in one line", () => {
    const { setups } = estimate({
      task_id: "s-env-template",
      repeats: 1,
      setups: ["opus-high", "codex", "sonnet-team"].map((recipe_id) => ({ recipe_id })),
    });
    const ids = () => linesOf(setups).map((line) => line.map(({ recipe_id }) => recipe_id));
    expect(ids()).toEqual([["codex"], ["opus-high", "sonnet-team"]]);
    setups[2]!.provider_accounts = ["claude", "codex"];
    expect(ids()).toEqual([["opus-high", "codex", "sonnet-team"]]);
  });
});

describe("the chart's geometry", () => {
  const point = (key: string, x: number, y: number): PlotPoint => ({ key, name: key, x, y });

  it.each([1.4, 0.0032, 7, 99, 573_000, 1])("ends the axis for %d on a round step", (max) => {
    const ticks = ticksTo(max);
    expect(ticks[0]).toBe(0);
    expect(ticks.at(-1)).toBeGreaterThanOrEqual(max);
    expect(ticks.at(-2)).toBeLessThan(max);
    expect(ticks.length).toBeLessThanOrEqual(6);
  });

  it("has an axis when nothing was used", () => {
    expect(ticksTo(0)).toEqual([0, 1]);
  });

  it.each([
    ["desktop", 1080],
    ["phone", 330],
  ])("keeps every name inside the plot and off the others, %s", (_, width) => {
    const area = { left: 46, right: width - 18, top: 16, bottom: 290 };
    // Crowded on purpose: near one another, on the same spot, and in the corners.
    const points = [
      [1.4, 0.92],
      [1.38, 0.92],
      [1.4, 0.92],
      [1.5, 1],
      [0, 0],
      [0.01, 0.99],
      [0.7, 0.9],
      [0.72, 0.89],
    ].map(([x, y], index) => point(`A setup with name ${index}`, x!, y!));
    const placed = placePoints(points, 1.5, area);
    const boxes = placed.map(({ label }) => {
      // 6.5 is more than the widest name measures for each letter in the browser.
      const length = label.text.length * 6.5;
      const left = label.anchor === "start" ? label.x : label.x - length;
      return { left, right: left + length, top: label.y - 7, bottom: label.y + 7 };
    });
    for (const [index, box] of boxes.entries()) {
      expect(placed[index]!.label.text).not.toBe("");
      expect(box.left).toBeGreaterThanOrEqual(area.left);
      expect(box.right).toBeLessThanOrEqual(area.right);
      for (const other of boxes.slice(index + 1)) {
        const isApart =
          box.right <= other.left ||
          other.right <= box.left ||
          box.bottom <= other.top ||
          other.bottom <= box.top;
        expect(isApart).toBe(true);
      }
      for (const { cx, cy } of placed) {
        expect(cx > box.left && cx < box.right && cy > box.top && cy < box.bottom, `${index}`).toBe(
          false,
        );
      }
    }
  });
});
