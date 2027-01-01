import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { openWorkReason } from "../src/sessions/cleanup.js";
import { ORIGIN } from "./dispatch-helpers.js";
import { KEY, SLUG, withSessions, type SessionSetup } from "./session-helpers.js";

const OWNER = { actor: "owner:phone" };

function id8(id: string): string {
  return id.slice("holt-".length);
}

function forbid(commands: readonly (readonly string[])[]): void {
  for (const argv of commands) {
    const line = argv.join(" ");
    expect(line).not.toMatch(/\bgit\s+push\b/);
    expect(line).not.toMatch(/\bgit\s+branch\s+-D\b/);
    expect(line).not.toMatch(/\bgit\s+clean\b/);
    expect(line).not.toMatch(/\brm\s+-r\b/);
  }
}

async function stopped(s: SessionSetup, status = "merged"): Promise<{ id: string; dir: string }> {
  s.addItem(KEY, { status });
  const session = await s.startSession();
  const stoppedSession = await s.manager.stop(session.id, OWNER);
  if (!stoppedSession.ok) {
    throw new Error(stoppedSession.error);
  }
  const dir = s.sessionRows().find((row) => row["id"] === session.id)?.["dir"];
  if (typeof dir !== "string") {
    throw new Error("missing clone dir");
  }
  s.runner.commands.length = 0;
  s.clones.runner.commands.length = 0;
  return { id: session.id, dir };
}

function plant(s: SessionSetup, sessionId: string, text: string): void {
  writeFileSync(join(s.runner.transcriptDir, `${id8(sessionId)}.raw`), text, { mode: 0o600 });
}

describe("POST /api/sessions/:id/cleanup", () => {
  it("does not match an open branch from another repository", () => {
    expect(
      openWorkReason("c/d#1", "c/d", ["fix/1"], "ready", [
        { repo: "a/b", number: 1, status: "OPEN", branch: "fix/1" },
      ]),
    ).toBeUndefined();
  });
  it("rejects a concurrent cleanup", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      const results = await Promise.all([s.cleanup(id), s.cleanup(id)]);
      expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    });
  });
  it("records allowed owner annotations and refuses malformed or unconfigured inputs", async () => {
    await withSessions(
      async (s) => {
        const { id } = await stopped(s);
        expect((await s.get(`/api/sessions/${id}`)).json()).toMatchObject({
          evaluation_task_kinds: ["qa"],
        });
        for (const body of [
          { tests_result: "green" },
          { task_kind: "test" },
          { task_kind: ["sk", "example"].join("-") },
        ]) {
          expect((await s.cleanup(id, body)).statusCode).toBe(400);
        }
        expect((await s.cleanup(id, { tests_result: "not_run", task_kind: "qa" })).statusCode).toBe(
          200,
        );
        expect(
          s.h.db
            .prepare("SELECT tests_result, task_kind FROM session_history WHERE session_id = ?")
            .get(id),
        ).toEqual({ tests_result: "not_run", task_kind: "qa" });
      },
      { taskKinds: ["qa"] },
    );
  });

  it("refuses a running session", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { status: "merged" });
      const session = await s.startSession();
      const response = await s.cleanup(session.id);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "the session is still running; stop it first or choose Stop and clean up",
      });
      expect(s.rows("cleanup.refused")).toHaveLength(1);
      expect(s.rows("cleanup.done")).toHaveLength(0);
    });
  });

  it("refuses a dirty tree and names the file", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.clones.state.status = {
        ...s.clones.state.status,
        dirty: true,
        dirty_paths: ["notes.txt"],
      };
      const response = await s.cleanup(id);
      expect(response.statusCode).toBe(409);
      expect(String((response.json() as { error: string }).error)).toContain("notes.txt");
      expect(s.rows("cleanup.done")).toHaveLength(0);
    });
  });

  it("refuses an unpushed branch", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.clones.state.status = { ...s.clones.state.status, unpushed_branches: ["fix/1"] };
      const response = await s.cleanup(id);
      expect(response.statusCode).toBe(409);
      expect(String((response.json() as { error: string }).error)).toContain("fix/1");
      expect(String((response.json() as { error: string }).error)).toContain("unpushed");
    });
  });

  it("refuses an open pull request from the synced data", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.pullRequests.push({ repo: "o/r", number: 7, status: "open", branch: "fix/1" });
      const response = await s.cleanup(id);
      expect(response.statusCode).toBe(409);
      expect(String((response.json() as { error: string }).error)).toContain("open pull request");
    });
  });

  it("refuses a suggestion that is still submitting", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s, "submitting");
      const response = await s.cleanup(id);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "the suggestion is still submitting" });
    });
  });

  it("refuses a pending action for the key", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      expect(s.h.store.insert(KEY, "later")).toBeDefined();
      const response = await s.cleanup(id);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "a GitHub action for this item is still pending",
      });
    });
  });

  it("archives a clean merged session and never deletes the clone", async () => {
    await withSessions(async (s) => {
      const { id, dir } = await stopped(s);
      const secret = ["ghp", "_", "a".repeat(8)].join("");
      plant(s, id, `export GITHUB_TOKEN=${secret}\n<script>alert(1)</script>\n`);
      const response = await s.cleanup(id);
      expect(response.statusCode).toBe(200);
      const commands = [
        ...s.clones.runner.commands.filter((argv) => argv[0] === "workspace-status"),
        ...s.runner.commands,
        ...s.clones.runner.commands.filter((argv) => argv[0] === "switch-default"),
      ];
      expect(commands).toEqual([
        ["workspace-status", "o/r"],
        ["stop", id],
        ["export-transcript", id8(id)],
        ["delete-transcript", id8(id)],
        ["switch-default", dir],
      ]);
      forbid([...s.clones.runner.commands, ...s.runner.commands]);
      expect(s.rows("cleanup.done")).toHaveLength(1);
      expect(s.rows("cleanup.forced")).toHaveLength(0);
      const files = readdirSync(s.runner.transcriptDir);
      expect(files).not.toContain(`${id8(id)}.raw`);
      const year = readdirSync(s.archiveDir);
      const archived = join(s.archiveDir, year[0]!, `${id8(id)}.log.gz`);
      expect(statSync(archived).mode & 0o777).toBe(0o600);
      const text = gunzipSync(readFileSync(archived)).toString("utf8");
      expect(text).not.toContain(secret);
      expect(text).toContain("GITHUB_TOKEN=[redacted]");
      expect(text).toContain("<script>alert(1)</script>");
    });
  });

  it("force requires the exact key, then writes cleanup.forced and leaves a dirty tree", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { status: "merged" });
      const session = await s.startSession();
      s.clones.state.status = {
        ...s.clones.state.status,
        dirty: true,
        dirty_paths: ["notes.txt"],
      };
      plant(s, session.id, "hello\n");
      const wrong = await s.cleanup(session.id, { force: true, confirmKey: "other/repo#1" });
      expect(wrong.statusCode).toBe(400);
      expect(String((wrong.json() as { error: string }).error)).toContain("exact key");
      expect(detailOf(s, "cleanup.refused")).toMatchObject({ status: 400, forced: true });
      expect(s.rows("cleanup.forced")).toHaveLength(0);

      s.runner.commands.length = 0;
      s.clones.runner.commands.length = 0;
      const response = await s.cleanup(session.id, { force: true, confirmKey: KEY });
      expect(response.statusCode).toBe(200);
      expect(s.rows("cleanup.forced")).toHaveLength(1);
      expect(s.runner.commands.map((argv) => argv[0])).toEqual([
        "stop",
        "export-transcript",
        "delete-transcript",
      ]);
      expect(s.clones.runner.commands.map((argv) => argv[0])).toEqual(["workspace-status"]);
      forbid([...s.runner.commands, ...s.clones.runner.commands]);
      expect(readdirSync(s.runner.transcriptDir)).not.toContain(`${id8(session.id)}.raw`);
      const year = readdirSync(s.archiveDir);
      const archived = join(s.archiveDir, year[0]!, `${id8(session.id)}.log.gz`);
      expect(statSync(archived).mode & 0o777).toBe(0o600);
    });
  });
});

const TOGETHER = { force: true, confirmKey: KEY };

function archiveText(s: SessionSetup, id: string): string {
  const year = readdirSync(s.archiveDir)[0]!;
  return gunzipSync(readFileSync(join(s.archiveDir, year, `${id8(id)}.log.gz`))).toString("utf8");
}

function archives(s: SessionSetup): string[] {
  return readdirSync(s.archiveDir).flatMap((year) => readdirSync(join(s.archiveDir, year)));
}

function errorOf(response: { json: () => unknown }): string {
  return (response.json() as { error: string }).error;
}

function noteOf(response: { json: () => unknown }): string {
  return (response.json() as { history: { outcome_note: string } }).history.outcome_note;
}

function detailOf(s: SessionSetup, action: string): Record<string, unknown> {
  const rows = s.rows(action);
  expect(rows).toHaveLength(1);
  return JSON.parse(rows[0]!.detail) as Record<string, unknown>;
}

/** The actions sent to `act.yml`. */
function dispatched(s: SessionSetup): string[] {
  return s.h.github.mock.calls.map((call) => String(call[1]?.body));
}

function exported(s: SessionSetup, slug = SLUG): boolean {
  return existsSync(join(s.briefingsDir, slug));
}

describe("clean up: detached HEAD", () => {
  it.each([
    [true, "clone has a detached HEAD with commits not on a remote"],
    [false, "clone is on a detached HEAD"],
  ])("refuses a detached HEAD (unpushed: %s)", async (unpushed, reason) => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.clones.state.status = {
        ...s.clones.state.status,
        branch: null,
        detached_unpushed: unpushed,
      };
      const response = await s.cleanup(id);
      expect(response.statusCode).toBe(409);
      expect(errorOf(response)).toBe(reason);
      expect(s.clones.runner.switchDefault).not.toHaveBeenCalled();
    });
  });

  it("does not switch a detached HEAD even when forced", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.clones.state.status = { ...s.clones.state.status, branch: null };
      const response = await s.cleanup(id, TOGETHER);
      expect(response.statusCode).toBe(200);
      expect(s.clones.runner.switchDefault).not.toHaveBeenCalled();
      expect(noteOf(response)).toContain("detached HEAD");
    });
  });
});

describe("clean up: another active session", () => {
  it("refuses, and a forced one leaves the clone, briefing and pairing alone", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.addItem(KEY, { status: "claimed", pairing: true });
      const other = await s.startSession();
      s.runner.commands.length = 0;

      const refused = await s.cleanup(id);
      expect(refused.statusCode).toBe(409);
      expect(errorOf(refused)).toBe("another session in this folder or for this item is active");
      expect(s.runner.commands).toEqual([]);

      const forced = await s.cleanup(id, TOGETHER);
      expect(forced.statusCode).toBe(200);
      expect(s.clones.runner.switchDefault).not.toHaveBeenCalled();
      expect(dispatched(s)).toEqual([]);
      expect(exported(s)).toBe(true);
      expect(noteOf(forced)).toContain("another session is active");
      expect(s.runner.commands.every((argv) => !argv.includes(other.id))).toBe(true);
      expect(s.rows("cleanup.refused")).toHaveLength(1);
    });
  });

  it("counts a session of another item in the same folder", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.addItem("o/r#8");
      await s.startSession("o/r#8");
      expect((await s.cleanup(id)).statusCode).toBe(409);
      expect((await s.cleanup(id, TOGETHER)).statusCode).toBe(200);
      expect(s.clones.runner.switchDefault).not.toHaveBeenCalled();
      expect(exported(s, "o__r__8")).toBe(true);
    });
  });

  it("starts no session of the repository while it is cleaning up", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      let during: Awaited<ReturnType<typeof s.manager.start>> | undefined;
      s.clones.runner.switchDefault.mockImplementationOnce(async () => {
        during = await s.manager.start({ key: KEY, provider: "claude" }, OWNER);
      });
      expect((await s.cleanup(id)).statusCode).toBe(200);
      expect(during).toMatchObject({ ok: false, status: 409 });
      await expect(s.startSession()).resolves.toBeDefined();
    });
  });
});

describe("clean up: scout data", () => {
  it("refuses until the data has been synced, unless forced", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.scout.synced = false;
      const response = await s.cleanup(id);
      expect(response.statusCode).toBe(409);
      expect(errorOf(response)).toContain("has not been synced");
      expect((await s.cleanup(id, TOGETHER)).statusCode).toBe(200);
    });
  });

  it("refuses an item that only its in_flight row shows as submitting", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.items.delete(SLUG);
      s.scout.inFlight.set(SLUG, "submitting");
      const response = await s.cleanup(id);
      expect(errorOf(response)).toBe("the suggestion is still submitting");
    });
  });

  it.each([
    { repo: "o/r", number: 99, status: "submitted", branch: "main" },
    { repo: "O/R", number: 99, status: "open", branch: null, key: "O/R#7" },
  ])("refuses a pull request matched as %o", async (pr) => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.pullRequests.push(pr);
      expect((await s.cleanup(id)).statusCode).toBe(409);
    });
  });

  it("matches the branch recorded for the session as well as the current one", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.h.db
        .prepare("UPDATE agent_sessions SET initial_workspace_status = ? WHERE id = ?")
        .run(JSON.stringify({ branch: "fix/old" }), id);
      s.pullRequests.push({ repo: "o/r", number: 99, status: "open", branch: "fix/old" });
      const response = await s.cleanup(id);
      expect(errorOf(response)).toContain("fix/old");
    });
  });
});

describe("clean up: unpair", () => {
  it("keeps a paired chat intact until a retry confirms attachment deletion", async () => {
    const revoke = vi.fn(async () => undefined);
    await withSessions(
      async (s) => {
        const { id } = await stopped(s);
        const copy = "copy-0a1b2c3d";
        s.clones.copies.set(copy, "o/r");
        s.h.db
          .prepare("UPDATE agent_sessions SET kind = 'chat', dir = ? WHERE id = ?")
          .run(`/srv/agent/oss-contrib/${copy}`, id);
        s.items.set(SLUG, { key: KEY, slug: SLUG, status: "claimed", pairing: true });
        const file = `${id}/notes.txt`;
        s.clones.runner.attachments.set(file, Buffer.from("notes"));

        // Cancel sends no follow-up request. Starting again must ask the same question.
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await s.cleanup(id);
          expect(response.statusCode).toBe(409);
          expect(errorOf(response)).toBe("confirm deletion of the attached files for this chat");
          expect(s.clones.copies.has(copy)).toBe(true);
          expect(exported(s)).toBe(true);
          expect(revoke).not.toHaveBeenCalled();
          expect(dispatched(s)).toEqual([]);
          expect(s.clones.runner.attachments.has(file)).toBe(true);
          expect(s.rows("cleanup.done")).toHaveLength(0);
        }

        const confirmed = await s.cleanup(id, { deleteFiles: true });
        expect(confirmed.statusCode, confirmed.body).toBe(200);
        expect(s.clones.copies.has(copy)).toBe(false);
        expect(exported(s)).toBe(false);
        expect(revoke).toHaveBeenCalledExactlyOnceWith(id);
        expect(dispatched(s)).toEqual([expect.stringContaining("unpair")]);
        expect(s.clones.runner.attachments.has(file)).toBe(false);
      },
      { revokeHookToken: revoke },
    );
  });

  it("is sent for a paired item, and not again once the data shows it unpaired", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.items.set(SLUG, { key: KEY, slug: SLUG, status: "claimed", pairing: true });
      const response = await s.cleanup(id);
      expect(response.statusCode).toBe(200);
      expect(noteOf(response)).toContain("unpair dispatched");
      expect(dispatched(s)).toHaveLength(1);
      expect(dispatched(s)[0]).toContain("unpair");
      expect(dispatched(s)[0]).toContain(KEY);

      // The next sync: the scout removed the pairing, and the run has ended.
      s.h.advance(25 * 60 * 60 * 1000);
      s.addItem(KEY, { status: "claimed" });
      const next = await s.startSession();
      await s.manager.stop(next.id, OWNER);
      expect((await s.cleanup(next.id)).statusCode).toBe(200);
      expect(dispatched(s)).toHaveLength(1);
    });
  });

  it("is not sent while a pull request is open, even when forced", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.items.set(SLUG, { key: KEY, slug: SLUG, status: "claimed", pairing: true });
      s.pullRequests.push({ repo: "o/r", number: 7, status: "open", branch: null });
      expect((await s.cleanup(id, TOGETHER)).statusCode).toBe(200);
      expect(dispatched(s)).toEqual([]);
    });
  });

  it("refuses a normal clean up when it cannot be sent", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.items.set(SLUG, { key: KEY, slug: SLUG, status: "claimed", pairing: true });
      s.h.answer(async () => new Response(null, { status: 422 }));
      expect((await s.cleanup(id)).statusCode).toBe(502);
      expect(s.rows("cleanup.done")).toHaveLength(0);
    });
  });
});

describe("clean up: forced past failures", () => {
  it("records each degraded step in cleanup.forced and writes no refusal", async () => {
    await withSessions(
      async (s) => {
        const { id } = await stopped(s);
        s.items.set(SLUG, { key: KEY, slug: SLUG, status: "claimed", pairing: true });
        s.h.answer(async () => new Response(null, { status: 422 }));
        s.runner.failStop = "tmux failed";
        s.runner.exportTranscript.mockRejectedValueOnce(new Error("permission denied"));
        s.clones.runner.switchDefault.mockRejectedValueOnce(new Error("no local default branch"));
        const response = await s.cleanup(id, TOGETHER);
        expect(response.statusCode).toBe(200);
        expect(s.rows("cleanup.refused")).toHaveLength(0);
        const detail = detailOf(s, "cleanup.forced");
        expect(detail).toMatchObject({ archived: false, switched: false, unpaired: false });
        for (const part of [
          "the tmux session was not stopped",
          "transcript not archived",
          "clone not switched",
          "hook token not revoked",
          "unpair not sent",
        ]) {
          expect(noteOf(response)).toContain(part);
          expect(String(detail["warnings"])).toContain(part);
        }
        expect(s.runner.deleteTranscript).toHaveBeenCalledWith(id);
      },
      {
        revokeHookToken: async () => {
          throw new Error("no hook store");
        },
      },
    );
  });

  it("goes on when the clone cannot be checked", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      s.clones.runner.workspaceStatus.mockRejectedValue(new Error("git broke"));
      expect((await s.cleanup(id)).statusCode).toBe(502);
      const response = await s.cleanup(id, TOGETHER);
      expect(response.statusCode).toBe(200);
      expect(noteOf(response)).toContain("the clone could not be checked");
      expect(s.clones.runner.switchDefault).not.toHaveBeenCalled();
    });
  });

  it("keeps the raw file when it was read and could not be archived", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      plant(s, id, "hello\n");
      // A file where the year's folder belongs.
      writeFileSync(join(s.archiveDir, "2026"), "");
      expect((await s.cleanup(id)).statusCode).toBe(502);
      const response = await s.cleanup(id, TOGETHER);
      expect(response.statusCode).toBe(200);
      expect(noteOf(response)).toContain("raw file kept");
      expect(readdirSync(s.runner.transcriptDir)).toContain(`${id8(id)}.raw`);
    });
  });
});

describe("clean up: order and records", () => {
  it("stops a running session first when asked", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { status: "merged" });
      const session = await s.startSession();
      plant(s, session.id, "work\n");
      s.runner.commands.length = 0;
      const response = await s.cleanup(session.id, { stopFirst: true });
      expect(response.statusCode).toBe(200);
      expect(s.runner.commands.map((argv) => argv[0])).toEqual([
        "stop",
        "export-transcript",
        "delete-transcript",
      ]);
      expect(archiveText(s, session.id)).toBe("work\n");
      expect(s.rows("session.stop")).toHaveLength(1);
    });
  });

  it("leaves a dead pane alone when it refuses, and stops it when it cleans up", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { status: "merged" });
      const session = await s.startSession();
      s.runner.exit(session.id, 0);
      await s.manager.tick();
      s.runner.commands.length = 0;
      s.clones.state.status = { ...s.clones.state.status, dirty: true };
      expect((await s.cleanup(session.id)).statusCode).toBe(409);
      expect(s.runner.commands).toEqual([]);
      expect(s.runner.sessions.has(session.id)).toBe(true);
      s.clones.state.status = { ...s.clones.state.status, dirty: false };
      expect((await s.cleanup(session.id)).statusCode).toBe(200);
      expect(s.runner.sessions.has(session.id)).toBe(false);
    });
  });

  it("removes the briefing and revokes the hook token, and only once", async () => {
    const revoke = vi.fn(async () => undefined);
    await withSessions(
      async (s) => {
        const { id } = await stopped(s);
        // The session's start exported it, and stopping the session keeps it.
        expect(exported(s)).toBe(true);
        expect((await s.cleanup(id)).statusCode).toBe(200);
        expect(exported(s)).toBe(false);
        expect(revoke).toHaveBeenCalledWith(id);
        const again = await s.cleanup(id);
        expect(again.statusCode).toBe(409);
        expect(errorOf(again)).toBe("this session was cleaned up already");
        expect((await s.cleanup(id, TOGETHER)).statusCode).toBe(409);
        expect(JSON.parse(s.rows("cleanup.refused").at(-1)!.detail)).toMatchObject({
          forced: true,
        });
        expect(revoke).toHaveBeenCalledTimes(1);
      },
      { revokeHookToken: revoke },
    );
  });

  it("keeps the raw transcript when the history row cannot be written", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      plant(s, id, "keep me\n");
      s.h.db.exec(
        "CREATE TRIGGER no_history BEFORE INSERT ON session_history " +
          "BEGIN SELECT RAISE(ABORT, 'no'); END",
      );
      expect((await s.cleanup(id)).statusCode).toBe(500);
      expect(readdirSync(s.runner.transcriptDir)).toContain(`${id8(id)}.raw`);
      expect(s.runner.deleteTranscript).not.toHaveBeenCalled();
      expect(archives(s)).toEqual([]);
    });
  });

  it("is not blocked by a pending action that has timed out", async () => {
    await withSessions(async (s) => {
      const { id } = await stopped(s);
      expect(s.h.store.insert(KEY, "later")).toBeDefined();
      expect((await s.cleanup(id)).statusCode).toBe(409);
      s.h.advance(25 * 60 * 60 * 1000);
      expect((await s.cleanup(id)).statusCode).toBe(200);
    });
  });
});

describe("clean up: refused requests are audited", () => {
  const url = "/api/sessions/holt-0123abcd/cleanup";
  const json = { origin: ORIGIN, "content-type": "application/json" };
  const statuses = (s: SessionSetup): unknown[] =>
    s.rows("cleanup.refused").map((row) => (JSON.parse(row.detail) as { status: number }).status);

  it.each([
    ["no session", 401, () => ({ headers: json, payload: "{}" }), false],
    [
      "a foreign origin",
      403,
      () => ({ headers: { ...json, origin: "https://evil.example" }, payload: "{}" }),
      true,
    ],
    [
      "a body that is not JSON",
      415,
      () => ({ headers: { origin: ORIGIN, "content-type": "text/plain" }, payload: "{}" }),
      true,
    ],
    [
      "a large body",
      413,
      () => ({ headers: json, payload: JSON.stringify({ confirmKey: "x".repeat(2000) }) }),
      true,
    ],
    ["broken JSON", 400, () => ({ headers: json, payload: "{" }), true],
    [
      "a wrong length",
      400,
      () => ({ headers: { ...json, "content-length": "1" }, payload: "{}  " }),
      true,
    ],
  ])("records %s as %i", async (_name, status, request, signedIn) => {
    await withSessions(async (s) => {
      const init = { method: "POST" as const, url, ...request() };
      const response = await (signedIn ? s.h.request(init) : s.h.app.inject(init));
      expect(response.statusCode).toBe(status);
      expect(statuses(s)).toEqual([status]);
    });
  });

  it("refuses the agent socket on cleanup and records 403", async () => {
    await withSessions(
      async (s) => {
        const response = await s.h.request({
          method: "POST",
          url,
          headers: json,
          payload: "{}",
        });
        expect(response.statusCode).toBe(403);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(statuses(s)).toEqual([403]);
      },
      { isAgentRequest: () => true },
    );
  });
});

describe("GET /api/history", () => {
  async function cleaned(s: SessionSetup): Promise<number> {
    const { id } = await stopped(s);
    plant(s, id, "line one\n");
    const response = await s.cleanup(id);
    return (response.json() as { history: { id: number } }).history.id;
  }

  it("lists the rows and serves a transcript as JSON or text, never cached", async () => {
    await withSessions(async (s) => {
      const id = await cleaned(s);
      const list = await s.get("/api/history");
      expect(list.statusCode).toBe(200);
      expect(list.headers["cache-control"]).toBe("no-store");
      expect(list.json()).toMatchObject({ entries: [{ id, transcript_available: true }] });
      const json = await s.get(`/api/history/${id}/transcript`);
      expect(json.headers["cache-control"]).toBe("no-store");
      expect(json.json()).toEqual({ transcript: "line one\n" });
      const text = await s.h.request({
        url: `/api/history/${id}/transcript`,
        headers: { accept: "text/plain" },
      });
      expect(text.headers["content-type"]).toBe("text/plain; charset=utf-8");
      expect(text.headers["cache-control"]).toBe("no-store");
      expect(text.body).toBe("line one\n");
      expect((await s.get("/api/history/abc/transcript")).statusCode).toBe(400);
      expect((await s.get("/api/history/999/transcript")).statusCode).toBe(404);
    });
  });

  it("needs a session and our own origin", async () => {
    await withSessions(async (s) => {
      const id = await cleaned(s);
      for (const url of ["/api/history", `/api/history/${id}/transcript`]) {
        expect((await s.h.app.inject({ url })).statusCode).toBe(401);
        const foreign = await s.h.request({ url, headers: { origin: "https://evil.example" } });
        expect(foreign.statusCode).toBe(403);
      }
    });
  });

  it("refuses the agent socket", async () => {
    await withSessions(
      async (s) => {
        for (const url of ["/api/history", "/api/history/1/transcript"]) {
          const response = await s.get(url);
          expect(response.statusCode).toBe(403);
          expect(response.headers["cache-control"]).toBe("no-store");
        }
      },
      { isAgentRequest: () => true },
    );
  });
});
