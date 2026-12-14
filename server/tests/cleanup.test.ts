import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { openWorkReason } from "../src/sessions/cleanup.js";
import { KEY, withSessions, type SessionSetup } from "./session-helpers.js";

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
      openWorkReason("c/d#1", "c/d", "fix/1", "paired", [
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
      expect(s.rows("cleanup.forced")).toHaveLength(0);

      s.runner.commands.length = 0;
      s.clones.runner.commands.length = 0;
      const response = await s.cleanup(session.id, { force: true, confirmKey: KEY });
      expect(response.statusCode).toBe(200);
      expect(s.rows("cleanup.forced")).toHaveLength(1);
      expect(s.runner.commands.map((argv) => argv[0])).toEqual([
        "stop",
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
