import Fastify from "fastify";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPublishBase } from "../src/publish/briefing.js";
import { createChangesInspector } from "../src/publish/inspect.js";
import { setExactSecrets } from "../src/redact.js";
import { registerSessionApi, type SessionServices } from "../src/sessions/routes.js";
import { AGENTCTL_PATH, SUDO_PATH } from "../src/workspaces/agentctl.js";

import { makeTempDir } from "./helpers.js";

const id = "holt-01234567";
const fileId = "a".repeat(64);
const dir = "/srv/agent/oss-contrib/copy-01234567";
const url = `/sessions/${id}/changes?scope=everything`;

afterEach(() => setExactSecrets([]));

describe("changes inspection", () => {
  it("uses the draft's named base only when it is a valid branch", async () => {
    const briefing = makeTempDir();
    await expect(readPublishBase(briefing)).resolves.toBeNull();
    const pr = join(briefing, "pr.json");
    writeFileSync(pr, JSON.stringify({ base: "release/current" }));
    await expect(readPublishBase(briefing)).resolves.toBe("release/current");
    writeFileSync(pr, JSON.stringify({ base: "../../HEAD" }));
    await expect(readPublishBase(briefing)).resolves.toBeNull();
  });

  it("uses the agent bridge and redacts any known secrets without changing the file ID", async () => {
    const secret = "a locally loaded credential";
    setExactSecrets([secret]);
    const file = {
      id: fileId,
      version: "b".repeat(64),
      path: `new/${secret}`,
      old_path: `old/${secret}`,
      status: "R",
      added: 1,
      removed: 1,
      binary: false,
      link: false,
      submodule: false,
    };
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: JSON.stringify({ state: "ok", files: [file] }) })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          state: "ok",
          version: file.version,
          patch: `+${secret}\n`,
          text: secret,
        }),
      });
    const inspect = createChangesInspector(run);
    await expect(inspect(dir, "everything")).resolves.toEqual({
      state: "ok",
      files: [{ ...file, path: "new/[redacted]", old_path: "old/[redacted]" }],
    });
    await expect(inspect(dir, "uncommitted", { id: fileId, view: "whole" })).resolves.toEqual({
      state: "ok",
      version: file.version,
      patch: "+[redacted]\n",
      text: "[redacted]",
    });
    expect(run).toHaveBeenLastCalledWith(
      SUDO_PATH,
      ["-n", "-u", "agent", AGENTCTL_PATH, "changes", dir, "uncommitted", fileId, "whole"],
      expect.objectContaining({ env: { PATH: "/usr/bin:/bin" } }),
    );
    await expect(inspect("../checkout", "everything")).rejects.toThrow("bad directory");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("refuses bad replies", async () => {
    const inspect = createChangesInspector(async () => ({ stdout: '{"state":"ok","files":[{}]}' }));
    await expect(inspect(dir, "everything")).rejects.toThrow("agentctl changes failed");
  });
});

describe("session changes route", () => {
  it("handles stopped sessions and selects only their recorded folder", async () => {
    const app = Fastify({ logger: false });
    const manager = {
      get: vi.fn().mockReturnValue({ status: "ended" }),
    } as unknown as SessionServices["manager"];
    const folder = vi.fn().mockReturnValue({ dir, repo: "example/project" });
    const inspect = vi.fn().mockResolvedValue({ state: "ok", files: [] });
    const base = vi.fn().mockResolvedValue("release/current");
    registerSessionApi(app, {
      manager,
      cleanup: { run: vi.fn(), refuseRequest: vi.fn() },
      history: { list: vi.fn(), transcript: vi.fn() },
      changes: { folder, inspect, base },
      publicOrigin: "https://holt.example",
      isAgentRequest: (request) => request.headers["x-test-socket"] === "agent",
    });
    try {
      const read = (path: string, headers = {}) => app.inject({ url: path, headers });
      expect((await read(url, { "x-test-socket": "agent" })).statusCode).toBe(403);
      expect((await read(url, { origin: "https://foreign.example" })).statusCode).toBe(403);
      expect((await read(url.replace(id, "bad-id"))).statusCode).toBe(400);
      expect((await read(`${url}&file=../outside&view=whole`)).statusCode).toBe(400);
      expect((await read(`${url}&dir=/fake/path`)).statusCode).toBe(400);
      expect((await read(`${url}&scope=uncommitted`)).statusCode).toBe(400);
      expect(inspect).not.toHaveBeenCalled();

      const list = await read(url);
      expect(list.statusCode).toBe(200);
      expect(list.headers["cache-control"]).toBe("no-store");
      expect(inspect).toHaveBeenCalledWith(dir, "everything", undefined, "release/current");

      inspect.mockResolvedValueOnce({ state: "file_missing" });
      expect((await read(`${url}&file=${fileId}&view=whole`)).statusCode).toBe(404);
      expect(inspect).toHaveBeenLastCalledWith(
        dir,
        "everything",
        { id: fileId, view: "whole" },
        "release/current",
      );

      inspect.mockResolvedValueOnce({ state: "clone_missing" });
      expect((await read(url)).json()).toEqual({ error: "The clone is gone." });
      inspect.mockResolvedValueOnce({ state: "base_missing" });
      expect((await read(url)).statusCode).toBe(409);
      inspect.mockRejectedValueOnce(new Error("untrusted details"));
      expect((await read(url)).json()).toEqual({ error: "Unable to read changes from the clone." });
      folder.mockReturnValueOnce({ dir, repo: "plain", plain: true });
      expect((await read(url)).json()).toEqual({ error: "This session has no clone." });
      vi.mocked(manager.get).mockReturnValueOnce(undefined);
      expect((await read(url)).json()).toEqual({ error: "No such session." });
    } finally {
      await app.close();
    }
  });
});
