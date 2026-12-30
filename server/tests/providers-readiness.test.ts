/**
 * Whether a provider is ready: the cache and the shared probe, what an expired
 * sign-in does, that `unknown` never stops a chat, and the two routes.
 */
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
import { openDatabase, type Db } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import {
  createProviderProbe,
  PROBE_CACHE_MS,
  ProviderReadinessService,
  type VerifyRunner,
} from "../src/providers/readiness.js";
import { registerProviderRoutes } from "../src/providers/routes.js";
import { loadProviders } from "../src/sessions/providers.js";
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
  return { readiness, models, probe, answers, clock, statusOf };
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

  it("runs the handshake check only for a CLI that says it is ready", async () => {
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
