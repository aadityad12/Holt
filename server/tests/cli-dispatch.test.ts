import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditRow } from "../src/audit.js";
import { runCli } from "../src/cli.js";
import type { FetchLike } from "../src/credentials.js";
import { openDatabase, type Db } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { setExactSecrets } from "../src/redact.js";
import { TEST_SCOUT_TOML, createLogCapture, makeTempDir } from "./helpers.js";

const TOKEN = "cli-dispatch-value-5521";

afterEach(() => {
  setExactSecrets([]);
});

interface Setup {
  root: string;
  env: NodeJS.ProcessEnv;
}

function prepared({ migrated = true, extra = "" } = {}): Setup {
  const root = makeTempDir();
  const db = openDatabase(root);
  if (migrated) migrate(db);
  db.close();
  const config = join(root, "config.toml");
  writeFileSync(
    config,
    `public_origin = "https://holt.example.ts.net"\ndata_dir = "${root}"\n` +
      `[listen]\nweb_socket = "${root}/web.sock"\nagent_socket = "${root}/agent.sock"\n${TEST_SCOUT_TOML}${extra}`,
  );
  const credentials = makeTempDir();
  for (const [name, value] of [
    ["github-read", "cli-read-value-1"],
    ["github-dispatch", TOKEN],
    ["ntfy-token", "cli-ntfy-value-3"],
  ] as const) {
    writeFileSync(join(credentials, name), `${value}\n`);
    chmodSync(join(credentials, name), 0o600);
  }
  return {
    root,
    env: { HOLT_CONFIG: config, CREDENTIALS_DIRECTORY: credentials, SUDO_USER: "owner" },
  };
}

async function run(
  s: Setup,
  args: string[],
  { fetch, euid }: { fetch?: FetchLike; euid?: number } = {},
) {
  const github = vi.fn<FetchLike>(fetch ?? (async () => new Response(null, { status: 204 })));
  const out = createLogCapture();
  const err = createLogCapture();
  const code = await runCli(["dispatch", ...args], {
    env: s.env,
    euid,
    stdout: out.stream,
    stderr: err.stream,
    fetch: github,
  });
  return { code, stdout: out.text(), stderr: err.text(), github };
}

function query<T>(root: string, read: (db: Db) => T): T {
  const db = openDatabase(root);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const auditRows = (root: string): AuditRow[] =>
  query(root, (db) => db.prepare("SELECT * FROM audit ORDER BY id").all() as AuditRow[]);
const pendingRows = (root: string) =>
  query(root, (db) => db.prepare("SELECT * FROM pending_actions ORDER BY id").all());

const LATER = ["--key", "o/r#7", "--action", "later"];

describe("holt-admin dispatch", () => {
  it("dispatches a dry run with dry_run true, keeps it unlisted and records it", async () => {
    const s = prepared();
    const result = await run(s, [...LATER, "--dry-run"]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "GitHub accepted the dispatch to someone/oss-scout-data\n" +
        "run: act: later o/r#7\n" +
        "dry_run: true\n" +
        "title: 0 characters, body: 0 bytes\n",
    );
    expect(result.github).toHaveBeenCalledOnce();
    const init = result.github.mock.calls[0]![1];
    expect(init.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
    expect(JSON.parse(String(init.body))).toEqual({
      ref: "main",
      inputs: { key: "o/r#7", action: "later", title: "", body_b64: "", dry_run: "true" },
    });
    expect(pendingRows(s.root)).toMatchObject([{ dry_run: 1, status: "dispatched" }]);
    const rows = auditRows(s.root);
    expect(rows.map((row) => [row.action, row.result])).toEqual([
      ["action.dispatch_start", "ok"],
      ["action.dispatch", "ok"],
    ]);
    expect(rows[1]!.actor).toMatch(/^admin:/);
    expect(JSON.parse(rows[1]!.detail)).toMatchObject({ dry_run: true, sudo_user: "owner" });
  });

  it("tracks a real dispatch, sends the title and body, and refuses a second", async () => {
    const s = prepared();
    const args = [...LATER, "--title", "A title", "--body", "A body ✓"];
    const first = await run(s, args);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("dry_run: false\ntitle: 7 characters, body: 10 bytes\n");
    expect(first.stdout).not.toContain("A body");
    expect(pendingRows(s.root)).toMatchObject([{ key: "o/r#7", status: "dispatched" }]);
    const second = await run(s, args);
    expect(second.code).toBe(1);
    expect(second.stderr).toBe("holt-admin dispatch: an action is already running for this item\n");
    expect(second.github).not.toHaveBeenCalled();
  });

  it("uses the command's clock for the pending row", async () => {
    const s = prepared();
    const out = createLogCapture();
    await runCli(["dispatch", ...LATER], {
      env: s.env,
      stdout: out.stream,
      stderr: out.stream,
      fetch: async () => new Response(null, { status: 204 }),
      now: () => new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(pendingRows(s.root)).toMatchObject([{ dispatched_at: "2026-12-01T00:00:00.000Z" }]);
  });

  it("records what had timed out when it dispatches", async () => {
    const s = prepared();
    const at = async (time: string) => {
      const out = createLogCapture();
      await runCli(["dispatch", ...LATER], {
        env: s.env,
        stdout: out.stream,
        stderr: out.stream,
        fetch: async () => new Response(null, { status: 204 }),
        now: () => new Date(time),
      });
    };
    await at("2026-12-01T00:00:00.000Z");
    await at("2026-12-01T00:31:00.000Z");
    const ended = auditRows(s.root).filter((row) => row.action === "action.run_finished");
    expect(ended).toMatchObject([{ actor: "system", peer: "local", result: "error" }]);
    expect(JSON.parse(ended[0]!.detail)).toMatchObject({ pending_id: 1, status: "timed_out" });
  });

  it("uses the network's fetch when none is injected", async () => {
    const s = prepared();
    const spy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", spy);
    const out = createLogCapture();
    try {
      expect(
        await runCli(["dispatch", ...LATER, "--dry-run"], {
          env: s.env,
          stdout: out.stream,
          stderr: out.stream,
        }),
      ).toBe(0);
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [["--key", "o/r", "--action", "later"], "bad key"],
    [["--key", "o/r#7", "--action", "merge", "--dry-run"], "bad action"],
  ])("exits 1 for %j without calling GitHub", async (args, error) => {
    const s = prepared();
    const result = await run(s, args);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(`holt-admin dispatch: ${error}\n`);
    expect(result.github).not.toHaveBeenCalled();
    expect(auditRows(s.root)).toMatchObject([{ result: "refused" }]);
  });

  it("accepts submit on the default allowlist and refuses an empty one", async () => {
    const accepted = await run(prepared(), [
      "--key",
      "o/r#7",
      "--action",
      "submit",
      "--body",
      "A fix.",
      "--dry-run",
    ]);
    expect(accepted.code).toBe(0);
    expect(accepted.github).toHaveBeenCalledOnce();

    const empty = await run(prepared(), ["--key", "o/r#7", "--action", "submit", "--dry-run"]);
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("the text must be 1-");
    expect(empty.github).not.toHaveBeenCalled();
  });

  it("follows [actions] enabled", async () => {
    const s = prepared({ extra: '[actions]\nenabled = ["refresh"]\n' });
    expect((await run(s, LATER)).code).toBe(1);
    expect((await run(s, ["--key", "o/r#7", "--action", "refresh", "--dry-run"])).code).toBe(0);
  });

  it("exits 1 when GitHub refuses, and never prints the credential or GitHub's text", async () => {
    const s = prepared();
    const refused = await run(s, LATER, {
      fetch: async () => new Response(`detail ${TOKEN}`, { status: 403 }),
    });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toBe("holt-admin dispatch: GitHub refused the request (403)\n");
    const broken = await run(s, LATER, {
      fetch: async () => {
        throw new Error(`bad header Bearer ${TOKEN}`);
      },
    });
    expect(broken.code).toBe(1);
    expect(broken.stderr).toBe(
      "holt-admin dispatch: GitHub did not confirm the request; check GitHub\n",
    );
    const everything =
      refused.stdout +
      refused.stderr +
      broken.stdout +
      broken.stderr +
      JSON.stringify(auditRows(s.root)) +
      JSON.stringify(pendingRows(s.root));
    expect(everything).toContain("[redacted]");
    expect(everything).not.toContain(TOKEN);
  });

  it("exits 1 without the credential files", async () => {
    const s = prepared();
    s.env["CREDENTIALS_DIRECTORY"] = makeTempDir();
    const result = await run(s, LATER);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("FAIL credentials: credential file github-read is missing\n");
    expect(result.github).not.toHaveBeenCalled();
    expect(pendingRows(s.root)).toEqual([]);
  });

  it.each([
    [[]],
    [["--key", "o/r#7"]],
    [["--action", "later"]],
    [[...LATER, "--force"]],
    [[...LATER, "extra"]],
    [["--key", "o/r#7", "--action"]],
  ])("prints usage and exits 64 for %j", async (args) => {
    const s = prepared();
    const result = await run(s, args);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("usage: holt-admin");
    expect(result.github).not.toHaveBeenCalled();
  });

  it("refuses to run as root or on a database that was not migrated", async () => {
    const s = prepared({ migrated: false });
    const root = await run(s, LATER, { euid: 0 });
    expect(root.code).toBe(1);
    expect(root.stderr).toContain("refusing to run as root");
    const old = await run(s, LATER);
    expect(old.code).toBe(1);
    expect(old.stderr).toContain("the database has no pending actions table yet");
    expect(old.github).not.toHaveBeenCalled();
  });

  it("exits 78 on a bad config", async () => {
    const s = prepared({ extra: "[actions]\nenabled = 1\n" });
    expect((await run(s, LATER)).code).toBe(78);
  });
});
