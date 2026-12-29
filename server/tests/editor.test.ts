/** The owner's editor: what agentctl is asked, what is hidden, and who may ask. */
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setExactSecrets } from "../src/redact.js";
import { registerSessionApi, type SessionServices } from "../src/sessions/routes.js";
import { createFileEditor, type FileEditor, type RunAgentctl } from "../src/workspaces/editor.js";

vi.mock("../src/auth/rules.js", async (load) => ({
  ...(await load<typeof import("../src/auth/rules.js")>()),
  sessionOf: (request: { headers: Record<string, unknown> }) =>
    request.headers["x-test-stranger"] === undefined ? { device_label: "laptop" } : undefined,
}));

const id = "holt-01234567";
const dir = "/srv/agent/oss-contrib/copy-01234567";
const V1 = "a".repeat(64);
const V2 = "b".repeat(64);
const ORIGIN = "https://holt.example";

afterEach(() => setExactSecrets([]));

/** agentctl, answering these in turn. */
const answering = (...answers: object[]) => {
  const run = vi.fn<RunAgentctl>();
  for (const answer of answers) run.mockResolvedValueOnce(JSON.stringify(answer));
  return run;
};

describe("the file editor", () => {
  it("saves over the version it was made from, with the text on standard input", async () => {
    const run = answering(
      { state: "ok", version: V1, text: "one\n" },
      { state: "saved", version: V2 },
    );
    await expect(createFileEditor(run).save(dir, "src/é.ts", V1, "é\n")).resolves.toEqual({
      state: "saved",
      version: V2,
    });
    expect(run).toHaveBeenLastCalledWith(
      ["file-write", dir, "src/é.ts", V1, "3"],
      Buffer.from("é\n"),
    );
  });

  it("does not write over a newer version", async () => {
    const run = answering({ state: "ok", version: V2, text: "two\n" });
    await expect(createFileEditor(run).save(dir, "a", V1, "x")).resolves.toEqual({
      state: "conflict",
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("hides secrets, and never saves a file in which one is hidden", async () => {
    setExactSecrets(["a locally loaded credential"]);
    const found = { state: "ok", version: V1, text: "key = a locally loaded credential\n" };
    const read = await createFileEditor(answering(found)).read(dir, "a");
    expect(read).toMatchObject({ state: "ok", text: "key = [redacted]\n" });
    expect(read.state === "ok" && read.read_only).toContain("secret");
    const run = answering(found);
    await expect(createFileEditor(run).save(dir, "a", V1, "key = [redacted]\n")).resolves.toEqual({
      state: "conflict",
    });
    expect(run).toHaveBeenCalledTimes(1);
    const list = answering({
      state: "ok",
      paths: ["a", "a locally loaded credential"],
      cut: false,
    });
    await expect(createFileEditor(list).list(dir)).resolves.toMatchObject({ paths: ["a"] });
  });

  it("refuses a relative folder and an answer it does not know", async () => {
    await expect(createFileEditor(answering()).list("x")).rejects.toThrow("bad directory");
    await expect(createFileEditor(answering({ state: "odd" })).list(dir)).rejects.toThrow();
  });
});

describe("the editor's routes", () => {
  const setup = async () => {
    const app = Fastify({ logger: false });
    const editor = {
      list: vi
        .fn<FileEditor["list"]>()
        .mockResolvedValue({ state: "ok", paths: ["a"], cut: false }),
      read: vi.fn<FileEditor["read"]>().mockResolvedValue({ state: "missing" }),
      save: vi.fn<FileEditor["save"]>().mockResolvedValue({ state: "conflict" }),
    };
    const folder = vi.fn<(id: string) => unknown>();
    folder.mockReturnValue({ dir, repo: "example/project" });
    const ownerEdits = vi.fn(async (_id: string, edit: () => Promise<unknown>) => edit());
    registerSessionApi(app, {
      manager: { get: vi.fn() } as unknown as SessionServices["manager"],
      cleanup: { run: vi.fn(), refuseRequest: vi.fn() },
      history: { list: vi.fn(), transcript: vi.fn() },
      files: { folder, editor, ownerEdits } as unknown as NonNullable<SessionServices["files"]>,
      publicOrigin: ORIGIN,
      isAgentRequest: (request) => request.headers["x-test-socket"] === "agent",
    });
    await app.ready();
    return { app, editor, folder, ownerEdits };
  };
  const body = { path: "src/a.ts", version: V1, text: "x" };
  const file = `/sessions/${id}/file`;

  it("refuses the agent, a foreign page, a browser that is not signed in, and odd paths", async () => {
    const { app, editor } = await setup();
    const put = (payload: object, headers: object = { origin: ORIGIN }) =>
      app.inject({ method: "PUT", url: file, payload, headers: headers as Record<string, string> });
    for (const headers of [{ "x-test-socket": "agent" }, { origin: "https://evil.example" }]) {
      expect((await put(body, headers)).statusCode).toBe(403);
      expect((await app.inject({ url: `${file}?path=a`, headers })).statusCode).toBe(403);
      expect((await app.inject({ url: `${file}s`, headers })).statusCode).toBe(403);
    }
    for (const path of ["../a", "/etc/passwd", ".git/config", "a/.GIT/b", "a//b", "a\nb", ""]) {
      expect((await put({ ...body, path })).statusCode, path).toBe(400);
      const url = `${file}?path=${encodeURIComponent(path)}`;
      expect((await app.inject({ url })).statusCode, path).toBe(400);
    }
    expect((await put({ ...body, version: "main" })).statusCode).toBe(400);
    expect((await put(body, { origin: ORIGIN, "x-test-stranger": "1" })).statusCode).toBe(403);
    expect(editor.save).not.toHaveBeenCalled();
    await app.close();
  });

  it("works in the session's recorded clone only, and saves as the owner", async () => {
    const { app, editor, folder, ownerEdits } = await setup();
    expect((await app.inject({ url: `${file}s` })).json()).toEqual({
      state: "ok",
      paths: ["a"],
      cut: false,
    });
    expect((await app.inject({ url: `${file}?path=a` })).json()).toEqual({ state: "missing" });
    const saved = await app.inject({
      method: "PUT",
      url: file,
      payload: body,
      headers: { origin: ORIGIN },
    });
    expect(saved.json()).toEqual({ state: "conflict" });
    expect(editor.save).toHaveBeenCalledWith(dir, "src/a.ts", V1, "x");
    expect(ownerEdits).toHaveBeenCalledWith(id, expect.any(Function));
    editor.list.mockResolvedValueOnce({ state: "clone_missing" });
    expect((await app.inject({ url: `${file}s` })).statusCode).toBe(404);
    editor.list.mockRejectedValueOnce(new Error("/private/path"));
    const failed = await app.inject({ url: `${file}s` });
    expect(failed.statusCode).toBe(502);
    expect(failed.body).not.toContain("private");
    folder.mockReturnValue({ dir, repo: "project-1", plain: true });
    expect((await app.inject({ url: `${file}s` })).statusCode).toBe(404);
    await app.close();
  });
});
