/** The tracker, the three steps of Prepare, the score, the profile and the questions (#120). */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  applierApplicationSchema,
  applierContextSchema,
  applierFitLabel,
  applierFitScore,
  applierIndexSchema,
  type ApplierApplication,
  type ChatModelChoice,
} from "@holt/shared";
import type { InjectOptions } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { Applier } from "../src/applier/applier.js";
import { flagClaims, vocabulary } from "../src/applier/claims.js";
import { inPosting, inProfile, plain } from "../src/applier/quotes.js";
import { openDatabase } from "../src/db.js";
import { loadMigrations, migrate } from "../src/migrate.js";
import type { DocumentSessions } from "../src/sessions/private-documents.js";
import { startFullApp } from "./boundaries/full-app.js";
import type { FakeChatProcess } from "./chat-helpers.js";
import { makeTempDir } from "./helpers.js";

const API = "/api/applier";
const ABOUT = {
  name: "about me.md",
  text: "# Quarry Finch\n\n- Built a wind-powered seed sorter in **Python** at Glass Orchard.\n- Tutored statistics for 2 years.",
  use: "about",
};
const FACTS = {
  work_authorization: "Needs visa sponsorship",
  degree: "BSc Applied Botany",
  graduation: "2027-05",
};
const POSTING = [
  "Brindle Comet is hiring a Cloud Orchard Technician.",
  "• You must be a US citizen; we cannot sponsor visas.",
  "You need Python. Kubernetes is a plus.",
].join("\n");
const ROLE = {
  company: "Brindle Comet",
  role: "Cloud Orchard Technician",
  link: "https://jobs.example/orchard/7?utm_source=feed",
  date: "2026-12-20",
  posting: POSTING,
};
const CLEAR = { verdict: "clear", quote: "", reason: "Nothing stands in the way." };
const CHECK = {
  work_authorization: CLEAR,
  degree: CLEAR,
  company: "Brindle Comet",
  role: "Cloud Orchard Technician",
};
const CITIZEN = {
  verdict: "dealbreaker",
  quote: "You must be a US citizen; we cannot sponsor visas.",
  reason: "You need sponsorship and they do not offer it.",
};
const SCORE = {
  requirements: [
    { text: "Python", kind: "must", mark: "met", proof: "seed sorter in Python" },
    { text: "Kubernetes", kind: "nice", mark: "missing", proof: "" },
  ],
};
const DRAFT = {
  resume: "# Quarry Finch\n\n- Built a seed sorter in Python.\n- Ran it on Kubernetes.",
  cover_letter: "Dear Brindle Comet,\n\nI tutored statistics for 2 years.",
  choices: [{ document: ABOUT.name, item: "Seed sorter", reason: "They ask for Python." }],
};
const SONNET: ChatModelChoice = { provider: "orchard", model: "sonnet", effort: "high" };
const HAIKU: ChatModelChoice = { provider: "orchard", model: "haiku", effort: null };

async function fixture({ profile = true, maxSessions = 4 } = {}) {
  const app = await startFullApp({
    sessions: { max_sessions: maxSessions },
    providers: {
      orchard: {
        prompt: "",
        supports_read_only: false,
        read_only_args: [],
        argv: ["claude"],
        models: [
          {
            id: "sonnet",
            display_name: "Sonnet",
            overflow: false,
            supported_efforts: ["low", "high"],
          },
          { id: "haiku", display_name: "Haiku", overflow: false, supported_efforts: [] },
          {
            id: "sonnet[1m]",
            display_name: "Sonnet 1M",
            overflow: false,
            supported_efforts: ["low"],
          },
        ],
      },
    },
  });
  const { cookie } = await app.pair();
  const inject = (
    method: NonNullable<InjectOptions["method"]>,
    path: string,
    payload?: Record<string, unknown>,
  ) =>
    app.inject({ method, url: API + path, ...(payload === undefined ? {} : { payload }) }, cookie);
  if (profile) {
    expect((await inject("PUT", "/context", ABOUT)).statusCode).toBe(200);
    expect((await inject("PUT", "/profile", FACTS)).statusCode).toBe(200);
  }
  const index = async () => applierIndexSchema.parse((await inject("GET", "")).json());
  const add = async (over: Record<string, unknown> = {}) => {
    const response = await inject("POST", "/applications", { ...ROLE, ...over });
    expect(response.statusCode).toBe(201);
    return applierApplicationSchema.parse(response.json()).id;
  };
  const get = async (id: string) =>
    applierApplicationSchema.parse((await inject("GET", `/applications/${id}`)).json());
  const prepare = (id: string, over: Record<string, unknown> = {}) =>
    inject("POST", `/applications/${id}/runs`, { choice: SONNET, ...over });
  const patch = (id: string, body: Record<string, unknown>) =>
    inject("PATCH", `/applications/${id}`, body);
  /** The nth model call, once it has its request. */
  const call = async (nth: number): Promise<FakeChatProcess> => {
    await vi.waitFor(() =>
      expect(app.chat.processes[nth]?.sent("document_request")).toHaveLength(1),
    );
    return app.chat.processes[nth]!;
  };
  const answer = (process: FakeChatProcess, reply: unknown) => {
    process.say({
      type: "document_result",
      text: typeof reply === "string" ? reply : JSON.stringify(reply),
    });
    process.say({ type: "document_cleaned" });
    process.exit(0);
  };
  const until = async (id: string, test: (role: ApplierApplication) => void) => {
    let role!: ApplierApplication;
    await vi.waitFor(async () => {
      role = await get(id);
      test(role);
    });
    return role;
  };
  const ended = (id: string, state = "completed") =>
    until(id, (role) => expect(role.latest_run?.state).toBe(state));
  /** Answers one whole run, from model call `from`. */
  const runAll = async (id: string, from = 0, replies: unknown[] = [CHECK, SCORE, DRAFT]) => {
    for (const [offset, reply] of replies.entries()) answer(await call(from + offset), reply);
    return ended(id);
  };
  const files = (process: FakeChatProcess) =>
    (process.sent("document_request")[0]?.["files"] ?? []) as { name: string; text: string }[];
  return {
    app,
    inject,
    index,
    add,
    get,
    prepare,
    patch,
    call,
    answer,
    until,
    ended,
    runAll,
    files,
  };
}

describe("the fit score", () => {
  const marks = (text: string) =>
    text.split(" ").map((entry) => {
      const [kind, counted] = entry.split(":") as ["must" | "nice", "met" | "partly" | "missing"];
      return { kind, counted };
    });

  it.each([
    ["must:met", 100],
    ["must:missing", 0],
    ["must:partly", 50],
    // (3 + 1.5 + 0) / 9
    ["must:met must:partly must:missing", 50],
    // (3 + 0) / 4
    ["must:met nice:missing", 75],
    // (0 + 1) / 4
    ["must:missing nice:met", 25],
    // (3 + 3 + 0 + 0.5) / 11 = 59.09
    ["must:met must:met must:missing nice:partly nice:missing", 59],
  ])("scores %s as %i, every time and in any order", (text, expected) => {
    expect(applierFitScore(marks(text))).toBe(expected);
    expect(applierFitScore(marks(text))).toBe(expected);
    expect(applierFitScore(marks(text).reverse())).toBe(expected);
  });

  it("gives no score without requirements, and names each score", () => {
    expect(applierFitScore([])).toBeNull();
    expect([100, 75, 74, 50, 49, 0].map(applierFitLabel)).toEqual([
      "Strong",
      "Strong",
      "Possible",
      "Possible",
      "Long shot",
      "Long shot",
    ]);
  });
});

describe("quotes", () => {
  it("finds a line of the posting whatever its case, quote marks and spacing", () => {
    expect(inPosting(POSTING, "you must be a **US citizen**;\n we cannot sponsor visas.")).toBe(
      true,
    );
    expect(inPosting("It’s “full-time”.", `It's "full-time"`)).toBe(true);
  });

  it("does not take a line that is not there, a piece of a word, or a trifle", () => {
    expect(inPosting(POSTING, "Applicants must hold a security clearance")).toBe(false);
    expect(inPosting(POSTING, "ou must be a US citizen")).toBe(false);
    expect(inPosting(POSTING, "Kubernetes")).toBe(false);
    expect(inPosting(POSTING, "")).toBe(false);
    expect(inPosting(POSTING, "... ")).toBe(false);
  });

  it("takes a short proof as a whole word, from one text at a time", () => {
    const texts = [plain("Languages: C++, Go"), plain("Tutored statistics")];
    expect(inProfile(texts, "C++")).toBe(true);
    expect(inProfile(texts, "o")).toBe(false);
    expect(inProfile(texts, "Lang")).toBe(false);
    expect(inProfile(texts, "Go Tutored")).toBe(false);
  });
});

describe("claims", () => {
  const known = vocabulary([ABOUT.text, ...Object.values(FACTS), ROLE.company, ROLE.role]);
  const posting = vocabulary([POSTING]);
  const names = (resume: string, format: "markdown" | "latex" = "markdown", letter = "ok") =>
    flagClaims({ resume, cover_letter: letter, format }, known, posting).map(({ name }) => name);

  it("flags names and figures that the profile does not hold, and says where", () => {
    expect(flagClaims({ ...DRAFT, format: "markdown" }, known, posting)).toEqual([
      { part: "resume", name: "Kubernetes", line: "Ran it on Kubernetes.", in_posting: true },
    ]);
    expect(names("- Led the Velvet Harbor rebuild and cut waste by 40%")).toEqual([
      "Velvet Harbor",
      "40",
    ]);
    expect(names("## Moonbeam Labs, 2019")).toEqual(["Moonbeam Labs", "2019"]);
    expect(names("- Terraform, Python, AWS")).toEqual(["Terraform", "AWS"]);
    expect(names("ok", "markdown", "I know React Native well.")).toEqual(["React Native"]);
  });

  it("leaves alone what the profile holds, headings, and how a line opens", () => {
    expect(
      names(
        [
          "# Quarry Finch",
          "## Technical Skills",
          "**Languages:** Python",
          "- Designed, built and shipped a seed-sorter.",
          "- Glass Orchard's sorter ran for 2 years",
          "BSc Applied Botany, May 2027",
          "December 23, 2026",
          "[Quarry](https://quarry.example/Zebra)",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("reads the words of a LaTeX document and not its commands", () => {
    const latex =
      "\\documentclass{Article}\\usepackage{Fancy}\n\\begin{document}\n\\section{Projects}\n% Hidden Note\n" +
      "\\textbf{Quarry Finch}\n\\begin{itemize}\\item Built it in Python and \\emph{Fortran} \\end{itemize}\n\\end{document}";
    expect(names(latex, "latex")).toEqual(["Fortran"]);
  });
});

describe("Prepare", () => {
  it("stops at a clear dealbreaker: no scoring or drafting call, and the posting's own line", async () => {
    const { app, add, prepare, call, answer, ended, files, inject, runAll } = await fixture();
    const id = await add();
    expect((await prepare(id)).json()).toMatchObject({ status: "preparing" });
    const check = await call(0);
    // Small and cheap: the posting and the exact facts, no document, the lowest effort.
    expect(files(check).map(({ name }) => name)).toEqual(["posting.md", "exact-facts.md"]);
    expect(files(check)[1]?.text).toContain("Needs visa sponsorship");
    expect(check.config).toMatchObject({ args: ["--model", "sonnet", "--effort", "low"] });
    answer(check, { ...CHECK, work_authorization: CITIZEN });
    const role = await ended(id);
    expect(role).toMatchObject({
      status: "dealbreaker",
      score: null,
      fit: null,
      versions: [],
      latest_run: { check: { work_authorization: CITIZEN } },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.chat.processes).toHaveLength(1);

    // "Prepare all" leaves it alone; "Prepare anyway" goes on without a second check.
    expect((await inject("POST", "/prepare", { choice: SONNET, ids: [id] })).statusCode).toBe(202);
    expect(app.chat.processes).toHaveLength(1);
    expect((await prepare(id, { anyway: true })).statusCode).toBe(202);
    const done = await runAll(id, 1, [SCORE, DRAFT]);
    expect(done).toMatchObject({ status: "ready", score: 75, latest_version: 1 });
    expect(app.chat.processes).toHaveLength(3);
  });

  it("treats a quote that is not in the posting as unclear, flags it and goes on", async () => {
    const { add, prepare, runAll } = await fixture();
    const id = await add();
    await prepare(id);
    const invented = { ...CITIZEN, quote: "Applicants must hold a top secret clearance." };
    const role = await runAll(id, 0, [{ ...CHECK, work_authorization: invented }, SCORE, DRAFT]);
    expect(role.status).toBe("ready");
    expect(role.latest_run?.check?.work_authorization).toMatchObject({
      verdict: "unclear",
      quote: "",
    });
  });

  it("cannot call a dealbreaker on a fact the owner has not given", async () => {
    const { add, prepare, runAll, inject } = await fixture();
    await inject("PUT", "/profile", { ...FACTS, work_authorization: "" });
    const id = await add();
    await prepare(id);
    const role = await runAll(id, 0, [{ ...CHECK, work_authorization: CITIZEN }, SCORE, DRAFT]);
    expect(role.latest_run?.check?.work_authorization).toMatchObject({
      verdict: "unclear",
      quote: CITIZEN.quote,
      reason: "My profile does not say, so Holt cannot tell.",
    });
  });

  it("computes the score itself and does not count a mark whose proof is not in the profile", async () => {
    const { add, prepare, runAll, call, answer, get, files } = await fixture();
    const id = await add();
    await prepare(id);
    answer(await call(0), CHECK);
    const marks = {
      requirements: [
        ...SCORE.requirements,
        { text: "Five years of Go", kind: "must", mark: "met", proof: "Five years of Go" },
      ],
    };
    answer(await call(1), marks);
    const drafting = await call(2);
    // Saved before the draft, so a failed draft still leaves the score.
    // (3 for Python + 0 for the unproven must-have + 0 for the nice-to-have) / 7
    expect(await get(id)).toMatchObject({
      score: 43,
      latest_run: { step: "draft" },
      fit: { requirements: [{ counted: "met" }, { counted: "missing" }, { counted: "missing" }] },
    });
    expect(files(drafting).at(-1)).toEqual({
      name: "requirements.md",
      text: "- Python (must have: met)\n- Kubernetes (nice to have: missing)\n- Five years of Go (must have: missing)",
    });
    answer(drafting, DRAFT);
    const role = await runAll(id, 3, []);
    expect(role).toMatchObject({ status: "ready", score: 43 });
    // A low score stopped nothing, and the claim that is not in the profile is flagged.
    expect(role.versions[0]?.flags).toEqual([
      { part: "resume", name: "Kubernetes", line: "Ran it on Kubernetes.", in_posting: true },
    ]);
    expect(role.versions[0]).toMatchObject({ format: "markdown", model: "sonnet" });
  });

  it("clears a flag once My profile holds the fact, and gives the letter the same check", async () => {
    const { add, prepare, runAll, inject, get } = await fixture();
    const id = await add();
    await prepare(id);
    await runAll(id);
    const text = `${ABOUT.text}\n- Ran a Kubernetes cluster.`;
    await inject("PUT", "/context", { ...ABOUT, text });
    expect((await get(id)).versions[0]?.flags).toEqual([]);
    const edited = await inject("POST", `/applications/${id}/versions`, {
      ...DRAFT,
      cover_letter: "I also know Terraform well.",
    });
    expect(edited.json()).toMatchObject({
      versions: [{ version: 2, flags: [{ part: "cover_letter", name: "Terraform" }] }, {}],
    });
  });

  it("runs with the model chosen for it, and a later choice changes only later runs", async () => {
    const { add, prepare, runAll, inject, index, call, answer, ended } = await fixture();
    expect((await index()).choice).toEqual({ provider: "orchard", model: "sonnet", effort: null });
    expect((await inject("PUT", "/choice", { ...SONNET })).json()).toMatchObject({
      choice: SONNET,
    });
    const first = await add();
    const second = await add({
      role: "Night Orchard Technician",
      link: "",
      posting: "Night work.",
    });
    await prepare(first);
    answer(await call(0), CHECK);
    // The picker changes while the first run is under way.
    expect((await inject("PUT", "/choice", { ...HAIKU })).json()).toMatchObject({ choice: HAIKU });
    const scoring = await call(1);
    expect(scoring.config).toMatchObject({ args: ["--model", "sonnet", "--effort", "high"] });
    answer(scoring, SCORE);
    const drafting = await call(2);
    expect(drafting.config).toMatchObject({ args: ["--model", "sonnet", "--effort", "high"] });
    answer(drafting, DRAFT);
    expect((await ended(first)).latest_run).toMatchObject({ model: "sonnet", effort: "high" });

    await prepare(second, { choice: HAIKU });
    expect((await call(3)).config).toMatchObject({ args: ["--model", "haiku"] });
    expect((await runAll(second, 3)).latest_run).toMatchObject({ model: "haiku", effort: null });
    expect((await index()).applications.map(({ latest_run }) => latest_run?.model).sort()).toEqual([
      "haiku",
      "sonnet",
    ]);
    for (const choice of [
      { ...SONNET, model: "opus" },
      { ...SONNET, effort: "max" },
      { ...SONNET, provider: "unknown" },
    ]) {
      expect((await inject("PUT", "/choice", choice)).statusCode).toBe(400);
      expect((await prepare(first, { choice })).json()).toEqual({ error: "provider_unavailable" });
    }
  });

  it("prepares all it was shown, two at a time, and only roles that still wait", async () => {
    const { app, add, inject, index, call, answer, ended, prepare, runAll, patch } =
      await fixture();
    const ids: string[] = [];
    for (const name of ["One", "Two", "Three", "Four"]) {
      ids.push(await add({ role: `${name} Technician`, link: "", posting: `${name} orchard.` }));
    }
    await patch(ids[3]!, { status: "withdrawn" });
    const response = await inject("POST", "/prepare", { choice: SONNET, ids });
    expect(response.statusCode).toBe(202);
    await call(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.chat.processes).toHaveLength(2);
    expect((await index()).applications.map(({ status }) => status)).toEqual([
      "withdrawn",
      "preparing",
      "preparing",
      "preparing",
    ]);
    expect((await index()).applications[1]?.latest_run?.state).toBe("queued");
    // A second tap changes nothing.
    expect((await prepare(ids[2]!)).json()).toEqual({ error: "busy" });
    for (const nth of [0, 1]) {
      answer(await call(nth), { ...CHECK, degree: { verdict: "maybe" } });
    }
    // A reply that does not fit the schema ends its run, and the next role gets its turn.
    await ended(ids[0]!, "failed");
    await ended(ids[1]!, "failed");
    await runAll(ids[2]!, 2);
  });

  it("waits for a free session instead of failing", async () => {
    const sessions = {
      providers: () => ["orchard"],
      models: () => [
        {
          provider: "orchard",
          label: "Orchard",
          models: [],
          default_model: "default",
          default_effort: null,
          source: "default" as const,
        },
      ],
      free: false,
      hasCapacity() {
        return this.free;
      },
      run: vi.fn<DocumentSessions["run"]>(async () => JSON.stringify(CHECK)),
    };
    const dataDir = makeTempDir();
    const db = openDatabase(dataDir);
    migrate(db);
    const applier = Applier.open({
      dataDir,
      db,
      sessions,
      audit: () => ({ ok: false }),
      capacityPollMs: 5,
    })!;
    applier.saveContext(ABOUT as Parameters<Applier["saveContext"]>[0], "test");
    const created = applier.create({ ...ROLE, allow_duplicate: false }, "test");
    if (!("id" in created)) throw new Error("the role is new");
    const choice = { provider: "orchard", model: "default", effort: null };
    expect(applier.prepare(created.id, choice, false, "test")).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sessions.run).not.toHaveBeenCalled();
    expect(applier.get(created.id)?.latest_run).toMatchObject({ state: "queued", step: null });
    sessions.free = true;
    await vi.waitFor(() => expect(sessions.run).toHaveBeenCalled());
    await applier.drain();
    db.close();
  });

  it("can be stopped while it runs and while it waits, and then prepared again", async () => {
    const { app, add, prepare, call, inject, get, runAll } = await fixture();
    const ids: string[] = [];
    for (const name of ["One", "Two", "Three"]) {
      const id = await add({ role: `${name} Technician`, link: "", posting: `${name} orchard.` });
      ids.push(id);
      await prepare(id);
    }
    await call(1);
    for (const id of [ids[2]!, ids[0]!]) {
      const stopped = await inject("POST", `/applications/${id}/stop`, { kind: "prepare" });
      expect(stopped.json()).toMatchObject({
        status: "queued",
        latest_run: { state: "stopped", reason: "stopped" },
      });
    }
    await vi.waitFor(() => expect(app.chat.processes[0]?.stopped).toBe(true));
    await inject("POST", `/applications/${ids[1]!}/stop`, { kind: "prepare" });
    expect(app.chat.processes).toHaveLength(2);
    expect((await get(ids[0]!)).versions).toEqual([]);
    await vi.waitFor(async () => expect((await prepare(ids[0]!)).statusCode).toBe(202));
    expect(await runAll(ids[0]!, 2)).toMatchObject({ status: "ready", latest_version: 1 });
  });

  it("says why a run failed, puts the role back, and keeps the earlier documents", async () => {
    const { add, prepare, call, answer, ended, runAll, app } = await fixture();
    const id = await add();
    await prepare(id);
    answer(await call(0), "Sorry, I cannot do that.");
    expect(await ended(id, "failed")).toMatchObject({
      status: "queued",
      latest_run: { reason: "parse", step: null },
    });
    await prepare(id);
    await runAll(id, 1);
    await prepare(id);
    (await call(4)).exit(1);
    const failed = await ended(id, "failed");
    expect(failed).toMatchObject({
      status: "ready",
      latest_version: 1,
      score: 75,
      latest_run: { reason: "provider" },
    });
    // The log and the audit hold ids, sizes and the model, and no text.
    const kept = JSON.stringify(app.audit()) + app.logs();
    for (const text of [POSTING, ROLE.company, ABOUT.name, FACTS.degree, "Sorry", "seed sorter"]) {
      expect(kept).not.toContain(text);
    }
    expect(app.audit().find(({ action }) => action === "applier.run.start")?.detail).toBe(
      JSON.stringify({
        application_id: id,
        kind: "prepare",
        provider: "orchard",
        model: "sonnet",
        effort: "high",
        anyway: false,
      }),
    );
  });

  it("refuses a run without anything in About me", async () => {
    const { add, prepare, inject, index } = await fixture({ profile: false });
    const id = await add();
    expect((await prepare(id)).json()).toEqual({ error: "empty_context" });
    // Writing instructions are not facts.
    await inject("PUT", "/context", { name: "tone.md", text: "Be brief.", use: "instructions" });
    expect((await prepare(id)).json()).toEqual({ error: "empty_context" });
    expect((await index()).profile).toEqual({
      about: false,
      work_authorization: false,
      degree: false,
    });
  });

  it("gives the draft the instructions apart from the facts, and never scores with them", async () => {
    const { add, prepare, call, answer, inject, files } = await fixture();
    await inject("PUT", "/context", { name: "tone.md", text: "Be brief.", use: "instructions" });
    const id = await add();
    await prepare(id);
    answer(await call(0), CHECK);
    const scoring = await call(1);
    expect(files(scoring).map(({ name }) => name)).toEqual([
      "posting.md",
      "exact-facts.md",
      `about/${ABOUT.name}`,
    ]);
    answer(scoring, SCORE);
    const drafting = await call(2);
    expect(files(drafting).map(({ name }) => name)).toEqual([
      "posting.md",
      "exact-facts.md",
      `about/${ABOUT.name}`,
      "instructions/tone.md",
      "requirements.md",
    ]);
    // The posting is a file in every step and never part of an instruction.
    for (const process of [scoring, drafting]) {
      expect(process.config.mode).toBe("document");
      expect(process.sent("document_request")[0]?.["instruction"]).not.toContain("Brindle");
    }
  });

  it("leaves the owner's stage alone when an applied role is prepared again", async () => {
    const { add, prepare, patch, runAll } = await fixture();
    const id = await add();
    await patch(id, { status: "applied", sent: { version: null, date: "2026-12-21" } });
    expect((await prepare(id)).json()).toMatchObject({ status: "applied" });
    expect(await runAll(id)).toMatchObject({
      status: "applied",
      latest_version: 1,
      sent: { version: null },
    });
  });
});

describe("the tracker", () => {
  it("records the version sent once, and nothing changes that record later", async () => {
    const { app, add, prepare, runAll, patch, inject, get } = await fixture();
    const id = await add();
    await prepare(id);
    await runAll(id);
    expect((await patch(id, { status: "applied" })).json()).toEqual({ error: "sent_required" });
    const sent = { version: 1, date: "2026-12-21" };
    expect((await patch(id, { status: "applied", sent: { ...sent, version: 9 } })).json()).toEqual({
      error: "no_documents",
    });
    expect(
      (await patch(id, { status: "applied", sent: { ...sent, date: "2999-01-01" } })).json(),
    ).toEqual({ error: "invalid_date" });
    const applied = applierApplicationSchema.parse(
      (await patch(id, { status: "applied", sent })).json(),
    );
    expect(applied).toMatchObject({ status: "applied", sent });

    await inject("POST", `/applications/${id}/versions`, { ...DRAFT, resume: "# Rewritten" });
    expect((await patch(id, { sent: { version: 2, date: "2026-12-22" } })).json()).toEqual({
      error: "sent_recorded",
    });
    await patch(id, { status: "ready" });
    await patch(id, { status: "applied" });
    await patch(id, { status: "interview" });
    const later = await get(id);
    expect(later).toMatchObject({ status: "interview", latest_version: 2 });
    expect(later.sent).toEqual(applied.sent);
    expect((await inject("GET", `/applications/${id}/versions/1/resume/md`)).body).toBe(
      DRAFT.resume,
    );
    // The database holds to it too.
    const { db } = app.server;
    for (const change of [
      "UPDATE applier_sent SET version = 2",
      "DELETE FROM applier_sent",
      "UPDATE applier_versions SET resume = 'x'",
      "DELETE FROM applier_versions",
    ]) {
      expect(() => db.exec(change), change).toThrow(/does not change/);
    }
  });

  it("lets the owner set the later stages, and keeps Holt's own from them", async () => {
    const { add, patch, prepare, call } = await fixture();
    const id = await add();
    expect((await patch(id, { status: "preparing" })).statusCode).toBe(400);
    expect((await patch(id, { status: "ready" })).json()).toEqual({ error: "no_documents" });
    for (const status of ["assessment", "interview", "offer", "rejected", "withdrawn", "queued"]) {
      expect((await patch(id, { status })).json()).toMatchObject({ status });
    }
    await prepare(id);
    await call(0);
    expect((await patch(id, { status: "queued" })).json()).toEqual({ error: "busy" });
    expect((await patch(id, { status: "withdrawn" })).json()).toMatchObject({
      status: "withdrawn",
    });
  });

  it("keeps Holt's score beside the owner's", async () => {
    const { add, prepare, runAll, patch } = await fixture();
    const id = await add();
    await prepare(id);
    await runAll(id);
    expect((await patch(id, { score_override: 40 })).json()).toMatchObject({
      score: 75,
      score_override: 40,
      fit: { score: 75 },
    });
    expect((await patch(id, { score_override: 101 })).statusCode).toBe(400);
    expect((await patch(id, { score_override: null })).json()).toMatchObject({
      score: 75,
      score_override: null,
    });
  });

  it("points out a likely duplicate and lets the owner add it all the same", async () => {
    const { add, inject, index } = await fixture();
    const id = await add();
    const other = { company: "Other", role: "Other", link: "", posting: "Something else." };
    for (const over of [
      { ...other, link: "https://www.jobs.example/orchard/7/?ref=mail" },
      { ...other, company: "brindle  comet", role: "CLOUD orchard technician" },
      { ...other, posting: POSTING.replaceAll("\n", "\n\n") },
    ]) {
      const refused = await inject("POST", "/applications", { ...ROLE, ...over });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: "duplicate", duplicate: { id } });
    }
    await add({ ...other, link: "https://jobs.example/orchard/8" });
    await add({ allow_duplicate: true });
    expect((await index()).applications).toHaveLength(3);
  });

  it("needs only a posting, and takes the names from it when the role is prepared", async () => {
    const { add, inject, prepare, runAll } = await fixture();
    for (const link of ["javascript:alert(1)", "https://user:pw@jobs.example", "nonsense"]) {
      expect((await inject("POST", "/applications", { ...ROLE, link })).statusCode).toBe(400);
    }
    const id = await add({ company: "", role: "", link: "" });
    await prepare(id);
    // A name the posting does not hold is not taken.
    const role = await runAll(id, 0, [{ ...CHECK, company: "Invented Inc" }, SCORE, DRAFT]);
    expect(role).toMatchObject({ company: "", role: "Cloud Orchard Technician", link: null });
  });

  it("adds, fills, reorders, hides and deletes columns", async () => {
    const { inject, index, add, patch, get } = await fixture();
    const shown = async () =>
      (await index()).columns.filter((column) => column.shown).map(({ id }) => id);
    expect(await shown()).toEqual(["company", "role", "status", "score", "sent"]);
    const added = applierIndexSchema.parse(
      (await inject("POST", "/columns", { label: " Referral " })).json(),
    );
    const own = added.columns.find(({ label }) => label === "Referral")!.id;
    const id = await add();
    await patch(id, { cells: { [own]: "Ask Wren" }, deadline: "2027-01-05", source: "Newsletter" });
    expect(await get(id)).toMatchObject({
      cells: { [own]: "Ask Wren" },
      deadline: "2027-01-05",
      source: "Newsletter",
    });
    expect((await patch(id, { cells: { company: "x" } })).json()).toEqual({
      error: "unknown_column",
    });

    await inject("PUT", "/columns", { shown: ["role", own, "deadline", "company"] });
    expect(await shown()).toEqual(["role", own, "deadline", "company"]);
    for (const bad of [["company"], ["role", "role"], ["role", "nope"]]) {
      expect((await inject("PUT", "/columns", { shown: bad })).statusCode).toBe(400);
    }
    // Hidden is not gone.
    await inject("PUT", "/columns", { shown: ["role"] });
    expect((await get(id)).cells).toEqual({ [own]: "Ask Wren" });
    expect((await inject("DELETE", "/columns/company", {})).statusCode).toBe(404);
    expect((await inject("DELETE", `/columns/${own}`, {})).statusCode).toBe(200);
    expect((await get(id)).cells).toEqual({});
    for (let count = 0; count < 20; count += 1) {
      expect((await inject("POST", "/columns", { label: `C${count}` })).statusCode).toBe(201);
    }
    expect((await inject("POST", "/columns", { label: "One more" })).json()).toEqual({
      error: "column_limit",
    });
  });
});

describe("My profile", () => {
  it("keeps the exact facts and what each document is for", async () => {
    const { inject } = await fixture();
    const context = async () =>
      applierContextSchema.parse((await inject("GET", "/context")).json());
    expect(await context()).toMatchObject({ facts: FACTS, documents: [ABOUT] });
    await inject("PUT", "/context", { ...ABOUT, use: "instructions" });
    expect((await context()).documents).toEqual([{ ...ABOUT, use: "instructions" }]);
    for (const facts of [
      { ...FACTS, graduation: "May 2027" },
      { ...FACTS, extra: "x" },
    ]) {
      expect((await inject("PUT", "/profile", facts)).statusCode).toBe(400);
    }
    // A new file under an old name starts as facts again.
    await inject("DELETE", "/context", { name: ABOUT.name });
    await inject("PUT", "/context", ABOUT);
    expect((await context()).documents).toEqual([ABOUT]);
  });
});

describe("a large profile", () => {
  const lines = (label: string, bytes: number) => {
    let text = `# ${label}\n`;
    for (let index = 0; text.length < bytes; index += 1) {
      text += `- Entry ${index} of the made-up ${label} log: tuned the "orchard" gauge.\n`;
    }
    return `${text}- Last line of ${label}.`;
  };

  it("carries 170 KB and a long posting whole through every step, and keeps the check small", async () => {
    const { add, prepare, inject, call, answer, files, ended } = await fixture();
    const documents = [
      { name: "owner.md", text: lines("owner", 12_000), use: "about" },
      { name: "projects.md", text: lines("projects", 158_000), use: "about" },
      { name: "tone.md", text: "Be brief.", use: "instructions" },
    ];
    await inject("DELETE", "/context", { name: ABOUT.name });
    for (const document of documents) {
      expect((await inject("PUT", "/context", document)).statusCode).toBe(200);
    }
    const context = applierContextSchema.parse((await inject("GET", "/context")).json());
    expect(context.documents).toEqual(documents);
    expect(context.size.bytes).toBeGreaterThan(170_000);
    expect(context.size.bytes).toBeLessThan(context.size.limit / 2);

    const posting = lines("posting", 60_000);
    const id = await add({ posting });
    expect((await prepare(id)).statusCode).toBe(202);
    const check = await call(0);
    expect(files(check).map(({ name }) => name)).toEqual(["posting.md", "exact-facts.md"]);
    expect(files(check)[0]?.text.endsWith(posting)).toBe(true);
    expect(JSON.stringify(files(check))).not.toContain("projects log");
    answer(check, CHECK);
    const proof = "Last line of projects.";
    const scoring = await call(1);
    answer(scoring, {
      requirements: [{ text: "Gauges", kind: "must", mark: "met", proof }],
    });
    const drafting = await call(2);
    for (const process of [scoring, drafting]) {
      const sent = files(process);
      expect(sent.find(({ name }) => name === "about/owner.md")?.text).toBe(documents[0]?.text);
      expect(sent.find(({ name }) => name === "about/projects.md")?.text).toBe(documents[1]?.text);
      expect(sent[0]?.text.endsWith(posting)).toBe(true);
    }
    answer(drafting, { ...DRAFT, choices: [{ ...DRAFT.choices[0], document: "projects.md" }] });
    expect(await ended(id)).toMatchObject({ status: "ready", score: 100, latest_version: 1 });
  });

  it("refuses what is too large in full, and changes nothing", async () => {
    const { add, prepare, inject } = await fixture();
    const text = async () =>
      applierContextSchema.parse((await inject("GET", "/context")).json()).documents;
    // Counted in bytes, not in characters.
    for (const long of ["a".repeat(256 * 1024 + 1), "é".repeat(128 * 1024 + 1)]) {
      const refused = await inject("PUT", "/context", { ...ABOUT, text: long });
      expect(refused.statusCode).toBe(413);
      expect(refused.json()).toEqual({ error: "document_too_large" });
    }
    const huge = await inject("PUT", "/context", { ...ABOUT, text: "a".repeat(800 * 1024) });
    expect(huge.json()).toEqual({ error: "body_too_large" });
    expect(await text()).toEqual([ABOUT]);
    const id = await add();
    for (const path of ["", `/${id}`]) {
      const refused = await inject(path === "" ? "POST" : "PATCH", `/applications${path}`, {
        ...(path === "" ? ROLE : {}),
        posting: "a".repeat(64 * 1024 + 1),
      });
      expect(refused.json()).toEqual({ error: "posting_too_large" });
    }
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      const whole = { name, text: "a".repeat(256 * 1024), use: "about" };
      expect((await inject("PUT", "/context", whole)).statusCode).toBe(200);
    }
    expect((await prepare(id)).json()).toEqual({ error: "context_too_large" });
  });
});

describe("questions about a role", () => {
  it("answers from the profile, the posting and what was prepared, in its own private run", async () => {
    const { add, prepare, runAll, inject, call, answer, until, files, get } = await fixture();
    const id = await add();
    await prepare(id);
    await runAll(id);
    const ask = (body: Record<string, unknown>) =>
      inject("POST", `/applications/${id}/messages`, { choice: HAIKU, ...body });
    expect((await ask({})).statusCode).toBe(404);
    expect((await ask({ text: "Why no Kubernetes?" })).statusCode).toBe(202);
    expect((await ask({ text: "Again?" })).json()).toEqual({ error: "busy" });
    const process = await call(3);
    expect(process.config).toMatchObject({ mode: "document", args: ["--model", "haiku"] });
    const prepared = files(process).find(({ name }) => name === "prepared.md")?.text;
    expect(prepared).toContain("Fit score: 75");
    expect(prepared).toContain("They ask for Python.");
    expect(files(process).at(-1)).toEqual({
      name: "conversation.md",
      text: "Applicant:\nWhy no Kubernetes?",
    });
    process.exit(1);
    await until(id, (role) => expect(role.question_run?.state).toBe("failed"));
    // Asked again without typing it again.
    expect((await ask({})).statusCode).toBe(202);
    answer(await call(4), { answer: "It is not in **About me**." });
    const role = await until(id, (current) => expect(current.messages).toHaveLength(2));
    expect(role.messages.map(({ author, text }) => [author, text])).toEqual([
      ["owner", "Why no Kubernetes?"],
      ["holt", "It is not in **About me**."],
    ]);
    // A question is not a Prepare run and moves nothing.
    expect(await get(id)).toMatchObject({ status: "ready", latest_run: { model: "sonnet" } });
  });
});

describe("a restart", () => {
  it("leaves no role in Preparing and no run open", () => {
    const dataDir = makeTempDir();
    const db = openDatabase(dataDir);
    migrate(db);
    const role = (id: string, status: string) =>
      db
        .prepare(
          "INSERT INTO applier_applications (id, company, role, date, status, posting) VALUES (?, 'c', 'r', '2026-12-01', ?, 'p')",
        )
        .run(id, status);
    const run = (id: string, of: string, state: string, previous: string) =>
      db
        .prepare(
          "INSERT INTO applier_runs (id, application_id, kind, provider, state, step, previous_status, created_at) " +
            "VALUES (?, ?, 'prepare', 'claude', ?, 'score', ?, '2026-12-01')",
        )
        .run(id, of, state, previous);
    role("a", "preparing");
    run("ra", "a", "running", "dealbreaker");
    role("b", "preparing");
    run("rb", "b", "queued", "queued");
    role("c", "applied");
    run("rc", "c", "running", "applied");
    role("d", "preparing");
    const sessions = {
      providers: () => [],
      models: () => [],
      hasCapacity: () => true,
      run: vi.fn<DocumentSessions["run"]>(),
    };
    Applier.open({ dataDir, db, sessions, audit: () => ({ ok: false }) });
    expect(db.prepare("SELECT id, status FROM applier_applications ORDER BY id").all()).toEqual([
      { id: "a", status: "dealbreaker" },
      { id: "b", status: "queued" },
      { id: "c", status: "applied" },
      { id: "d", status: "queued" },
    ]);
    expect(db.prepare("SELECT DISTINCT state, reason, step FROM applier_runs").all()).toEqual([
      { state: "interrupted", reason: "interrupted", step: null },
    ]);
    expect(sessions.run).not.toHaveBeenCalled();
    db.close();
  });
});

describe("the tracker migration", () => {
  it("keeps every application, run, version and context document", () => {
    const migrations = join(makeTempDir(), "migrations");
    mkdirSync(migrations);
    for (const migration of loadMigrations().filter(({ version }) => version < 26)) {
      writeFileSync(join(migrations, migration.name), migration.sql);
    }
    const dataDir = makeTempDir();
    const db = openDatabase(dataDir);
    migrate(db, migrations);
    const id = (n: number) => `8e718c66-f784-4c6f-9906-0ec20c9e927${n}`;
    const old: [number, string][] = [
      [1, "drafting"],
      [2, "drafting"],
      [3, "sent"],
      [4, "closed"],
    ];
    for (const [n, status] of old) {
      db.prepare("INSERT INTO applier_applications VALUES (?, ?, ?, '2026-12-01', ?, ?)").run(
        id(n),
        `Company ${n}`,
        `Role ${n}`,
        status,
        `Posting ${n}`,
      );
    }
    const run = db.prepare(
      "INSERT INTO applier_runs VALUES (?, ?, 'claude', ?, ?, '2026-12-01T10:00:00.000Z')",
    );
    const runId = (n: number) => `1c1a3e0f-6a51-4c55-9a39-0c7e2f6a9a1${n}`;
    run.run(runId(1), id(1), "failed", "timeout");
    run.run(runId(2), id(2), "completed", null);
    run.run(runId(3), id(2), "interrupted", "interrupted");
    const version = db.prepare(
      "INSERT INTO applier_versions VALUES (?, ?, '2026-12-01T10:05:00.000Z', ?, ?, ?, ?, ?, ?)",
    );
    const choices = JSON.stringify([
      { document: "notes.md", item: "Sorter", reason: "Asked for." },
    ]);
    version.run(id(2), 1, "agent", runId(2), "# One", "Dear one", choices, '["notes.md"]');
    version.run(id(2), 2, "owner", null, "# Two", "Dear two", "[]", '["notes.md"]');
    version.run(id(3), 1, "owner", null, "# Sent", "Dear sent", "[]", "[]");
    mkdirSync(join(dataDir, "applier-context"), { mode: 0o700 });
    writeFileSync(join(dataDir, "applier-context", "notes.md"), "Built a sorter.", { mode: 0o600 });
    const before = Object.fromEntries(
      ["applier_applications", "applier_runs", "applier_versions"].map((table) => [
        table,
        db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Record<string, unknown>[],
      ]),
    );

    expect(migrate(db).applied).toContain("0026_applier_tracker.sql");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    for (const [table, rows] of Object.entries(before)) {
      const after = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
      expect(after).toHaveLength(rows.length);
      for (const [index, row] of rows.entries()) {
        // The stages have new names; the check on `applications` below covers those.
        const kept = "status" in row ? { ...row, status: expect.any(String) as string } : row;
        expect(after[index], table).toMatchObject(kept);
      }
    }

    const sessions = {
      providers: () => [],
      models: () => [],
      hasCapacity: () => true,
      run: vi.fn<DocumentSessions["run"]>(),
    };
    const applier = Applier.open({ dataDir, db, sessions, audit: () => ({ ok: false }) })!;
    const { applications } = applierIndexSchema.parse(applier.index());
    expect(Object.fromEntries(applications.map(({ role, status }) => [role, status]))).toEqual({
      "Role 1": "queued",
      "Role 2": "ready",
      "Role 3": "applied",
      "Role 4": "withdrawn",
    });
    const role = applierApplicationSchema.parse(applier.get(id(2)));
    expect(role).toMatchObject({
      posting: "Posting 2",
      latest_run: { state: "interrupted", model: null },
      versions: [
        { version: 2, format: "markdown", resume: "# Two", source: "owner" },
        {
          version: 1,
          format: "markdown",
          resume: "# One",
          cover_letter: "Dear one",
          choices: [{ document: "notes.md" }],
          missing_documents: [],
        },
      ],
    });
    // What was sent back then was never recorded, so Holt does not guess.
    expect(applier.get(id(3))?.sent).toBeNull();
    expect(applier.context().documents).toEqual([
      { name: "notes.md", text: "Built a sorter.", use: "about" },
    ]);
    db.close();
  });
});
