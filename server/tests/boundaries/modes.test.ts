/**
 * Boundary: a project's mode limits what an agent session may do
 * (docs/threat-model.md §2 and §4, "Run a command in an own project" and the
 * rows the mode narrows). The mode comes from the scout's `briefing.json`.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { OWN_CHANGED_BANNER, resolveProjectMode, type SessionMode } from "@holt/shared";
import { describe, expect, it } from "vitest";
import {
  buildArgv,
  deniedFlags,
  loadProviders,
  modeProblem,
} from "../../src/sessions/providers.js";
import { KEY, SLUG, withSessions, type SessionSetup } from "../session-helpers.js";
import { BOUNDARY_PROVIDERS, PROVIDER } from "./providers.js";

const providers = { providers: BOUNDARY_PROVIDERS };

const ACCEPTED: readonly [written: unknown, mode: SessionMode][] = [
  [undefined, "draft"],
  ["draft", "draft"],
  ["pair", "pair"],
  ["guide", "pair"],
  ["own", "own"],
];
const UNKNOWN: readonly unknown[] = ["", "Draft", "PAIR", "owner", "solo", 1, true, {}, ["pair"]];

const start = (s: SessionSetup, provider = PROVIDER) => s.post({ key: KEY, provider });

async function started(s: SessionSetup, mode: unknown): Promise<string> {
  s.addItem(KEY, mode === undefined ? {} : { mode });
  const response = await start(s);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ session: { id: string } }>().session.id;
}

describe("the mode matrix", () => {
  it("resolves every mode the scout may write, and refuses anything else", () => {
    for (const [written, mode] of [...ACCEPTED, [null, "draft"] as const]) {
      expect(resolveProjectMode(written), String(written)).toEqual({ ok: true, mode });
    }
    for (const written of UNKNOWN) {
      expect(resolveProjectMode(written).ok, JSON.stringify(written)).toBe(false);
    }
  });

  it.each(ACCEPTED)("starts a project marked %s as %s", async (written, mode) => {
    await withSessions(async (s) => {
      await started(s, written);
      const [row] = s.sessionRows();
      expect(row).toMatchObject({ mode });
      // Only a draft runs with nobody watching.
      expect(s.runner.starts).toHaveLength(mode === "draft" ? 1 : 0);
      if (mode !== "draft") {
        expect(row).toMatchObject({ status: "pending_attach" });
      }
    }, providers);
  });

  it.each(UNKNOWN.map((value) => [JSON.stringify(value), value]))(
    "starts nothing for a mode written as %s",
    async (_name, written) => {
      await withSessions(async (s) => {
        s.addItem(KEY, {}, { summary: "s", mode: written });
        const response = await start(s);
        expect(response.statusCode).toBeGreaterThanOrEqual(400);
        expect(response.statusCode).toBeLessThan(500);
        expect(s.sessionRows()).toEqual([]);
        expect(s.runner.starts).toEqual([]);
        expect(s.clones.runner.clone).not.toHaveBeenCalled();
      }, providers);
    },
  );

  it("refuses with 409 when the scout data and the briefing disagree", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { briefing: { mode: "draft" } }, { summary: "s", mode: "own" });
      const response = await start(s);
      expect(response.statusCode).toBe(409);
      expect(s.sessionRows()).toEqual([]);
      expect(s.runner.starts).toEqual([]);
    }, providers);
  });

  it.each([
    ["draft", true],
    ["pair", false],
    ["own", false],
  ] as const)("exports the draft of a %s project: %s", async (mode, exported) => {
    await withSessions(async (s) => {
      await started(s, mode);
      const folder = join(s.briefingsDir, SLUG);
      expect(existsSync(join(folder, "briefing.json"))).toBe(true);
      for (const file of ["draft.patch", "pr.json", "followups/2026-12-14/change.patch"]) {
        expect(existsSync(join(folder, file)), file).toBe(exported);
      }
      for (const file of ["state.json", "notes.txt", "../state.json"]) {
        expect(existsSync(join(folder, file)), file).toBe(false);
      }
    }, providers);
  });
});

describe("who must be watching", () => {
  it.each(["pair", "own"])("ends a %s session nobody attaches to, unstarted", async (mode) => {
    await withSessions(async (s) => {
      const id = await started(s, mode);
      s.h.advance(59_000);
      await s.manager.tick();
      expect(s.manager.get(id)?.status).toBe("pending_attach");
      s.h.advance(1000);
      await s.manager.tick();
      expect(s.manager.get(id)).toMatchObject({ status: "ended", end_reason: "attach_timeout" });
      expect(s.runner.starts).toEqual([]);
    }, providers);
  });

  it.each(["pair", "own"])(
    "runs a %s session once watched and stops it after 30 unwatched minutes",
    async (mode) => {
      await withSessions(async (s) => {
        const id = await started(s, mode);
        await s.manager.attachViewer(id, "phone");
        expect(s.runner.starts).toHaveLength(1);
        await s.manager.attachViewer(id, "laptop");
        expect(s.manager.get(id)).toMatchObject({ viewers: 2, unattended_since: null });

        s.manager.detachViewer(id, "phone");
        expect(s.manager.get(id)).toMatchObject({ viewers: 1, unattended_since: null });
        s.manager.detachViewer(id, "laptop");
        expect(s.manager.get(id)?.unattended_since).not.toBeNull();

        // Coming back in time cancels the stop.
        s.h.advance(29 * 60_000);
        await s.manager.tick();
        await s.manager.attachViewer(id, "phone");
        s.h.advance(60 * 60_000);
        await s.manager.tick();
        expect(s.manager.get(id)).toMatchObject({ status: "running", unattended_since: null });

        s.manager.detachViewer(id, "phone");
        s.h.advance(30 * 60_000);
        await s.manager.tick();
        expect(s.manager.get(id)).toMatchObject({ status: "ended", end_reason: "unattended" });
        expect(s.runner.commands).toContainEqual(["stop", id]);
      }, providers);
    },
  );

  it("lets a draft session run alone", async () => {
    await withSessions(async (s) => {
      const id = await started(s, "draft");
      await s.manager.attachViewer(id, "phone");
      s.manager.detachViewer(id, "phone");
      s.h.advance(24 * 3600_000);
      await s.manager.tick();
      expect(s.manager.get(id)).toMatchObject({ status: "running", unattended_since: null });
    }, providers);
  });
});

/** Every way of turning permission prompts off that Holt refuses. */
const DENIED: readonly (readonly string[])[] = [
  ["--dangerously-skip-permissions"],
  ["--allow-dangerously-skip-permissions"],
  ["--dangerously-bypass-approvals-and-sandbox"],
  ["--yolo"],
  ["--full-auto"],
  ["--settings", "x.json"],
  ["--settings={}"],
  ["--profile", "p"],
  ["--allowedTools", "Bash"],
  ["--allowed-tools=Bash"],
  ["-p"],
  ["--print"],
  ["-xp"],
  ["--permission-mode", "bypassPermissions"],
  ["--permission-mode=bypassPermissions"],
  ["--permission-mode", "acceptEdits"],
  ["--permission-mode=auto"],
  ["--permission-mode", "dontAsk"],
  ["-a", "never"],
  ["--ask-for-approval=never"],
  ["-s", "danger-full-access"],
  ["--sandbox=danger-full-access"],
  ["-c", "approval_policy=never"],
  ["--config=sandbox_mode=danger-full-access"],
  ["-capproval_policy=never"],
  ["exec"],
  ["e"],
];

describe("provider arguments", () => {
  it.each(DENIED.map((args) => [args.join(" "), args]))("denies %s", async (_name, args) => {
    expect(deniedFlags(["agent-cli", ...args])).not.toEqual([]);
    const provider = loadProviders({
      p: {
        argv: ["agent-cli", ...args],
        prompt: "",
        supports_read_only: true,
        read_only_args: [],
      },
    }).get("p")!;
    for (const mode of ["pair", "own"] as const) {
      expect(modeProblem(provider, mode), mode).toBeDefined();
      expect(() => buildArgv(provider, mode, KEY), mode).toThrow(/denied flag/);
    }
  });

  it("allows arguments that leave the prompts on", () => {
    expect(
      deniedFlags(["agent-cli", "--permission-mode", "plan", "-s", "read-only", "--read-only"]),
    ).toEqual([]);
  });

  it.each([
    ["unprompted", "pair"],
    ["unprompted", "own"],
    ["looseown", "own"],
    ["wrapped", "pair"],
    ["wrapped", "own"],
    ["writer", "own"],
  ])("starts no %s provider on a %s project", async (provider, mode) => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode });
      const response = await start(s, provider);
      expect(response.statusCode).toBe(400);
      expect(s.sessionRows()).toEqual([]);
      expect(s.runner.starts).toEqual([]);
    }, providers);
  });
});

describe("the own project change detector", () => {
  async function ownSession(s: SessionSetup, mode = "own"): Promise<string> {
    const id = await started(s, mode);
    await s.manager.attachViewer(id, "phone");
    return id;
  }

  const check = async (s: SessionSetup) => {
    s.h.advance(300_000);
    await s.manager.tick();
  };

  const CHANGES: readonly [string, Record<string, unknown>][] = [
    ["a dirty tree", { dirty: true }],
    ["another branch", { branch: "topic" }],
    ["an unpushed branch", { unpushed_branches: ["main"] }],
    ["another commit", { head: "b".repeat(40) }],
    ["a moved branch", { branch_heads: { main: "b".repeat(40) } }],
    ["another edit", { porcelain_sha256: "1".repeat(64) }],
  ];

  it.each(CHANGES)("flags %s", async (_name, change) => {
    await withSessions(async (s) => {
      const id = await ownSession(s);
      await check(s);
      expect(s.manager.get(id)).toMatchObject({ own_changed: false, own_banner: null });
      Object.assign(s.clones.state.status, change);
      await check(s);
      expect(s.manager.get(id)).toMatchObject({
        own_changed: true,
        own_banner: OWN_CHANGED_BANNER,
      });
      expect(s.rows("session.own_changed")).toHaveLength(1);
    }, providers);
  });

  it("checks once more when the agent exits, and keeps the flag", async () => {
    await withSessions(async (s) => {
      const id = await ownSession(s);
      s.clones.state.status.dirty = true;
      s.runner.exit(id, 0);
      await s.manager.tick();
      expect(s.manager.get(id)).toMatchObject({ status: "exited", own_changed: true });
    }, providers);
  });

  it("does not flag a pair project", async () => {
    await withSessions(async (s) => {
      const id = await ownSession(s, "pair");
      Object.assign(s.clones.state.status, { dirty: true, head: "b".repeat(40) });
      await check(s);
      expect(s.manager.get(id)).toMatchObject({ own_changed: false, own_banner: null });
      expect(s.rows("session.own_changed")).toEqual([]);
    }, providers);
  });
});
