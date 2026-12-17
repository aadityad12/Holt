/**
 * Boundary: the action allowlist (docs/threat-model.md §4, "Start `act.yml`").
 * `POST /api/actions` is driven through the real app, route and dispatcher with
 * a fake GitHub. A refused request must never reach GitHub.
 *
 * The vectors are those of oss-scout's `worker/test/index.test.js`. When the
 * checkout is there, the Worker's own `parseAct` is asked about each one too,
 * so Holt and the Worker cannot come to disagree.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { ACT_CONTRACT, effectiveActions } from "../../src/dispatch/contract.js";
import { validateAction } from "../../src/dispatch/validate.js";
import { withActions, type Harness } from "../dispatch-helpers.js";
import { makeTempDir } from "../helpers.js";
import { findOssScout, OSS_SCOUT_REQUIRED, REPO_ROOT, requireOssScout } from "./oss-scout.js";

const VENDORED = join(REPO_ROOT, "server", "src", "contract", "act-dispatch.json");
const EVERY_ACTION = ACT_CONTRACT.actions;
const { limits, no_text_actions: NO_TEXT, summary_action: SUMMARY } = ACT_CONTRACT;

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** "validates the input" in the Worker's tests, in the same order. */
const WORKER_REFUSES: readonly unknown[] = [
  "not json",
  "[]",
  "null",
  { action: "submit" },
  { key: "o/r#7" },
  { key: "o/r#7", action: "merge" },
  { key: "o/r#7", action: ["submit"] },
  { key: "o/r", action: "submit" },
  { key: "o/r#x", action: "submit" },
  { key: "../../x#1", action: "submit" },
  { key: "o/r#7\nfoo", action: "submit" },
  { key: "o/r#7; rm -rf /", action: "submit" },
  { key: 7, action: "submit" },
  { key: "o/r#7", action: "submit", title: "t".repeat(257) },
  { key: "o/r#7", action: "submit", title: 5 },
  { key: "o/r#7", action: "submit", body: "b".repeat(60001) },
  // Fits the cap, but not GitHub's dispatch limit once it is base64.
  { key: "o/r#7", action: "submit", body: "b".repeat(50000) },
  { key: "o/r#7", action: "submit", body: { x: 1 } },
  { key: "o/r#7", action: "summary" },
  { key: "o/r#7", action: "summary", body: 5 },
  { key: "o/r#7", action: "summary", body: "line one\nline two" },
  { key: "o/r#7", action: "summary", body: "line one\r\nline two" },
  { key: "o/r#7", action: "summary", body: "s".repeat(201) },
  { key: "o/r", action: "feature" },
  { key: "o/r#x", action: "pair" },
  { key: "o/r#7", action: "Prepare" },
];

/** Refused by Holt as well: cases the Worker's list does not spell out. */
const ALSO_REFUSED: readonly unknown[] = [
  "",
  "true",
  '"o/r#7"',
  { key: "o/r#7", action: "" },
  { key: "o/r#7", action: null },
  { key: "../r#1", action: "later" },
  { key: "o/..#1", action: "later" },
  { key: "o/r#7 ", action: "later" },
  { key: null, action: "later" },
  { key: "o/r#7", action: "submit", body: "b".repeat(45001) },
  { key: "o/r#7", action: "summary", body: "one\u2028two" },
  { key: "o/r#7", action: "summary", body: "one\u2029two" },
  { key: "o/r#7", action: "summary", body: null },
];

const show = (value: unknown): string => JSON.stringify(value).slice(0, 80);

const sentInputs = (h: Harness): Record<string, string>[] =>
  h.github.mock.calls.map(
    ([, init]) => (JSON.parse(String(init.body)) as { inputs: Record<string, string> }).inputs,
  );

function expectNothingSent(h: Harness, response: LightMyRequestResponse, what: unknown): void {
  expect(response.json(), show(what)).toMatchObject({ ok: false });
  expect(h.github, show(what)).not.toHaveBeenCalled();
  expect(h.tableRows(), show(what)).toEqual([]);
}

describe("actions the Worker refuses", () => {
  it("never reach GitHub", async () => {
    await withActions(
      async (h) => {
        for (const payload of [...WORKER_REFUSES, ...ALSO_REFUSED]) {
          const response = await h.post(payload);
          expect(response.statusCode, show(payload)).toBe(400);
          expectNothingSent(h, response, payload);
        }
      },
      { enabled: EVERY_ACTION },
    );
  });

  it("are refused before GitHub when too large, not JSON by type, or from elsewhere", async () => {
    await withActions(
      async (h) => {
        const huge = { key: "o/r#7", action: "submit", body: "b".repeat(limits.max_request_bytes) };
        const tooLarge = await h.post(huge);
        expect(tooLarge.statusCode).toBe(413);
        expectNothingSent(h, tooLarge, "an oversize request");

        const valid = { key: "o/r#7", action: "later" };
        for (const [headers, status] of [
          [{ "content-type": "text/plain" }, 415],
          [{ "content-type": "application/x-www-form-urlencoded" }, 415],
          [{ origin: "https://evil.example" }, 403],
          // The right host on the wrong scheme.
          [{ origin: "http://holt.example.ts.net" }, 403],
        ] as const) {
          const response = await h.post(valid, headers);
          expect(response.statusCode).toBe(status);
          expect(h.github).not.toHaveBeenCalled();
        }
        const signedOut = await h.app.inject({
          method: "POST",
          url: "/api/actions",
          headers: {
            origin: "https://holt.example.ts.net",
            "content-type": "application/json",
          },
          payload: JSON.stringify(valid),
        });
        expect(signedOut.statusCode).toBe(401);
        expect(h.github).not.toHaveBeenCalled();
      },
      { enabled: EVERY_ACTION },
    );
  });
});

describe("actions in the contract", () => {
  it("are each accepted when enabled, and sent as given", async () => {
    await withActions(
      async (h) => {
        for (const [index, action] of EVERY_ACTION.entries()) {
          // An item of its own: one item takes one action at a time.
          const key = `a-b/c.d_e#${index + 1}`;
          const response = await h.post({ key, action, body: "" });
          expect(response.statusCode, action).toBe(200);
          expect(sentInputs(h).at(-1), action).toEqual({
            key,
            action,
            title: "",
            body_b64: "",
            dry_run: "false",
          });
        }
        expect(h.github).toHaveBeenCalledTimes(EVERY_ACTION.length);
      },
      { enabled: EVERY_ACTION },
    );
  });

  it("are accepted at the size limits", async () => {
    await withActions(
      async (h) => {
        const cases = [
          { action: "submit", title: "t".repeat(256), body: "b".repeat(40000) },
          { action: "submit", body: "b".repeat(45000) },
          { action: SUMMARY, body: "s".repeat(limits.max_summary) },
          { action: SUMMARY, body: "ünï ✓" },
        ];
        for (const [index, request] of cases.entries()) {
          const response = await h.post({ key: `o/r#${index + 1}`, ...request });
          expect(response.statusCode, show(request)).toBe(200);
          expect(sentInputs(h).at(-1)!["body_b64"]).toBe(b64(request.body));
        }
      },
      { enabled: EVERY_ACTION },
    );
  });

  /**
   * The contract says these actions ignore their text, so the request is not
   * refused: the boundary is that the text never leaves Holt.
   */
  it("send no text for an action that takes none, whatever the request holds", async () => {
    await withActions(
      async (h) => {
        const forbidden = "text-that-must-not-leave";
        let item = 0;
        for (const action of NO_TEXT) {
          for (const extra of [
            { title: forbidden, body: forbidden },
            { title: 5, body: [1] },
            {},
          ]) {
            item += 1;
            const response = await h.post({ key: `o/r#${item}`, action, ...extra });
            expect(response.statusCode, action).toBe(200);
            expect(sentInputs(h).at(-1), action).toEqual({
              key: `o/r#${item}`,
              action,
              title: "",
              body_b64: "",
              dry_run: "false",
            });
          }
        }
        const everythingSent = h.github.mock.calls.map(([, init]) => String(init.body)).join("");
        expect(everythingSent).not.toContain(forbidden);
        expect(everythingSent).not.toContain(b64(forbidden));
      },
      { enabled: EVERY_ACTION },
    );
  });

  it("are refused when [actions] enabled does not list them", async () => {
    for (const enabled of [["later"], [], ["merge"]]) {
      await withActions(
        async (h) => {
          const off = EVERY_ACTION.filter((action) => !enabled.includes(action));
          for (const action of off) {
            const response = await h.post({ key: "o/r#7", action, body: "x" });
            expect(response.statusCode, action).toBe(400);
            expect(response.json()).toEqual({ ok: false, error: "bad action" });
          }
          expect(h.github).not.toHaveBeenCalled();
          expect(h.tableRows()).toEqual([]);
        },
        { enabled },
      );
    }
    // A name the contract does not have cannot be switched on by the config.
    expect([...effectiveActions(["later", "merge"])]).toEqual(["later"]);
  });
});

describe("scripts/check-contract.sh", () => {
  const check = (source: string) =>
    spawnSync("bash", [join(REPO_ROOT, "scripts", "check-contract.sh")], {
      encoding: "utf8",
      env: { ...process.env, CONTRACT_URL: pathToFileURL(source).href },
    });

  it("passes on an identical contract and fails on a changed one", () => {
    const dir = makeTempDir();
    const same = join(dir, "same.json");
    writeFileSync(same, readFileSync(VENDORED));
    expect(check(same).status).toBe(0);
    const changed = join(dir, "changed.json");
    writeFileSync(changed, readFileSync(VENDORED, "utf8").replace('"later", ', ""));
    const result = check(changed);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("differs from");
  });
});

interface Worker {
  ACTIONS: string[];
  NO_TEXT_ACTIONS: string[];
  MAX_TITLE: number;
  MAX_BODY: number;
  MAX_SUMMARY: number;
  MAX_DISPATCH_BODY: number;
  MAX_REQUEST: number;
  KEY_RE: RegExp;
  parseAct: (input: unknown) => { error?: string; inputs?: Record<string, string> };
}

describe.skipIf(findOssScout() === undefined && !OSS_SCOUT_REQUIRED)("against oss-scout", () => {
  const worker = async (): Promise<Worker> =>
    (await import(
      /* @vite-ignore */ pathToFileURL(join(requireOssScout(), "worker", "src", "index.js")).href
    )) as Worker;

  it("vendors the contract byte for byte", () => {
    const upstream = join(requireOssScout(), "contract", "act-dispatch.json");
    execFileSync("bash", [join(REPO_ROOT, "scripts", "check-contract.sh")], {
      env: { ...process.env, CONTRACT_URL: pathToFileURL(upstream).href },
      stdio: "pipe",
    });
  });

  it("has the actions and limits the Worker enforces", async () => {
    const upstream = await worker();
    expect(upstream.ACTIONS).toEqual(EVERY_ACTION);
    expect(upstream.NO_TEXT_ACTIONS).toEqual(NO_TEXT);
    expect(upstream.KEY_RE.source).toBe(new RegExp(ACT_CONTRACT.key_pattern).source);
    expect({
      max_title: upstream.MAX_TITLE,
      max_body: upstream.MAX_BODY,
      max_summary: upstream.MAX_SUMMARY,
      max_dispatch_body_b64: upstream.MAX_DISPATCH_BODY,
      max_request_bytes: upstream.MAX_REQUEST,
    }).toEqual(limits);
  });

  it("refuses every vector the Worker's own tests refuse, and Holt lists each one", () => {
    const source = readFileSync(join(requireOssScout(), "worker", "test", "index.test.js"), "utf8");
    const test = source.slice(source.indexOf('test("validates the input"'));
    const start = test.indexOf("const bad = [");
    const end = test.indexOf("\n  ];", start);
    expect(start, "the Worker's list of bad inputs moved").toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    // The list is JavaScript (`"t".repeat(257)`), not JSON: run it with nothing in reach.
    const upstream = runInNewContext(
      `(${test.slice(start + "const bad = ".length, end + "\n  ]".length)})`,
    ) as unknown[];
    expect(upstream.length).toBeGreaterThan(20);
    // The Worker's list, the same list here, and nothing the Worker does not have.
    expect(WORKER_REFUSES).toEqual(upstream);
  });

  it("refuses what the Worker refuses and builds the inputs the Worker builds", async () => {
    const { parseAct } = await worker();
    const parsed = (payload: unknown): unknown => {
      if (typeof payload !== "string") return payload;
      try {
        return JSON.parse(payload) as unknown;
      } catch {
        return undefined;
      }
    };
    const all = effectiveActions(EVERY_ACTION);
    for (const payload of WORKER_REFUSES) {
      expect(parseAct(parsed(payload)).error, show(payload)).toBeDefined();
      expect(validateAction(parsed(payload), all).ok, show(payload)).toBe(false);
    }
    for (const action of EVERY_ACTION) {
      for (const body of ["", "one line", "ünï ✓"]) {
        const request = { key: "o/r#7", action, title: "T", body };
        const mine = validateAction(request, all);
        expect(mine.ok && mine.inputs, action).toEqual(parseAct(request).inputs);
      }
    }
  });
});
