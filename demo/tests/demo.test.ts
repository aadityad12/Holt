/**
 * The demo as `pnpm demo` starts it, with a stand-in web app: it starts in a fresh folder
 * and removes it, refuses requests that do not come from its own address, and makes no
 * connection that leaves the machine.
 */
import {
  issueResponseSchema,
  pullDetailResponseSchema,
  pullReviewResponseSchema,
} from "@holt/shared";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startDemo, type RunningDemo } from "../src/demo.js";

/** Every address a TCP or Unix socket was opened to while the demo ran. */
const connects: string[] = [];
const connect = Socket.prototype.connect;
let demo: RunningDemo;
let cookie: string;
let webDir: string;

function fakeWebDist(): string {
  const dist = mkdtempSync(join(tmpdir(), "holt-demo-web-"));
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>Holt</title>\n");
  return dist;
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** A raw request, so Host and Origin are exactly what the test says. */
function send(
  path: string,
  headers: Record<string, string>,
  method = "GET",
  body?: string,
): Promise<Answer> {
  const { port } = new URL(demo.origin);
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }),
      );
    });
    req.on("error", reject);
    req.end(body);
  });
}

beforeAll(async () => {
  vi.spyOn(Socket.prototype, "connect").mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    const first = args[0] as { path?: string; host?: string; port?: number } | number | string;
    connects.push(
      typeof first === "object"
        ? (first.path ?? `${first.host ?? "localhost"}:${first.port}`)
        : String(first),
    );
    return (connect as (...rest: unknown[]) => Socket).apply(this, args);
  });
  vi.stubGlobal("fetch", (url: string) => {
    connects.push(`fetch ${url}`);
    return Promise.reject(new Error("no network in this test"));
  });
  webDir = fakeWebDist();
  demo = await startDemo({ webDistDir: webDir, pace: { stepMs: 1, chunkMs: 1 } });
  const signIn = await send(new URL(demo.signInUrl).pathname, { host: new URL(demo.origin).host });
  cookie = String(signIn.headers["set-cookie"]).split(";")[0]!;
});

afterAll(async () => {
  await demo?.close();
  rmSync(webDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const own = () => ({ host: new URL(demo.origin).host, cookie });

describe("the demo", () => {
  it("starts in a fresh folder of its own, with nothing from a real install", () => {
    expect(demo.dir.startsWith(join(tmpdir(), "holt-demo-"))).toBe(true);
    const config = demo.server.db.prepare("PRAGMA database_list").all() as { file: string }[];
    expect(config[0]!.file.startsWith(demo.dir)).toBe(true);
  });

  it("listens on 127.0.0.1 only", () => {
    expect(demo.listener.server.address()).toMatchObject({ address: "127.0.0.1" });
  });

  it("serves its made-up data to the browser it signed in", async () => {
    const sessions = await send("/api/sessions", own());
    expect(sessions.status).toBe(200);
    const titles = (
      JSON.parse(sessions.body) as { sessions: { title: string | null }[] }
    ).sessions.map((session) => session.title);
    expect(titles).toContain("Keep hot tiles in the cache");
    for (const path of [
      "/api/scout",
      "/api/applier",
      "/api/inbox",
      "/api/usage",
      "/api/arena/matches",
      "/api/history",
    ]) {
      expect((await send(path, own())).status, path).toBe(200);
    }
  });

  it("shows the descriptions, reviewers, checks and issue from the seed, entirely offline", async () => {
    const issue = issueResponseSchema.parse(
      JSON.parse((await send("/api/scout/issues/otterpoint/tidecal/84", own())).body),
    );
    expect(issue.labels[0]).toEqual({ name: "bug", color: "d73a4a" });
    expect(issue.assignees[0]?.login).toBe("robinvale-dev");
    expect(issue.messages[1]).toMatchObject({
      role: "member",
      reactions: [{ kind: "heart", count: 2 }],
    });
    for (const [path, turn, state] of [
      ["lumenfield/tilecraft/401", "you", "changes"],
      ["otterpoint/tidecal/82", "maintainer", "waiting"],
      ["saltmarsh-dev/ferry/131", "you", "approved"],
      ["lumenfield/tilecraft/377", null, "approved"],
    ]) {
      const detail = pullDetailResponseSchema.parse(
        JSON.parse((await send(`/api/scout/pulls/${path}`, own())).body),
      );
      const about = detail.about!;
      expect(detail.pull.turn).toBe(turn);
      expect(about.head).toMatch(/^robinvale-dev:fix\//);
      expect(about.description.avatar).toBe(issue.assignees[0]!.avatar);
      expect(about.reviewers[0]?.state).toBe(state);
      expect(about.labels.length).toBeGreaterThan(0);
      expect(about.checks.length).toBeGreaterThanOrEqual(5);
      expect(about.checks.length).toBeLessThanOrEqual(12);
      expect(about.checks[0]?.state).toBe(path === "saltmarsh-dev/ferry/131" ? "failed" : "passed");
      expect(about.changed_files).toBe(detail.files!.length);
      for (const pattern of [/- \[x\]/, /```\w+/, /<details>/, /@\w+/, /#\d+/]) {
        expect(about.description.body).toMatch(pattern);
      }
    }
    const avatar = await send(`/api/scout/avatars/${issue.assignees[0]!.avatar}`, own());
    expect(avatar.headers["content-type"]).toBe("image/png");
    expect(avatar.body).toContain("IHDR");
    const other = await send(`/api/scout/avatars/${issue.messages[0]!.avatar}`, own());
    expect(other.body).not.toBe(avatar.body);
    const image = await send(
      "/api/scout/images?url=https%3A%2F%2Fcamo.githubusercontent.com%2Fimage",
      own(),
    );
    expect(image.status).toBe(404);
  });

  it("has a pull request nobody follows, to review in a chat of its own", async () => {
    const number = "lumenfield/tilecraft/415";
    const json = async (path: string) => JSON.parse((await send(path, own())).body) as unknown;
    expect(await json(`/api/scout/issues/${number}`)).toMatchObject({ is_pull: true });
    expect(await json(`/api/scout/pulls/${number}`)).toMatchObject({ followed: false, chat: null });
    const review = pullReviewResponseSchema.parse(await json(`/api/scout/pulls/${number}/review`));
    expect(review.message).toMatch(/^Review the pull request lumenfield\/tilecraft#415\./);
    expect(review.material).toContain("store.read(key).pipe(response)");
  });

  it("refuses a Host that is not its own address", async () => {
    const { port } = new URL(demo.origin);
    for (const host of [
      `localhost:${port}`,
      `holt-demo.invalid`,
      `127.0.0.1:${Number(port) + 1}`,
    ]) {
      const answer = await send("/api/status", { ...own(), host });
      expect(answer.status, host).toBe(403);
    }
    expect((await send(new URL(demo.signInUrl).pathname, { host: "localhost" })).status).toBe(403);
  });

  it("opens no link of a job posting", async () => {
    const answer = await send(
      "/api/applier/links",
      { ...own(), origin: demo.origin, "content-type": "application/json" },
      "POST",
      JSON.stringify({ link: "https://jobs.example/9", date: "2026-12-24" }),
    );
    expect(answer.status).toBe(201);
    expect(JSON.parse(answer.body)).toMatchObject({
      problem: "unreachable",
      application: { needs_posting: true },
    });
  });

  it("refuses a request that changes something from another origin", async () => {
    const body = JSON.stringify({ text: "from another page" });
    const headers = { ...own(), "content-type": "application/json" };
    expect(
      (await send("/api/inbox", { ...headers, origin: "http://evil.example" }, "POST", body))
        .status,
    ).toBe(403);
    expect((await send("/api/inbox", headers, "POST", body)).status).toBe(403);
    // Its own origin, as a browser on the printed address sends it, gets through.
    expect(
      (await send("/api/inbox", { ...headers, origin: demo.origin }, "POST", body)).status,
    ).toBe(201);
  });

  it("refuses a WebSocket from another origin or Host", async () => {
    const id = (
      demo.server.db
        .prepare("SELECT id FROM agent_sessions WHERE status = 'running' LIMIT 1")
        .get() as { id: string }
    ).id;
    const open = (headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const socket = new WebSocket(`${demo.origin.replace("http", "ws")}/ws/chat/${id}`, {
          headers,
        });
        socket.on("open", () => {
          socket.close();
          resolve(101);
        });
        socket.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        socket.on("error", () => resolve(0));
      });
    expect(await open({ cookie, origin: "http://evil.example" })).toBe(403);
    expect(await open({ cookie, origin: demo.origin, host: "localhost" })).toBe(403);
    expect(await open({ cookie, origin: demo.origin })).toBe(101);
  });

  it("does not take a forwarded peer address from the caller", async () => {
    const answer = await send("/api/status", { ...own(), "x-forwarded-for": "100.64.0.2" });
    expect(answer.status).toBe(200);
    const peers = demo.server.db.prepare("SELECT DISTINCT peer FROM audit").all() as {
      peer: string;
    }[];
    expect(peers.map((row) => row.peer)).not.toContain("100.64.0.2");
  });

  it("says that nothing was sent when Publish runs", async () => {
    const id = (
      demo.server.db
        .prepare("SELECT id FROM agent_sessions WHERE key = ?")
        .get("otterpoint/tidecal#84") as { id: string }
    ).id;
    const preview = JSON.parse((await send(`/api/publish/preview?session=${id}`, own())).body) as {
      head: string;
      title: string;
      body: string;
      ready: boolean;
    };
    expect(preview.ready).toBe(true);
    const answer = await send(
      "/api/publish",
      { ...own(), origin: demo.origin, "content-type": "application/json" },
      "POST",
      JSON.stringify({
        session_id: id,
        head: preview.head,
        title: preview.title,
        body: preview.body,
      }),
    );
    expect(answer.status).toBe(502);
    expect(answer.body).toContain("Demo: nothing was sent");
  });

  it("shows a command a chat left running and lets Stop end it without signalling anything", async () => {
    const id = (
      demo.server.db
        .prepare("SELECT id FROM agent_sessions WHERE title = ?")
        .get("Rebuild the regional tile pyramid") as { id: string }
    ).id;
    const before = JSON.parse((await send(`/api/sessions/${id}`, own())).body) as {
      session: {
        work?: {
          id: string;
          command: string;
          checked: boolean;
          progress: { done: number; total: number } | null;
        }[];
      };
    };
    expect(before.session.work).toHaveLength(1);
    const [work] = before.session.work!;
    expect(work).toMatchObject({
      command: "node ./scripts/build-tiles.mjs --max-zoom 14",
      checked: true,
      progress: { done: 182, total: 289 },
    });
    const stopped = await send(
      `/api/sessions/${id}/work/${work!.id}/stop`,
      { ...own(), origin: demo.origin, "content-type": "application/json" },
      "POST",
      "{}",
    );
    expect(stopped.status).toBe(200);
    const after = JSON.parse(stopped.body) as { session: { work?: unknown[] } };
    expect(after.session.work ?? []).toEqual([]);
  });

  it("opens no connection that leaves the machine", () => {
    const outside = connects.filter(
      (target) => !target.startsWith("/") && !/^(127\.0\.0\.1|localhost|::1):/.test(target),
    );
    expect(outside).toEqual([]);
  });

  it("removes its folder when it stops", async () => {
    const dir = demo.dir;
    await demo.close();
    expect(existsSync(dir)).toBe(false);
  });
});
