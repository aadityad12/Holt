/**
 * Whether a provider is ready: the cache and the shared probe, what an expired
 * sign-in does, that `unknown` never stops a chat, and the two routes.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  providerCheckResultSchema,
  providersStatusResponseSchema,
  type ProviderKind,
  type ProviderReadinessState,
} from "@holt/shared";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditEntry } from "../src/audit.js";
import { ChatModelRegistry } from "../src/chat/models.js";
import { createChatLauncher } from "../src/chat/process.js";
import { openDatabase, type Db } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import {
  createProviderProbe,
  PROBE_CACHE_MS,
  ProviderReadinessService,
  type VerifyRunner,
} from "../src/providers/readiness.js";
import { registerProviderRoutes } from "../src/providers/routes.js";
import { createProviderVerifier } from "../src/providers/verify.js";
import { loadProviders } from "../src/sessions/providers.js";
import { CHAT_SCRATCH_ROOT } from "../src/workspaces/agentctl.js";
import { FakeChatLauncher } from "./chat-helpers.js";
import { makeTempDir } from "./helpers.js";

const provider = (...argv: string[]) => ({
  argv,
  prompt: "",
  supports_read_only: true,
  read_only_args: [],
});

const PROVIDERS = {
  claude: provider("claude"),
  codex: provider("/opt/holt/agent-cli/bin/codex"),
  gemini: provider("agy"),
  custom: provider("/srv/tools/claude"),
  shell: provider("vim"),
};

const databases: Db[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function setup(
  states: Partial<Record<ProviderKind, ProviderReadinessState>> = {},
  verifyRunner?: VerifyRunner,
) {
  const db = openDatabase(makeTempDir());
  migrate(db);
  databases.push(db);
  const providers = loadProviders(PROVIDERS);
  const models = new ChatModelRegistry(db, providers);
  const clock = { now: Date.parse("2030-01-01T00:00:00Z") };
  const answers: Record<ProviderKind, ProviderReadinessState> = {
    claude: "ready",
    codex: "ready",
    gemini: "ready",
    ...states,
  };
  const probe = vi.fn(async (kind: ProviderKind) => answers[kind]);
  const readiness = new ProviderReadinessService({
    providers,
    models,
    probe,
    now: () => clock.now,
    ...(verifyRunner === undefined ? {} : { verifyRunner }),
  });
  const statusOf = async (name: string) => {
    const found = (await readiness.list()).find((status) => status.provider === name);
    if (found === undefined) throw new Error(`no status of ${name}`);
    return found;
  };
  return { readiness, models, providers, db, probe, answers, clock, statusOf };
}

describe("ProviderReadinessService", () => {
  it("lists the chat providers, and probes only the box's own programs", async () => {
    const { readiness, probe } = setup({ codex: "signed_out", gemini: "not_installed" });
    const list = await readiness.list();
    expect(providersStatusResponseSchema.parse({ providers: list }).providers).toEqual(list);
    expect(list.map((status) => [status.provider, status.state])).toEqual([
      ["claude", "ready"],
      ["codex", "signed_out"],
      ["gemini", "not_installed"],
      ["custom", "unknown"],
    ]);
    expect(probe.mock.calls.map(([kind]) => kind).sort()).toEqual(["claude", "codex", "gemini"]);
    expect(list[0]).not.toHaveProperty("detail");
    expect(list[0]).not.toHaveProperty("sign_in_command");
    expect(list[0]?.models_count).toBeGreaterThan(0);
    expect(list[1]).toMatchObject({
      kind: "codex",
      label: "Codex",
      detail: "Not signed in. Run on the host: sudo -u agent -i, then codex login --device-auth",
      sign_in_command: "codex login --device-auth",
      checked_at: "2030-01-01T00:00:00.000Z",
    });
    expect(list[2]?.detail).toBe("Gemini CLI (agy) is not installed on this host.");
    expect(list[2]).not.toHaveProperty("sign_in_command");
  });

  it("uses an answer for 60 seconds, and asks again on refresh", async () => {
    const { readiness, probe, answers, clock, statusOf } = setup();
    await readiness.list();
    answers.claude = "signed_out";
    clock.now += PROBE_CACHE_MS - 1;
    expect((await statusOf("claude")).state).toBe("ready");
    expect(probe).toHaveBeenCalledTimes(3);
    clock.now += 1;
    expect((await statusOf("claude")).state).toBe("signed_out");
    expect(probe).toHaveBeenCalledTimes(6);
    await readiness.list({ refresh: true });
    expect(probe).toHaveBeenCalledTimes(9);
  });

  it("shares one probe between callers that come together", async () => {
    const { readiness, probe } = setup();
    let release: (state: ProviderReadinessState) => void = () => undefined;
    probe.mockImplementation((kind) =>
      kind === "claude"
        ? new Promise((resolve) => {
            release = resolve;
          })
        : Promise.resolve("ready"),
    );
    const all = Promise.all([
      readiness.list(),
      readiness.list({ refresh: true }),
      readiness.check("claude"),
    ]);
    await vi.waitFor(() => expect(probe.mock.calls.length).toBeGreaterThanOrEqual(3));
    release("ready");
    const [first, second, checked] = await all;
    expect(probe.mock.calls.filter(([kind]) => kind === "claude")).toHaveLength(1);
    expect(first[0]?.state).toBe("ready");
    expect(second[0]?.state).toBe("ready");
    expect(checked.ok).toBe(true);
  });

  it("answers unknown for a probe that throws, and asks again later", async () => {
    const { probe, clock, statusOf } = setup();
    probe.mockImplementation(() => {
      throw new Error("private words");
    });
    expect(await statusOf("claude")).toMatchObject({
      state: "unknown",
      detail: "Sign-in could not be checked.",
    });
    probe.mockImplementation(async () => "ready");
    clock.now += PROBE_CACHE_MS;
    expect((await statusOf("claude")).state).toBe("ready");
  });

  it("never blocks on unknown", async () => {
    const { readiness, models } = setup({ claude: "unknown", codex: "unknown", gemini: "unknown" });
    const availability = await readiness.availability();
    expect(availability.size).toBe(0);
    for (const name of ["claude", "codex", "gemini", "custom", "shell", "nobody"]) {
      expect(readiness.unavailableReason(name)).toBeUndefined();
    }
    expect(models.providers(undefined, availability).some((entry) => entry.unavailable)).toBe(
      false,
    );
  });

  it("says why from what it knows, and nothing once that is old", async () => {
    const { readiness, clock } = setup({ claude: "signed_out" });
    expect(readiness.unavailableReason("claude")).toBeUndefined();
    await readiness.list();
    expect(readiness.unavailableReason("claude")).toBe(
      "Not signed in. Run on the host: sudo -u agent -i, then claude auth login",
    );
    clock.now += PROBE_CACHE_MS;
    expect(readiness.unavailableReason("claude")).toBeUndefined();
  });

  it("holds an expired sign-in until a check or a turn works", async () => {
    const { readiness, clock, statusOf } = setup();
    readiness.markSignInExpired("claude");
    expect(await statusOf("claude")).toMatchObject({
      state: "sign_in_expired",
      detail: "Sign-in expired. Run on the host: sudo -u agent -i, then claude auth login",
      sign_in_command: "claude auth login",
    });
    // The CLI still says it is signed in: asking it again does not clear this.
    clock.now += PROBE_CACHE_MS;
    await readiness.list({ refresh: true });
    expect(readiness.unavailableReason("claude")).toContain("Sign-in expired");
    expect((await statusOf("codex")).state).toBe("ready");

    readiness.clearSignInExpired("claude");
    expect((await statusOf("claude")).state).toBe("ready");

    readiness.markSignInExpired("claude");
    expect(await readiness.check("claude")).toMatchObject({ ok: true, state: "ready" });
    expect(readiness.unavailableReason("claude")).toBeUndefined();
  });

  it("drops an expired sign-in once the CLI says it is signed out", async () => {
    const { readiness, answers, statusOf } = setup({ claude: "signed_out" });
    readiness.markSignInExpired("claude");
    expect((await statusOf("claude")).state).toBe("signed_out");
    answers.claude = "ready";
    await readiness.list({ refresh: true });
    expect((await statusOf("claude")).state).toBe("ready");
  });

  it("lets a provider it cannot probe be tried again after a check", async () => {
    const { readiness, probe } = setup();
    readiness.markSignInExpired("custom");
    expect(readiness.unavailableReason("custom")).toContain("Sign-in expired");
    expect(await readiness.check("custom")).toMatchObject({ ok: false, state: "unknown" });
    expect(readiness.unavailableReason("custom")).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it("skips the handshake when the probe already ruled out the CLI", async () => {
    const verify = vi.fn<VerifyRunner>(async () => ({
      ok: true,
      state: "ready",
      detail: "",
      modelsCount: 4,
    }));
    const { readiness, answers, clock } = setup({ codex: "signed_out" }, verify);
    verify.mockImplementationOnce(async () => {
      clock.now += 250;
      return { ok: true, state: "ready", detail: "", modelsCount: 4 };
    });
    expect(await readiness.check("claude")).toEqual({
      provider: "claude",
      ok: true,
      state: "ready",
      detail: "Claude is signed in and ready.",
      duration_ms: 250,
      models_count: 4,
    });
    expect(await readiness.check("codex")).toMatchObject({ ok: false, state: "signed_out" });
    expect(verify).toHaveBeenCalledTimes(1);

    const token = `ghp_${"a1B2".repeat(9)}`;
    verify.mockResolvedValueOnce({
      ok: false,
      state: "sign_in_expired",
      detail: `The sign-in was refused (${token}).`,
    });
    const refused = await readiness.check("claude");
    expect(refused).toMatchObject({ ok: false, state: "sign_in_expired" });
    expect(refused.detail).not.toContain(token);
    expect(readiness.unavailableReason("claude")).toContain("Sign-in expired");

    verify.mockResolvedValueOnce({ ok: false, state: "ready", detail: "No answer." });
    expect(await readiness.check("claude")).toMatchObject({ ok: false, state: "unknown" });

    verify.mockRejectedValueOnce(new Error(token));
    const failed = await readiness.check("claude");
    expect(failed).toMatchObject({
      ok: false,
      state: "unknown",
      detail: "The check of Claude did not finish.",
    });

    answers.claude = "not_installed";
    expect(await readiness.check("claude")).toMatchObject({ ok: false, state: "not_installed" });
    expect(verify).toHaveBeenCalledTimes(4);
  });

  it("runs one handshake for checks of a provider that come together", async () => {
    let finish: () => void = () => undefined;
    const verify = vi.fn<VerifyRunner>(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true, state: "ready", detail: "", modelsCount: 2 });
        }),
    );
    const { readiness } = setup({}, verify);
    const checks = [1, 2, 3, 4].map(() => readiness.check("claude"));
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
    // Also one that comes when the handshake already runs, but not one of another provider.
    checks.push(readiness.check("claude"));
    verify.mockResolvedValueOnce({ ok: false, state: "signed_out", detail: "No." });
    expect((await readiness.check("codex")).state).toBe("signed_out");
    expect(verify.mock.calls).toEqual([["claude"], ["codex"]]);
    finish();
    for (const result of await Promise.all(checks)) {
      expect(result).toMatchObject({ provider: "claude", ok: true, models_count: 2 });
    }

    // A failure is shared too, and the next check starts again.
    verify.mockRejectedValueOnce(new Error("private words"));
    const failed = await Promise.all([readiness.check("claude"), readiness.check("claude")]);
    expect(failed.map((result) => result.state)).toEqual(["unknown", "unknown"]);
    expect(verify).toHaveBeenCalledTimes(3);
    verify.mockResolvedValueOnce({ ok: true, state: "ready", detail: "" });
    expect((await readiness.check("claude")).ok).toBe(true);
    expect(verify).toHaveBeenCalledTimes(4);
  });

  it("keeps a handshake result for this provider only and clears an expired sign-in on success", async () => {
    const verify = vi.fn<VerifyRunner>(async () => ({ ok: true, state: "ready", detail: "" }));
    const { readiness, statusOf, clock } = setup({ claude: "unknown" }, verify);
    readiness.markSignInExpired("claude");
    expect((await readiness.check("claude")).state).toBe("ready");
    expect((await statusOf("claude")).state).toBe("ready");
    for (const state of ["signed_out", "unsupported_account"] as const) {
      verify.mockResolvedValueOnce({ ok: false, state, detail: "Cannot sign in." });
      expect((await readiness.check("custom")).state).toBe(state);
      expect((await statusOf("custom")).state).toBe(state);
      expect(readiness.unavailableReason("custom")).toBeDefined();
      expect((await statusOf("claude")).state).toBe("ready");
    }
    clock.now += PROBE_CACHE_MS;
    expect((await statusOf("custom")).state).toBe("unknown");
    expect((await statusOf("claude")).state).toBe("unknown");
  });
});

describe("the no-prompt provider verifier", () => {
  const secret = "private@example.com sk-test-never-reveal-this-value";

  function verifier(timeoutMs?: number) {
    const { models, providers, db } = setup();
    const launcher = new FakeChatLauncher();
    launcher.autoIdle = false;
    const logger = { warn: vi.fn() };
    const deleteScratch = vi.fn(async () => "deleted" as const);
    const verify = createProviderVerifier({
      models,
      providers,
      launcher,
      logger,
      agentctl: { deleteScratch },
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    return { verify, launcher, models, providers, db, logger, deleteScratch };
  }

  it("checks the guarded runner in a new read-only scratch folder and saves only its catalog", async () => {
    const { verify, launcher, models, providers, db, deleteScratch } = verifier();
    const checked = verify("gemini");
    const proc = launcher.last;
    expect(proc.id).toMatch(/^holt-[0-9a-f]{8}$/);
    expect(proc.dir).toBe(`${CHAT_SCRATCH_ROOT}/${proc.id}`);
    expect(proc.config).toEqual({
      provider: "gemini",
      mode: "draft",
      command: "agy",
      args: [],
      permission: "read",
      env: { HOLT_SESSION_ID: proc.id },
      verify: true,
    });
    const live = [{ id: "live", display_name: "Live", supported_efforts: ["high"] }];
    proc.say("noise");
    proc.say({ type: "models", provider: "gemini", models: live });
    proc.say({ type: "models", provider: "codex", models: [...live, ...live] });
    expect(proc.stopped).toBe(false);
    proc.say({ type: "status", state: "idle" });
    expect(await checked).toEqual({
      ok: true,
      state: "ready",
      detail: "Gemini is signed in and ready.",
      modelsCount: 1,
    });
    expect(proc.written).toEqual([]);
    expect(proc.stopped).toBe(true);
    expect(deleteScratch).toHaveBeenCalledWith(proc.id, false);
    expect(models.findModel("gemini", "live")).toEqual(live[0]);
    expect(new ChatModelRegistry(db, providers).findModel("gemini", "live")).toEqual(live[0]);
    expect(models.findModel("codex", "live")).toBeUndefined();
  });

  it.each([
    [
      "claude",
      "Claude is not signed in on this server.",
      "signed_out",
      "Claude is not signed in on this server.",
    ],
    [
      "codex",
      "Codex is signed in with something other than a ChatGPT account. Holt chats use the ChatGPT sign-in only.",
      "unsupported_account",
      "Codex requires a ChatGPT account sign-in.",
    ],
    [
      "codex",
      "Codex is signed in with an API key.",
      "unsupported_account",
      "Codex requires a ChatGPT account sign-in.",
    ],
    ["gemini", "CLI failed", "unknown", "Gemini check timed out or did not complete."],
  ])("maps %s error %s to a fixed response", async (name, message, state, detail) => {
    const { verify, launcher, logger } = verifier();
    const checked = verify(name);
    const proc = launcher.last;
    proc.stderr = secret;
    proc.say({ type: "error", message: `${message} ${secret}` });
    proc.say({ type: "status", state: "idle" });
    expect(await checked).toEqual({ ok: false, state, detail });
    expect(proc.written).toEqual([]);
    expect(proc.stopped).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("keeps no credential or email address of a catalog, in memory or in the database", async () => {
    const { verify, launcher, models, providers, db } = verifier();
    const email = "private@example.com";
    const key = "sk-test-never-reveal-this-value";
    const checked = verify("gemini");
    const model = (id: string, more: object = {}) => ({
      id,
      display_name: id,
      supported_efforts: ["high"],
      ...more,
    });
    launcher.last.say({
      type: "models",
      provider: "gemini",
      models: [
        model("live", {
          display_name: `Live (${email})`,
          description: `For ${email} with ${key}.`,
          account: email,
        }),
        model(key),
        model("resolves-to-key", { resolved_model: key }),
        model("resolves-to-email", { resolved_model: email }),
        model("plain", { resolved_model: "gemini-4-neon" }),
      ],
    });
    launcher.last.say({ type: "status", state: "idle" });
    expect(await checked).toMatchObject({ ok: true, modelsCount: 2 });
    const kept = [
      model("live", {
        display_name: "Live ([redacted])",
        description: "For [redacted] with [redacted].",
      }),
      model("plain", { resolved_model: "gemini-4-neon" }),
    ];
    const listed = (registry: ChatModelRegistry) =>
      registry.providers().find((entry) => entry.provider === "gemini")?.models;
    expect(listed(models)).toEqual(kept);
    const stored = () =>
      db
        .prepare("SELECT models_json FROM chat_provider_models WHERE provider = 'gemini'")
        .pluck()
        .get() as string;
    expect(JSON.parse(stored())).toEqual(kept);

    // A list with nothing to keep leaves the one before.
    expect(models.updateCliModels("gemini", [{ ...kept[0]!, id: key } as never])).toBe(false);
    expect(JSON.parse(stored())).toEqual(kept);

    // One that an earlier version stored as it came is cleaned when it is read.
    db.prepare("UPDATE chat_provider_models SET models_json = ?").run(
      JSON.stringify([model(key), model("old", { display_name: email })]),
    );
    expect(listed(new ChatModelRegistry(db, providers))).toEqual([
      model("old", { display_name: "[redacted]" }),
    ]);
  });

  it.each(["stop", "deleteScratch"])("answers although %s hangs", async (step) => {
    vi.useFakeTimers();
    try {
      const { verify, launcher, logger, deleteScratch } = verifier();
      const checked = verify("claude");
      let fail: (error: Error) => void = () => undefined;
      const hung = new Promise<never>((_resolve, reject) => {
        fail = reject;
      });
      const stop = vi.spyOn(launcher.last, "stop");
      if (step === "stop") stop.mockReturnValue(hung);
      else deleteScratch.mockReturnValue(hung);
      const settled = vi.fn();
      void checked.then(settled);
      launcher.last.say({ type: "status", state: "idle" });
      await vi.advanceTimersByTimeAsync(2_999);
      expect(stop).toHaveBeenCalledOnce();
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith({
        ok: true,
        state: "ready",
        detail: "Claude is signed in and ready.",
      });
      // A failure after the answer is handled, and its text is not logged.
      fail(new Error(secret));
      await vi.advanceTimersByTimeAsync(0);
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("private");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["exit", "hang", "rejection", "throw"])(
    "stops safely on %s without disclosing diagnostics",
    async (failure) => {
      const { verify, launcher, logger } = verifier(10);
      if (failure === "throw")
        vi.spyOn(launcher, "launch").mockImplementation(() => {
          throw new Error(secret);
        });
      if (failure === "rejection") launcher.failStart = secret;
      const checked = verify("claude");
      if (failure === "exit") {
        launcher.last.stderr = secret;
        launcher.last.exit(1);
      }
      expect(await checked).toEqual({
        ok: false,
        state: "unknown",
        detail: "Claude check timed out or did not complete.",
      });
      if (failure !== "throw") {
        expect(launcher.last.stopped).toBe(true);
        expect(launcher.last.written).toEqual([]);
      }
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  it.each(["none", "claude.ai"])(
    "waits for the real runner's Claude account response (%s)",
    async (tokenSource) => {
      const { db } = setup();
      const cwd = makeTempDir();
      const command = join(cwd, "claude");
      writeFileSync(
        command,
        `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const msg = JSON.parse(line);
  if (msg.type !== "control_request") process.exit(1);
  const response = { account: { tokenSource: ${JSON.stringify(tokenSource)} }, models: [{ value: "live" }] };
  console.log(JSON.stringify({ type: "control_response", response: { request_id: msg.request_id, subtype: "success", response } }));
});
`,
        { mode: 0o755 },
      );
      const providers = loadProviders({ claude: provider(command) });
      const models = new ChatModelRegistry(db, providers);
      const runner = fileURLToPath(new URL("../../agent-runner/runner.mjs", import.meta.url));
      const launcher = createChatLauncher({
        spawn: (_file, args) =>
          spawn(process.execPath, [runner], {
            cwd,
            env: {
              PATH: process.env.PATH,
              HOME: cwd,
              HOLT_SESSION_ID: args.at(-2),
              HOLT_GENERAL_CHAT: "1",
            },
          }),
      });
      const verify = createProviderVerifier({
        models,
        providers,
        launcher,
        logger: { warn: vi.fn() },
      });
      const checked = await verify("claude");
      if (tokenSource === "none") {
        expect(checked).toMatchObject({ ok: false, state: "signed_out" });
        expect(models.findModel("claude", "live")).toBeUndefined();
      } else {
        expect(checked).toMatchObject({ ok: true, state: "ready", modelsCount: 1 });
        expect(models.findModel("claude", "live")).toBeDefined();
      }
    },
  );
});

describe("the default probe", () => {
  it("runs agentctl as agent with the kind alone", async () => {
    const exec = vi.fn(async () => ({ stdout: '{"ok":true,"state":"signed_out"}\n' }));
    await expect(createProviderProbe(exec)("gemini")).resolves.toBe("signed_out");
    expect(exec).toHaveBeenCalledWith(
      "/usr/bin/sudo",
      ["-n", "-u", "agent", "/usr/local/libexec/holt/agentctl", "provider-status", "gemini"],
      { timeout: 20_000, maxBuffer: 1024, env: { PATH: "/usr/bin:/bin" } },
    );
  });

  it("answers unknown for a failure or an answer it does not know", async () => {
    for (const stdout of [
      "",
      "null",
      "ready",
      '{"state":"ready"}',
      '{"ok":true,"state":"sign_in_expired"}',
      '{"ok":true,"state":"secret@example.com"}',
    ]) {
      await expect(createProviderProbe(async () => ({ stdout }))("claude")).resolves.toBe(
        "unknown",
      );
    }
    // An agentctl or a broker from before this command fails.
    const old = createProviderProbe(async () => {
      throw new Error("agentctl: unknown subcommand");
    });
    await expect(old("claude")).resolves.toBe("unknown");
  });
});

describe("ChatModelRegistry.providers()", () => {
  it("says why a provider is unavailable, a problem of the mode first", () => {
    const { models } = setup();
    const availability = new Map([
      ["claude", "Not signed in."],
      ["codex", "Not signed in."],
    ]);
    const reasons = (mode?: "own") =>
      Object.fromEntries(
        models.providers(mode, availability).map((entry) => [entry.provider, entry.unavailable]),
      );
    expect(reasons()).toEqual({
      claude: "Not signed in.",
      codex: "Not signed in.",
      gemini: undefined,
      custom: undefined,
    });
    expect(reasons("own").claude).toBe("Not signed in.");
    expect(reasons("own").codex).toContain("Codex is not available in own mode");
    expect(models.providers().some((entry) => entry.unavailable !== undefined)).toBe(false);
  });
});

describe("the provider routes", () => {
  async function app(
    states: Partial<Record<ProviderKind, ProviderReadinessState>> = {},
    agent = false,
  ) {
    const context = setup(states);
    const audit: AuditEntry[] = [];
    const server = Fastify({ logger: false });
    await server.register(
      async (api) => {
        registerProviderRoutes(api, {
          readiness: context.readiness,
          audit: (entry) => {
            audit.push(entry);
            return { ok: true, id: audit.length };
          },
          publicOrigin: "https://holt.example.ts.net",
          isAgentRequest: () => agent,
        });
      },
      { prefix: "/api" },
    );
    return { ...context, server, audit };
  }

  it("lists the providers without being stored, and refreshes on ?refresh=1", async () => {
    const { server, probe } = await app({ codex: "signed_out" });
    const response = await server.inject({ method: "GET", url: "/api/providers" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(providersStatusResponseSchema.parse(response.json()).providers).toHaveLength(4);
    await server.inject({ method: "GET", url: "/api/providers" });
    expect(probe).toHaveBeenCalledTimes(3);
    await server.inject({ method: "GET", url: "/api/providers?refresh=1" });
    expect(probe).toHaveBeenCalledTimes(6);
  });

  it("checks one provider and records the state only", async () => {
    const { server, audit } = await app({ codex: "signed_out" });
    const response = await server.inject({ method: "POST", url: "/api/providers/codex/check" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(providerCheckResultSchema.parse(response.json())).toMatchObject({
      provider: "codex",
      ok: false,
      state: "signed_out",
    });
    expect(audit).toEqual([
      {
        actor: "owner:unknown",
        peer: "",
        action: "provider.check",
        target: "provider:codex",
        result: "ok",
        detail: { state: "signed_out", ok: false },
      },
    ]);
  });

  it("answers 404 for a name that is no chat provider", async () => {
    const { server, audit, probe } = await app();
    for (const name of ["nobody", "shell", "%3B%20rm%20-rf%20%2F"]) {
      const response = await server.inject({
        method: "POST",
        url: `/api/providers/${name}/check`,
      });
      expect(response.statusCode).toBe(404);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toEqual({ error: "no such provider" });
    }
    expect(audit).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("refuses the agent socket and a foreign origin", async () => {
    const agent = await app({}, true);
    const owner = await app();
    for (const [method, url] of [
      ["GET", "/api/providers"],
      ["POST", "/api/providers/claude/check"],
    ] as const) {
      expect((await agent.server.inject({ method, url })).statusCode).toBe(403);
      const headers = { origin: "https://elsewhere.example" };
      expect((await owner.server.inject({ method, url, headers })).statusCode).toBe(403);
    }
    expect(agent.probe).not.toHaveBeenCalled();
    expect(owner.probe).not.toHaveBeenCalled();
  });
});
