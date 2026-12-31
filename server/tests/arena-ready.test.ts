import { describe, expect, it, vi } from "vitest";
import { createReadiness } from "../src/arena/ready.js";
import type { StoredRecipe } from "../src/arena/recipes.js";
import type { ChatLauncher, ChatProcess } from "../src/chat/process.js";
import type { Provider } from "../src/sessions/providers.js";

const provider = (name: string, command: string): [string, Provider] => [
  name,
  { name, argv: [command], prompt: "", supportsReadOnly: false, readOnlyArgs: [] },
];
const recipe = (tool: string) => ({ tool, provider_account: `${tool}-main` }) as StoredRecipe;
const tooClose = (seconds: number) =>
  JSON.stringify({ type: "not_ready", reason: "login_too_close_to_expiry", seconds });
const READY = '{"type":"ready"}\n';
const starting = new AbortController().signal;

function fixture(answers: (string | Error)[]) {
  let now = Date.UTC(2026, 11, 30, 12, 0);
  const log: string[] = [];
  const agentctl = vi.fn(async (args: readonly string[]) => {
    log.push(args.join(" "));
    const answer = answers.shift() ?? "";
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const documents = {
    run: vi.fn(async (_account: string, _input: unknown, app: string) => {
      log.push(`message ${app}`);
      return "OK";
    }),
  };
  const launch = vi.fn<ChatLauncher["launch"]>(() => {
    log.push("renew");
    return {
      ready: Promise.resolve(),
      onExit: (handler: (info: { code: number; signal: null }) => void) =>
        handler({ code: 0, signal: null }),
      stop: async () => undefined,
    } as unknown as ChatProcess;
  });
  const notReady = createReadiness({
    providers: new Map([
      provider("claude-main", "claude"),
      provider("codex-main", "codex"),
      provider("gemini-main", "agy"),
    ]),
    documents,
    launcher: { launch },
    agentctl,
    now: () => now,
  });
  return {
    notReady,
    log,
    documents,
    launch,
    pass: (seconds: number) => {
      now += seconds * 1000;
    },
  };
}

describe("whether an Arena tool can start now", () => {
  it("asks once and spends nothing when the tool is ready", async () => {
    const { notReady, log } = fixture([READY]);
    expect(await notReady(recipe("claude"), 900)).toBeNull();
    expect(log).toEqual(["arena-ready claude 900"]);
  });

  it("renews Claude with one short message to the cheapest model, then asks again", async () => {
    const { notReady, log, documents } = fixture([tooClose(120), READY]);
    expect(await notReady(recipe("claude"), 900, starting)).toBeNull();
    expect(log).toEqual(["arena-ready claude 900", "message arena", "arena-ready claude 900"]);
    expect(documents.run.mock.calls[0]).toMatchObject([
      "claude-main",
      {},
      "arena",
      { model: "haiku", holdsSlot: true, signal: starting },
    ]);
  });

  it("renews Codex without a model", async () => {
    const { notReady, log, launch } = fixture([tooClose(1000), READY]);
    expect(await notReady(recipe("codex"), 900, starting)).toBeNull();
    expect(log).toEqual(["arena-ready codex 900", "renew", "arena-ready codex 900"]);
    expect(launch.mock.calls[0]![0]).toMatchObject({
      dir: null,
      config: { mode: "renew", command: "codex", args: [], env: {} },
    });
  });

  it("renews nothing unless a run starts", async () => {
    const { notReady, log } = fixture([tooClose(120), tooClose(1000), tooClose(1200)]);
    expect(await notReady(recipe("claude"), 900)).toBeNull();
    expect(await notReady(recipe("codex"), 900)).toBeNull();
    expect(await notReady(recipe("claude"), 900)).toMatch(/renews at about/);
    expect(log.filter((line) => !line.startsWith("arena-ready"))).toEqual([]);
  });

  it("says when to come back, and sends no message until then", async () => {
    const { notReady, documents, pass } = fixture([tooClose(1200), tooClose(200), READY]);
    const sentence = await notReady(recipe("claude"), 900, starting);
    expect(sentence).toMatch(
      /^Claude's sign-in renews at about \d\d:\d\d \S+\. Start the match after that\.$/,
    );
    expect(documents.run).not.toHaveBeenCalled();
    pass(1000);
    expect(await notReady(recipe("claude"), 900, starting)).toBeNull();
    expect(documents.run).toHaveBeenCalledTimes(1);
  });

  it("ends the wait, and what waits behind it, when the match is stopped", async () => {
    const { notReady, log, documents } = fixture([tooClose(60), READY]);
    const controller = new AbortController();
    let settle!: () => void;
    documents.run.mockImplementationOnce(async () => {
      log.push("message arena");
      await new Promise<void>((resolve) => (settle = resolve));
      throw new Error("interrupted");
    });
    const runs = [1, 2].map(() => notReady(recipe("claude"), 900, controller.signal));
    await vi.waitFor(() => expect(documents.run).toHaveBeenCalled());
    controller.abort();
    expect(await Promise.all(runs)).toEqual([null, null]);
    // The next match waits until the message has ended, and asks for itself.
    const next = notReady(recipe("claude"), 900, starting);
    expect(log).toHaveLength(2);
    settle();
    expect(await next).toBeNull();
    expect(log).toEqual(["arena-ready claude 900", "message arena", "arena-ready claude 900"]);
  });

  it("stops the renewal of Codex when the match is stopped", async () => {
    const { notReady, launch } = fixture([tooClose(60), READY]);
    const stop = vi.fn(async () => undefined);
    launch.mockImplementationOnce(
      () => ({ onExit: () => undefined, stop }) as unknown as ChatProcess,
    );
    const controller = new AbortController();
    const run = notReady(recipe("codex"), 900, controller.signal);
    await vi.waitFor(() => expect(launch).toHaveBeenCalled());
    controller.abort();
    expect(await run).toBeNull();
    expect(await notReady(recipe("codex"), 900, starting)).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("says so when a sign-in at its end cannot be renewed", async () => {
    const { notReady, documents } = fixture([tooClose(0), tooClose(0)]);
    documents.run.mockRejectedValueOnce(new Error("provider"));
    expect(await notReady(recipe("claude"), 900, starting)).toMatch(/could not be renewed/);
  });

  it("does not try to renew Gemini, a missing sign-in or a broken sandbox", async () => {
    const { notReady, log } = fixture([
      tooClose(100),
      '{"type":"not_ready","reason":"login_unavailable"}',
      '{"type":"not_ready","reason":"sandbox_unavailable"}',
    ]);
    expect(await notReady(recipe("gemini"), 900, starting)).toMatch(
      /Gemini's sign-in ends too soon/,
    );
    expect(await notReady(recipe("codex"), 900, starting)).toMatch(/Codex is not signed in/);
    expect(await notReady(recipe("claude"), 900)).toMatch(/sandbox cannot start/);
    expect(log).toHaveLength(3);
  });

  it.each([
    ["no service", new Error("secret")],
    ["an answer with more in it", '{"type":"ready","token":"secret"}'],
    ["an unknown reason", '{"type":"not_ready","reason":"<b>secret</b>"}'],
    ["a failed check", '{"type":"failed"}'],
    ["no JSON", ""],
  ])("fails closed on %s, without repeating it", async (_, answer) => {
    const { notReady } = fixture([answer, READY]);
    expect(await notReady(recipe("claude"), 900, starting)).toMatch(/service does not answer/);
    // The next check is not held up by it.
    expect(await notReady(recipe("claude"), 900, starting)).toBeNull();
  });

  it("renews once when several runs of a tool ask together, and lets another tool pass", async () => {
    let renewed = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const run = vi.fn(async () => {
      await gate;
      renewed = true;
      return "OK";
    });
    const notReady = createReadiness({
      providers: new Map(),
      documents: { run },
      launcher: { launch: vi.fn() },
      agentctl: async ([, tool]) => (tool === "gemini" || renewed ? READY : tooClose(60)),
    });
    const claude = [1, 2].map(() => notReady(recipe("claude"), 900, starting));
    expect(await notReady(recipe("gemini"), 900, starting)).toBeNull();
    release();
    expect(await Promise.all(claude)).toEqual([null, null]);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
