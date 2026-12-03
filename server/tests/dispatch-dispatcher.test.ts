import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditEntry, AuditFn } from "../src/audit.js";
import { Secret, type FetchLike } from "../src/credentials.js";
import { openDatabase, type Db } from "../src/db.js";
import { ActionDispatcher, sendDispatch } from "../src/dispatch/dispatcher.js";
import { PendingStore } from "../src/dispatch/pending.js";
import type { ActInputs } from "../src/dispatch/validate.js";
import { migrate } from "../src/migrate.js";
import { setExactSecrets } from "../src/redact.js";
import { makeTempDir } from "./helpers.js";

const INPUTS: ActInputs = {
  key: "o/r#7",
  action: "later",
  title: "",
  body_b64: "",
  dry_run: "false",
};
const accepted: FetchLike = async () => new Response(null, { status: 204 });

const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setExactSecrets([]);
});

function send(overrides: Partial<Parameters<typeof sendDispatch>[1]> = {}) {
  return sendDispatch(INPUTS, {
    dataRepo: "owner/data",
    credential: new Secret("unit-dispatch-value"),
    ...overrides,
  });
}

describe("sendDispatch", () => {
  it("uses fetch and api.github.com unless told otherwise", async () => {
    const fetchSpy = vi.fn(accepted);
    vi.stubGlobal("fetch", fetchSpy);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    expect(await send()).toEqual({ ok: true });
    expect(fetchSpy.mock.calls[0]![0]).toBe(
      "https://api.github.com/repos/owner/data/actions/workflows/act.yml/dispatches",
    );
    expect(timeout).toHaveBeenCalledWith(15_000);
  });

  it("takes another API base and time limit", async () => {
    const fetchFn = vi.fn(accepted);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await send({ fetchFn, githubApiBase: "http://127.0.0.1:1", timeoutMs: 7 });
    expect(fetchFn.mock.calls[0]![0]).toMatch(/^http:\/\/127\.0\.0\.1:1\/repos\/owner\/data\//);
    expect(timeout).toHaveBeenCalledWith(7);
  });

  it.each([200, 201, 401, 404, 422, 499])("treats %i as a refusal", async (status) => {
    expect(await send({ fetchFn: async () => new Response("upstream words", { status }) })).toEqual(
      {
        ok: false,
        kind: "refused",
        status,
        error: `GitHub refused the request (${status})`,
      },
    );
  });

  it.each([500, 502, 503, 504])("cannot tell whether %i started the workflow", async (status) => {
    expect(await send({ fetchFn: async () => new Response("upstream words", { status }) })).toEqual(
      { ok: false, kind: "uncertain", status, error: `GitHub refused the request (${status})` },
    );
  });

  it("discards the answer unread, also when discarding it fails", async () => {
    const cancel = vi.fn(async () => {
      throw new Error("stream broke");
    });
    const result = await send({
      fetchFn: async () => ({ status: 204, body: { cancel } }) as unknown as Response,
    });
    expect(result).toEqual({ ok: true });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    [new Error("connect refused"), "could not reach GitHub: connect refused"],
    ["a string thrown", "could not reach GitHub: a string thrown"],
    [Object.assign(new Error("x"), { name: "TimeoutError" }), "GitHub did not answer in time"],
  ])("never rejects: %s", async (thrown, error) => {
    expect(
      await send({
        fetchFn: async () => {
          throw thrown;
        },
      }),
    ).toEqual({ ok: false, kind: "uncertain", error });
  });

  it("redacts before it cuts a long error", async () => {
    const credential = new Secret("unit-dispatch-value");
    const result = await send({
      credential,
      fetchFn: async () => {
        throw new Error(`${"x".repeat(260)}unit-dispatch-value${"y".repeat(500)}`);
      },
    });
    expect(result.ok).toBe(false);
    const { error } = result as { error: string };
    expect(error).toHaveLength(300);
    expect(error).not.toContain("unit-d");
  });
});

function setup(
  overrides: Partial<ConstructorParameters<typeof ActionDispatcher>[0]> = {},
  auditOk: (entry: AuditEntry) => boolean = () => true,
) {
  const db = openDatabase(makeTempDir());
  migrate(db);
  dbs.push(db);
  const store = new PendingStore(db);
  const entries: AuditEntry[] = [];
  const audit: AuditFn = (entry) => {
    if (!auditOk(entry)) return { ok: false };
    entries.push(entry);
    return { ok: true, id: entries.length };
  };
  const fetchFn = vi.fn(accepted);
  const dispatcher = new ActionDispatcher({
    store,
    audit,
    allowed: new Set(["later"]),
    dataRepo: "owner/data",
    credential: new Secret("unit-dispatch-value"),
    fetchFn,
    ...overrides,
  });
  return { dispatcher, store, entries, fetchFn };
}

const REQUEST = { key: "o/r#7", action: "later" };

describe("ActionDispatcher", () => {
  it("works with no peer, logger or follow-up", async () => {
    const s = setup();
    expect(await s.dispatcher.dispatchAction(REQUEST, { actor: "owner" })).toMatchObject({
      ok: true,
      status: 200,
      inputs: INPUTS,
      pending: { status: "dispatched" },
    });
    expect(s.entries.map((entry) => entry.action)).toEqual([
      "action.dispatch_start",
      "action.dispatch",
    ]);
    expect(s.entries[0]).not.toHaveProperty("peer");
    s.fetchFn.mockImplementation(async () => new Response(null, { status: 422 }));
    expect(
      await s.dispatcher.dispatchAction({ ...REQUEST, key: "o/r#8" }, { actor: "owner" }),
    ).toMatchObject({ ok: false, status: 502 });
  });

  it("calls the follow-up and the logger when it has them", async () => {
    const onDispatched = vi.fn();
    const logger = { warn: vi.fn() };
    const s = setup({ onDispatched, logger });
    await s.dispatcher.dispatchAction(REQUEST, { actor: "owner", peer: "100.64.0.2" });
    expect(onDispatched).toHaveBeenCalledOnce();
    expect(s.entries[0]).toMatchObject({ peer: "100.64.0.2" });
    s.fetchFn.mockImplementation(async () => new Response(null, { status: 422 }));
    await s.dispatcher.dispatchAction({ ...REQUEST, key: "o/r#8" }, { actor: "owner" });
    expect(logger.warn).toHaveBeenCalledWith(
      { reason: "GitHub refused the request (422)" },
      "dispatch failed",
    );
    expect(onDispatched).toHaveBeenCalledOnce();
    expect(s.store.list()[0]).toMatchObject({ key: "o/r#8", status: "failed" });
  });

  it("keeps an unconfirmed dispatch unfinished and follows it", async () => {
    const onDispatched = vi.fn();
    const s = setup({ onDispatched });
    s.fetchFn.mockImplementation(async () => {
      throw new Error("socket hang up");
    });
    expect(await s.dispatcher.dispatchAction(REQUEST, { actor: "owner" })).toEqual({
      ok: false,
      status: 502,
      error: "GitHub did not confirm the request; check GitHub",
      // The action that stays says how the request ends.
      pendingId: 1,
    });
    expect(onDispatched).toHaveBeenCalledOnce();
    expect(s.store.list()).toMatchObject([{ id: 1, status: "dispatched", finished_at: null }]);
    expect(s.entries.at(-1)).toMatchObject({
      action: "action.dispatch",
      result: "error",
      detail: { pending_id: 1, reason: "could not reach GitHub: socket hang up" },
    });
    // With no follow-up to call, it is kept all the same.
    const quiet = setup({
      fetchFn: async () => {
        throw new Error("socket hang up");
      },
    });
    expect(await quiet.dispatcher.dispatchAction(REQUEST, { actor: "owner" })).toMatchObject({
      status: 502,
    });
    expect(quiet.store.list()).toMatchObject([{ status: "dispatched" }]);
  });

  it.each([true, false])("holds the item for one action at a time (dry first: %s)", async (dry) => {
    const s = setup();
    const first = { actor: "admin:me", dryRun: dry };
    expect(await s.dispatcher.dispatchAction(REQUEST, first)).toMatchObject({ ok: true });
    for (const dryRun of [true, false]) {
      expect(await s.dispatcher.dispatchAction(REQUEST, { actor: "owner", dryRun })).toEqual({
        ok: false,
        status: 409,
        error: "an action is already running for this item",
      });
    }
    expect(s.fetchFn).toHaveBeenCalledOnce();
  });

  it("follows a dry run unlisted", async () => {
    const onDispatched = vi.fn();
    const s = setup({ onDispatched });
    const outcome = await s.dispatcher.dispatchAction(REQUEST, {
      actor: "admin:me",
      dryRun: true,
      auditDetail: { sudo_user: "me" },
    });
    expect(outcome).toEqual({
      ok: true,
      status: 200,
      inputs: { ...INPUTS, dry_run: "true" },
      pending: undefined,
    });
    expect(onDispatched).toHaveBeenCalledOnce();
    expect(s.store.list()).toEqual([]);
    expect(s.store.unfinished().map((row) => row.dry_run)).toEqual([1]);
    expect(s.entries.at(-1)!.detail).toMatchObject({
      dry_run: true,
      sudo_user: "me",
      pending_id: 1,
    });

    s.fetchFn.mockImplementation(async () => new Response(null, { status: 422 }));
    expect(
      await s.dispatcher.dispatchAction(
        { ...REQUEST, key: "o/r#8" },
        { actor: "admin:me", dryRun: true },
      ),
    ).toMatchObject({ ok: false, status: 502 });
    expect(s.store.list()).toEqual([]);
    expect(s.store.unfinished()).toHaveLength(1);
  });

  it("sends no dry run either without its audit row", async () => {
    const s = setup({}, (entry) => entry.action !== "action.dispatch_start");
    expect(
      await s.dispatcher.dispatchAction(REQUEST, { actor: "owner", dryRun: true }),
    ).toMatchObject({ ok: false, status: 503 });
    expect(s.fetchFn).not.toHaveBeenCalled();
  });

  it("still answers when the row after the call cannot be written", async () => {
    const s = setup({}, (entry) => entry.action !== "action.dispatch");
    expect(await s.dispatcher.dispatchAction(REQUEST, { actor: "owner" })).toMatchObject({
      ok: true,
    });
  });

  it("does not hide an error of the database", async () => {
    const s = setup();
    vi.spyOn(s.store, "insert").mockImplementation(() => {
      throw new Error("disk gone");
    });
    await expect(s.dispatcher.dispatchAction(REQUEST, { actor: "owner" })).rejects.toThrow(
      "disk gone",
    );
    expect(s.fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    ["a loaded credential", "owner-segment-value-7741"],
    ["a GitHub token", `ghp_${"a".repeat(30)}`],
    ["a fine-grained token", `github_pat_${"b".repeat(30)}`],
    ["an ntfy token", `tk_${"c".repeat(30)}`],
  ])("refuses a key holding %s before storing or sending it", async (_label, secret) => {
    new Secret("owner-segment-value-7741");
    const s = setup();
    expect(
      await s.dispatcher.dispatchAction(
        { key: `${secret}/repo#1`, action: "later" },
        { actor: "owner" },
      ),
    ).toEqual({ ok: false, status: 400, error: "bad key" });
    expect(s.fetchFn).not.toHaveBeenCalled();
    expect(s.store.unfinished()).toEqual([]);
    expect(s.entries).toMatchObject([{ result: "refused", target: "[redacted]/repo#1" }]);
    expect(JSON.stringify(s.entries)).not.toContain(secret);
  });

  it("records a request refused before it was read", () => {
    const s = setup();
    expect(s.dispatcher.refuse(413, "request too large", { actor: "owner" })).toEqual({
      ok: false,
      status: 413,
      error: "request too large",
    });
    expect(s.entries).toMatchObject([{ action: "action.dispatch", result: "refused", target: "" }]);
  });

  it("runs onPendingCreated inside the pre-send transaction", async () => {
    const s = setup();
    const seen: number[] = [];
    s.fetchFn.mockImplementation(async () => {
      // By the time GitHub is called, the hook has already committed.
      expect(seen).toHaveLength(1);
      return new Response(null, { status: 204 });
    });
    const out = await s.dispatcher.dispatchAction(REQUEST, {
      actor: "owner",
      onPendingCreated: (id) => {
        seen.push(id);
      },
    });
    expect(out).toMatchObject({ ok: true });
    expect(seen).toEqual([out.ok ? out.pending?.id : -1]);
  });
});
