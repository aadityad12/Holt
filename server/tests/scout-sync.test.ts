import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Secret } from "../src/credentials.js";
import { setExactSecrets } from "../src/redact.js";
import { runGit, type GitRunner } from "../src/scout/git.js";
import { LAST_GOOD_FILE } from "../src/scout/last-good.js";
import {
  BACKOFF_MS,
  DEFAULT_ASKPASS,
  ScoutSync,
  SYNC_COOLDOWN_MS,
  type ScoutSyncOptions,
} from "../src/scout/sync.js";
import { makeConfig, makeTempDir } from "./helpers.js";
import { dashboard, git, makeRemote, nested, rawDashboard, type Remote } from "./scout-helpers.js";

const running: ScoutSync[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((sync) => sync.stop()));
  setExactSecrets([]);
});

interface Timer {
  delayMs: number;
  fire: () => void;
  cancelled: boolean;
}

/** A schedule that only records, so a test decides when a timer fires. */
function manualTimers() {
  const timers: Timer[] = [];
  return {
    timers,
    pending: () => timers.filter((timer) => !timer.cancelled),
    schedule: (callback: () => void, delayMs: number) => {
      const timer: Timer = { delayMs, fire: callback, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
}

/** The real git, recording every call. */
function recordingGit() {
  const calls: { args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const run: GitRunner = (args, options) => {
    calls.push({ args, env: options.env });
    return runGit(args, options);
  };
  const commands = (name: string) => calls.filter((call) => call.args.includes(name)).length;
  return { calls, run, commands };
}

function makeSync(remote: Remote, options: Partial<ScoutSyncOptions> = {}) {
  const dataDir = options.dataDir ?? makeTempDir();
  const sync = new ScoutSync({
    config: makeConfig(dataDir).scout,
    dataDir,
    remoteUrl: remote.url,
    ...options,
  });
  running.push(sync);
  return { sync, dataDir, copy: join(dataDir, "data-repo") };
}

describe("the data repository copy", () => {
  it("clones a shallow, single-branch copy on the first sync, with push disabled", async () => {
    const remote = makeRemote();
    remote.publish();
    const head = remote.publish({ note: "second" });
    const { sync, copy } = makeSync(remote);

    expect(await sync.syncNow()).toMatchObject({ schema: "ok", last_error: null, commit: head });
    expect(sync.status().last_ok_at).not.toBeNull();
    expect(sync.summary().note).toBe("second");
    expect(git(copy, "rev-list", "--count", "HEAD")).toBe("1");
    expect(git(copy, "config", "--get", "remote.origin.pushurl")).toBe("DISABLED");
    expect(git(copy, "config", "--get", "remote.origin.url")).toBe(remote.url);
    expect(git(copy, "config", "--list")).not.toMatch(/token|password|@github/i);
    expect(() => git(copy, "push")).toThrow(/DISABLED/);
  });

  it("shows a second commit after the next sync, without cloning again", async () => {
    const remote = makeRemote();
    remote.publish();
    const recorder = recordingGit();
    const { sync } = makeSync(remote, { runGit: recorder.run });
    await sync.syncNow();
    const head = remote.publish({ generated_at: "2026-12-02T00:00:00+00:00" });

    expect((await sync.syncNow()).commit).toBe(head);
    expect(sync.summary().generated_at).toBe("2026-12-02T00:00:00+00:00");
    expect(recorder.commands("init")).toBe(1);
    // One for the fresh clone, one for the update.
    expect(recorder.commands("fetch")).toBe(2);
    for (const forbidden of ["pull", "merge", "commit"]) {
      expect(recorder.commands(forbidden)).toBe(0);
    }
  });

  it("follows a force-pushed history by resetting to it", async () => {
    const remote = makeRemote();
    remote.publish();
    remote.publish({ note: "before" });
    const { sync, copy } = makeSync(remote);
    await sync.syncNow();
    const head = remote.rewrite({ "dashboard.json": JSON.stringify(dashboard({ note: "after" })) });

    expect(await sync.syncNow()).toMatchObject({ commit: head, last_error: null });
    expect(sync.summary().note).toBe("after");
    expect(git(copy, "rev-parse", "HEAD")).toBe(head);
    expect(git(copy, "rev-list", "--count", "HEAD")).toBe("1");
  });

  it("discards local edits and untracked files, and repairs the remote settings", async () => {
    const remote = makeRemote();
    remote.publish();
    const { sync, copy } = makeSync(remote);
    await sync.syncNow();
    writeFileSync(join(copy, "dashboard.json"), "tampered");
    writeFileSync(join(copy, "untracked.txt"), "x");
    mkdirSync(join(copy, "dir"));
    writeFileSync(join(copy, "dir", "file"), "x");
    git(copy, "config", "remote.origin.pushurl", remote.url);
    git(copy, "config", "--add", "remote.origin.pushurl", remote.bare);
    git(copy, "config", "remote.origin.url", "https://example.invalid/other.git");

    expect((await sync.syncNow()).last_error).toBeNull();
    expect(JSON.parse(readFileSync(join(copy, "dashboard.json"), "utf8"))).toEqual(dashboard());
    expect(existsSync(join(copy, "untracked.txt"))).toBe(false);
    expect(existsSync(join(copy, "dir"))).toBe(false);
    expect(git(copy, "config", "--get-all", "remote.origin.pushurl")).toBe("DISABLED");
    expect(git(copy, "config", "--get", "remote.origin.url")).toBe(remote.url);
  });

  it("removes lock files left by an interrupted git", async () => {
    const remote = makeRemote();
    remote.publish();
    const { sync, copy } = makeSync(remote);
    await sync.syncNow();
    for (const lock of ["index.lock", "HEAD.lock", "config.lock", "shallow.lock"]) {
      writeFileSync(join(copy, ".git", lock), "");
    }
    mkdirSync(join(copy, ".git", "refs", "remotes", "origin", "scout"), { recursive: true });
    writeFileSync(join(copy, ".git", "refs", "remotes", "origin", "scout", "data.lock"), "");
    const head = remote.publish({ note: "new" });

    expect(await sync.syncNow()).toMatchObject({ commit: head, last_error: null });
  });

  it("replaces an incomplete copy with a fresh clone", async () => {
    const remote = makeRemote();
    const head = remote.publish();
    const { sync, copy } = makeSync(remote);
    mkdirSync(join(copy, ".git"), { recursive: true });
    writeFileSync(join(copy, "left-over"), "x");

    expect(await sync.syncNow()).toMatchObject({ commit: head, last_error: null });
    expect(existsSync(join(copy, "left-over"))).toBe(false);
  });

  it("never touches a repository around data_dir when the copy is incomplete", async () => {
    const outer = makeTempDir();
    git(outer, "init");
    writeFileSync(join(outer, "precious.txt"), "keep");
    const dataDir = join(outer, "data");
    mkdirSync(join(dataDir, "data-repo", ".git"), { recursive: true });
    const remote = makeRemote();
    remote.publish();
    const { sync } = makeSync(remote, { dataDir });

    expect((await sync.syncNow()).last_error).toBeNull();
    expect(readFileSync(join(outer, "precious.txt"), "utf8")).toBe("keep");
    expect(() => git(outer, "config", "--get", "remote.origin.pushurl")).toThrow();
  });

  it("removes a symlink in place of the copy without following it", async () => {
    const remote = makeRemote();
    remote.publish();
    const target = makeTempDir();
    writeFileSync(join(target, "keep"), "x");
    const dataDir = makeTempDir();
    symlinkSync(target, join(dataDir, "data-repo"));
    const { sync } = makeSync(remote, { dataDir });

    expect((await sync.syncNow()).last_error).toBeNull();
    expect(readFileSync(join(target, "keep"), "utf8")).toBe("x");
    expect(existsSync(join(target, "dashboard.json"))).toBe(false);
  });

  it("drops a copy it cannot reset and clones again on the next sync", async () => {
    const remote = makeRemote();
    remote.publish();
    let failReset = false;
    const { sync, copy } = makeSync(remote, {
      runGit: (args, options) =>
        failReset && args.includes("reset")
          ? Promise.reject(new Error("index file corrupt"))
          : runGit(args, options),
    });
    await sync.syncNow();
    const before = sync.status().commit;
    remote.publish({ note: "next" });
    failReset = true;

    expect(await sync.syncNow()).toMatchObject({
      commit: before,
      last_error: "index file corrupt",
    });
    expect(existsSync(copy)).toBe(false);
    failReset = false;
    await sync.syncNow();
    expect(sync.summary().note).toBe("next");
  });

  it("removes the partial copy of a failed clone and can create a missing data_dir", async () => {
    const remote = makeRemote();
    const dataDir = join(makeTempDir(), "not", "yet");
    const { sync, copy } = makeSync(remote, { dataDir });

    // The branch does not exist yet.
    const failed = await sync.syncNow();
    expect(failed).toMatchObject({ commit: null, schema: "missing", last_ok_at: null });
    expect(failed.last_error).toMatch(/git exited with/);
    expect(existsSync(copy)).toBe(false);

    remote.publish();
    expect((await sync.syncNow()).last_error).toBeNull();
  });
});

describe("reading dashboard.json", () => {
  it("does not read the file again while the commit is unchanged", async () => {
    const remote = makeRemote();
    remote.publish({ note: "committed" });
    const { sync, copy } = makeSync(remote, {
      // Leave an edit in the work tree: a second read would see it.
      runGit: async (args, options) => {
        const output = await runGit(args, options);
        if (args.includes("clean")) {
          writeFileSync(join(copy, "dashboard.json"), "not json");
        }
        return output;
      },
    });
    await sync.syncNow();
    const first = sync.summary();
    await sync.syncNow();

    expect(sync.status()).toMatchObject({ schema: "ok", last_error: null });
    expect(sync.summary().inbox).toBe(first.inbox);
  });

  it("keeps the previous data when the schema is too new, then recovers", async () => {
    const remote = makeRemote();
    const good = remote.publish({ note: "good" });
    const { sync } = makeSync(remote);
    await sync.syncNow();
    const okAt = sync.status().last_ok_at;
    remote.publish({ schema_version: 2, note: "newer" });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await sync.syncNow()).toEqual({
        schema: "schema_too_new",
        commit: good,
        last_ok_at: okAt,
        last_error: "dashboard.json schema version 2 is too new for this Holt",
      });
      expect(sync.summary().note).toBe("good");
      expect(sync.item("o__r__7")).toBeDefined();
    }

    // Force-pushed back to the commit already served: not re-read, but ok again.
    git(remote.work, "push", "--force", "origin", `${good}:refs/heads/scout/data`);
    expect(await sync.syncNow()).toMatchObject({ schema: "ok", commit: good, last_error: null });
  });

  it.each([
    ["invalid JSON", "invalid", "{", /not valid JSON/],
    ["a bad shape", "invalid", '{"schema_version":1}', /dashboard\.json is invalid: generated_at/],
    ["a missing file", "missing", null, /is missing/],
  ])("keeps the previous data for %s", async (_label, schema, content, error) => {
    const remote = makeRemote();
    const good = remote.publish();
    const { sync } = makeSync(remote);
    await sync.syncNow();
    remote.commit({ "dashboard.json": content });

    const status = await sync.syncNow();
    expect(status).toMatchObject({ schema, commit: good });
    expect(status.last_error).toMatch(error);
    expect(sync.summary().to_do).toBe(2);
  });

  it("refuses a 25 MB dashboard.json", { timeout: 15_000 }, async () => {
    const remote = makeRemote();
    const good = remote.publish();
    const { sync } = makeSync(remote);
    await sync.syncNow();
    remote.publish({ note: "x".repeat(25 * 1024 * 1024) });

    const status = await sync.syncNow();
    expect(status).toMatchObject({ schema: "invalid", commit: good });
    expect(status.last_error).toMatch(/too large/);
    expect(sync.summary().note).toBe("a note");
  });

  it("refuses a symlink in place of dashboard.json", async () => {
    const remote = makeRemote();
    writeFileSync(join(remote.work, "real.json"), JSON.stringify(dashboard()));
    symlinkSync("real.json", join(remote.work, "dashboard.json"));
    remote.commit({});
    const { sync } = makeSync(remote);

    expect(await sync.syncNow()).toMatchObject({
      schema: "invalid",
      commit: null,
      last_error: "dashboard.json is a symlink",
    });
  });
});

describe("failures", () => {
  it("serves an empty summary before anything has been read", () => {
    const { sync } = makeSync(makeRemote());
    expect(sync.summary()).toEqual({
      generated_at: null,
      to_do: 0,
      note: "",
      login: "",
      inbox: [],
      in_flight: [],
      limits: null,
      portfolio: { merged_prs: 0, open_prs: 0, projects_with_merged_pr: 0, total_projects: 0 },
      log: { actions: [], runs: [] },
      sync: { last_ok_at: null, last_error: null, commit: null, schema: "missing" },
    });
    expect(sync.item("o__r__7")).toBeUndefined();
  });

  it("keeps serving the last good data with a redacted error when the remote is gone", async () => {
    const remote = makeRemote();
    const good = remote.publish();
    const warn = vi.fn();
    let broken = false;
    const token = `ghp_${"a".repeat(36)}`;
    new Secret("plain-loaded-credential");
    const { sync } = makeSync(remote, {
      logger: { warn },
      runGit: (args, options) =>
        broken && args.includes("fetch")
          ? Promise.reject(new Error(`unable to access ${token} plain-loaded-credential`))
          : runGit(args, options),
    });
    await sync.syncNow();
    const okAt = sync.status().last_ok_at;
    broken = true;

    await sync.syncNow();
    const status = await sync.syncNow();
    expect(status).toEqual({
      schema: "ok",
      commit: good,
      last_ok_at: okAt,
      last_error: "unable to access [redacted] [redacted]",
    });
    expect(sync.summary().to_do).toBe(2);
    // The same failure is logged once, not every interval.
    expect(warn.mock.calls).toEqual([
      [{ reason: "unable to access [redacted] [redacted]" }, "scout sync failed"],
    ]);
  });

  it("reports a failure thrown as something other than an Error, cut to 500 characters", async () => {
    const { sync } = makeSync(makeRemote(), {
      runGit: () => Promise.reject("y".repeat(2000)),
    });
    expect((await sync.syncNow()).last_error).toBe("y".repeat(500));
  });

  it("serves the copy on disk after a restart with the remote unreachable", async () => {
    const remote = makeRemote();
    const good = remote.publish();
    const first = makeSync(remote);
    await first.sync.syncNow();
    writeFileSync(join(first.copy, "dashboard.json"), "tampered");

    const second = makeSync(remote, {
      dataDir: first.dataDir,
      runGit: (args, options) =>
        args.includes("fetch")
          ? Promise.reject(new Error("network is down"))
          : runGit(args, options),
    });
    expect(await second.sync.syncNow()).toEqual({
      schema: "ok",
      commit: good,
      last_ok_at: null,
      last_error: "network is down",
    });
    expect(second.sync.summary().to_do).toBe(2);
  });

  it("reports the fetch error when the copy on disk cannot be loaded either", async () => {
    const remote = makeRemote();
    remote.publish();
    const first = makeSync(remote);
    await first.sync.syncNow();
    rmSync(join(first.dataDir, LAST_GOOD_FILE));
    const second = makeSync(remote, {
      dataDir: first.dataDir,
      runGit: (args, options) =>
        args.includes("fetch") || args.includes("reset")
          ? Promise.reject(new Error(`no ${args.includes("fetch") ? "fetch" : "reset"}`))
          : runGit(args, options),
    });
    expect(await second.sync.syncNow()).toMatchObject({ commit: null, last_error: "no fetch" });
  });

  it("backs off to 10 minutes after 5 failures in a row and resets on success", async () => {
    const remote = makeRemote();
    remote.publish();
    const clock = manualTimers();
    let broken = true;
    const { sync } = makeSync(remote, {
      schedule: clock.schedule,
      runGit: (args, options) =>
        broken ? Promise.reject(new Error("offline")) : runGit(args, options),
    });
    expect(sync.nextDelayMs()).toBe(120_000);
    sync.start();
    await sync.syncNow();
    for (let failure = 2; failure <= 5; failure += 1) {
      expect(clock.pending().at(-1)?.delayMs).toBe(120_000);
      clock.pending().at(-1)?.fire();
      await sync.syncNow();
    }
    expect(clock.pending()).toHaveLength(1);
    expect(clock.pending()[0]?.delayMs).toBe(BACKOFF_MS);
    expect(BACKOFF_MS).toBe(600_000);

    broken = false;
    clock.pending()[0]?.fire();
    await sync.syncNow();
    expect(sync.status().last_error).toBeNull();
    expect(clock.pending()).toHaveLength(1);
    expect(clock.pending()[0]?.delayMs).toBe(120_000);
  });

  it("never backs off to something shorter than a long interval", async () => {
    const remote = makeRemote();
    const dataDir = makeTempDir();
    const { sync } = makeSync(remote, {
      dataDir,
      config: makeConfig(dataDir, { scout: { sync_interval_seconds: 3600 } }).scout,
      runGit: () => Promise.reject(new Error("offline")),
    });
    for (let failure = 0; failure < 5; failure += 1) {
      await sync.syncNow();
    }
    expect(sync.nextDelayMs()).toBe(3_600_000);
  });
});

describe("scheduling", () => {
  it("coalesces concurrent syncs into one git run", async () => {
    const remote = makeRemote();
    remote.publish();
    const recorder = recordingGit();
    const { sync } = makeSync(remote, { runGit: recorder.run });

    const first = sync.syncNow();
    const second = sync.syncNow();
    const third = sync.syncFromApi();
    expect(second).toBe(first);
    const outcome = await third;
    expect(outcome).toEqual({ limited: false, sync: await first });
    expect(recorder.commands("init")).toBe(1);
  });

  it("limits API syncs to one start per 10 seconds, but not internal ones", async () => {
    const remote = makeRemote();
    remote.publish();
    const recorder = recordingGit();
    let time = Date.parse("2026-12-01T00:00:00Z");
    const { sync } = makeSync(remote, { runGit: recorder.run, now: () => time });
    expect(SYNC_COOLDOWN_MS).toBe(10_000);

    expect((await sync.syncFromApi()).limited).toBe(false);
    expect(sync.status().last_ok_at).toBe("2026-12-01T00:00:00.000Z");
    time += 2_500;
    const calls = recorder.calls.length;
    expect(await sync.syncFromApi()).toEqual({
      limited: true,
      retryAfterSeconds: 8,
      sync: sync.status(),
    });
    expect(recorder.calls.length).toBe(calls);
    await sync.syncNow();
    expect(recorder.calls.length).toBeGreaterThan(calls);

    time += 10_000;
    expect((await sync.syncFromApi()).limited).toBe(false);
    // A clock set backwards does not lock the manual sync out.
    time -= 3_600_000;
    expect((await sync.syncFromApi()).limited).toBe(false);
  });

  it("syncs on start with the default timer, once", async () => {
    const remote = makeRemote();
    remote.publish();
    const recorder = recordingGit();
    const { sync } = makeSync(remote, { runGit: recorder.run });
    sync.start();
    sync.start();
    expect((await sync.syncNow()).last_error).toBeNull();
    expect(recorder.commands("init")).toBe(1);
  });

  it("cancels the timer on stop and runs nothing afterwards", async () => {
    const remote = makeRemote();
    remote.publish();
    const clock = manualTimers();
    const recorder = recordingGit();
    const { sync } = makeSync(remote, { schedule: clock.schedule, runGit: recorder.run });
    sync.start();
    await sync.syncNow();
    await sync.stop();
    expect(clock.pending()).toHaveLength(0);
    const calls = recorder.calls.length;
    sync.start();
    expect(await sync.syncNow()).toEqual(sync.status());
    expect(recorder.calls.length).toBe(calls);
  });

  it.each([
    ["the start of a clone", "init", false],
    ["the fetch of a clone", "fetch", false],
    ["the check of an existing copy", "rev-parse", true],
    ["a fetch", "fetch", true],
    ["a reset", "reset", true],
  ])("aborts %s on stop and keeps the copy", async (_label, step, hasCopy) => {
    const remote = makeRemote();
    remote.publish();
    const dataDir = makeTempDir();
    if (hasCopy) {
      await makeSync(remote, { dataDir }).sync.syncNow();
    }
    let reached: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const { sync, copy } = makeSync(remote, {
      dataDir,
      runGit: (args, options) => {
        if (!args.includes(step)) {
          return runGit(args, options);
        }
        reached();
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => {
            reject(new Error("git was aborted"));
          });
        });
      },
    });
    const result = sync.syncNow();
    await waiting;
    await sync.stop();

    expect((await result).last_error).toBe("sync was stopped");
    expect(sync.nextDelayMs()).toBe(120_000);
    expect(existsSync(join(copy, ".git"))).toBe(hasCopy);
  });

  it("stops while idle", async () => {
    const { sync } = makeSync(makeRemote());
    await expect(sync.stop()).resolves.toBeUndefined();
  });
});

describe("how git is run", () => {
  /** The commands of a first sync, which stops at the fetch. */
  async function recorded(options: Partial<ScoutSyncOptions>) {
    const calls: { args: readonly string[]; env: NodeJS.ProcessEnv; timeoutMs: number }[] = [];
    const dataDir = makeTempDir();
    const sync = new ScoutSync({
      config: makeConfig(dataDir).scout,
      dataDir,
      runGit: (args, run) => {
        calls.push({ args, env: run.env, timeoutMs: run.timeoutMs });
        return args.includes("fetch")
          ? Promise.reject(new Error("recorded only"))
          : Promise.resolve("");
      },
      ...options,
    });
    running.push(sync);
    await sync.syncNow();
    return { calls, call: calls[0]!, dataDir };
  }

  it("uses the https GitHub URL with no credential, only https, and the askpass helper", async () => {
    const { calls, call, dataDir } = await recorded({
      env: {
        PATH: "/usr/bin",
        CREDENTIALS_DIRECTORY: "/run/credentials/holt.service",
        HOME: "/home/someone",
        GITHUB_TOKEN: "never-passed",
      },
    });
    const settings = [
      "core.hooksPath=/dev/null",
      "core.fsmonitor=false",
      "submodule.recurse=false",
      "credential.helper=",
      "http.followRedirects=false",
      "gc.autoDetach=false",
      "maintenance.autoDetach=false",
      "protocol.allow=never",
      "protocol.https.allow=always",
    ].flatMap((setting) => ["-c", setting]);
    const staging = join(dataDir, "data-repo.new");
    const inStaging = [
      ...settings,
      "-C",
      staging,
      `--git-dir=${join(staging, ".git")}`,
      `--work-tree=${staging}`,
    ];
    const config = [...inStaging, "config", "--local"];
    // Every setting of the remote is in place before the one network command.
    expect(calls.map((each) => each.args)).toEqual([
      [...settings, "init", "--quiet", "--initial-branch=scout/data", "--", staging],
      [...config, "--replace-all", "remote.origin.pushurl", "DISABLED"],
      [
        ...config,
        "--replace-all",
        "remote.origin.url",
        "https://github.com/someone/oss-scout-data.git",
      ],
      [...config, "--replace-all", "remote.origin.tagOpt", "--no-tags"],
      [...config, "branch.scout/data.remote", "origin"],
      [...config, "branch.scout/data.merge", "refs/heads/scout/data"],
      [...inStaging, "fetch", "--depth", "1", "--no-tags", "--", "origin", "refs/heads/scout/data"],
    ]);
    for (const each of calls) {
      expect(each.env).toEqual(call.env);
    }
    expect(call.env).toEqual({
      GIT_ASKPASS: DEFAULT_ASKPASS,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      PATH: "/usr/bin",
      CREDENTIALS_DIRECTORY: "/run/credentials/holt.service",
    });
    expect(DEFAULT_ASKPASS).toBe("/usr/local/libexec/holt/holt-askpass");
    expect(call.timeoutMs).toBe(60_000);
  });

  it("passes on only what is set, and takes the test overrides", async () => {
    const { call } = await recorded({
      env: {},
      askpass: "/test/askpass",
      remoteUrl: "file:///tmp/x",
      gitTimeoutMs: 5,
    });
    expect(call.env).not.toHaveProperty("PATH");
    expect(call.env).not.toHaveProperty("CREDENTIALS_DIRECTORY");
    expect(call.env["GIT_ASKPASS"]).toBe("/test/askpass");
    expect(call.args).not.toContain("protocol.allow=never");
    expect(call.timeoutMs).toBe(5);
  });

  it("authenticates through GIT_ASKPASS, with no credential in a URL or argument", async () => {
    const password = `ghp_${"b".repeat(36)}`;
    const root = makeTempDir();
    const askpass = join(root, "askpass");
    writeFileSync(
      askpass,
      `#!/bin/sh\ncase $1 in Username*) echo x-access-token ;; *) echo ${password} ;; esac\n`,
    );
    chmodSync(askpass, 0o755);
    const authorizations: string[] = [];
    const server = createServer((request, response) => {
      authorizations.push(request.headers.authorization ?? "");
      response.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/r.git`;
    const recorder = recordingGit();
    try {
      const remote = { ...makeRemote(), url };
      const { sync } = makeSync(remote, { askpass, runGit: recorder.run });
      const status = await sync.syncNow();

      expect(status.last_error).toMatch(/Authentication failed/);
      expect(status.last_error).not.toContain(password);
      expect(authorizations).toContain(
        `Basic ${Buffer.from(`x-access-token:${password}`).toString("base64")}`,
      );
      expect(JSON.stringify(recorder.calls)).not.toContain(password);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

const offline: GitRunner = (args, options) =>
  args.includes("fetch") ? Promise.reject(new Error("network is down")) : runGit(args, options);

describe("the saved last good data", () => {
  it("is written whole, mode 0600, with its commit", async () => {
    const remote = makeRemote();
    const good = remote.publish();
    const { sync, dataDir } = makeSync(remote);
    await sync.syncNow();

    const file = join(dataDir, LAST_GOOD_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      commit: good,
      payload: { schema_version: 1, note: "a note" },
    });
    expect(readdirSync(dataDir).sort()).toEqual([LAST_GOOD_FILE, "data-repo"]);
  });

  it.each([
    ["a newer schema", { schema_version: 2 }],
    ["a bad shape", { to_do: "many" }],
    ["an oversized file", { note: "x".repeat(21 * 1024 * 1024) }],
  ])("survives %s followed by an offline restart", async (_label, bad) => {
    const remote = makeRemote();
    const good = remote.publish({ note: "good" });
    const first = makeSync(remote);
    await first.sync.syncNow();
    const head = remote.publish(bad);
    await first.sync.syncNow();
    expect(first.sync.status().commit).toBe(good);
    // The copy holds the rejected commit: only the saved file has the good data.
    expect(git(first.copy, "rev-parse", "HEAD")).toBe(head);

    // The real git, with a remote that is not there.
    const next = makeSync(remote, { dataDir: first.dataDir, remoteUrl: "file:///nowhere" });
    const status = await next.sync.syncNow();
    expect(status).toMatchObject({ commit: good, schema: "ok" });
    expect(status.last_error).toMatch(/git exited with/);
    expect(next.sync.summary().note).toBe("good");
    expect(next.sync.item("o__r__7")).toBeDefined();
  });

  it("is served before a slow fetch ends", async () => {
    const remote = makeRemote();
    const good = remote.publish({ note: "cached" });
    const first = makeSync(remote);
    await first.sync.syncNow();

    let reached: () => void = () => undefined;
    const fetching = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let fail: () => void = () => undefined;
    const second = makeSync(remote, {
      dataDir: first.dataDir,
      runGit: (args, options) => {
        if (!args.includes("fetch")) {
          return runGit(args, options);
        }
        reached();
        return new Promise((_resolve, reject) => {
          fail = () => reject(new Error("gave up"));
        });
      },
    });
    const result = second.sync.syncNow();
    await fetching;
    expect(second.sync.status()).toEqual({
      schema: "ok",
      commit: good,
      last_ok_at: null,
      last_error: null,
    });
    expect(second.sync.summary().note).toBe("cached");
    fail();
    expect((await result).last_error).toBe("gave up");
  });

  it("falls back to the copy when there is no saved file", async () => {
    const remote = makeRemote();
    const good = remote.publish();
    const first = makeSync(remote);
    await first.sync.syncNow();
    rmSync(join(first.dataDir, LAST_GOOD_FILE));
    writeFileSync(join(first.copy, "dashboard.json"), "tampered");

    const second = makeSync(remote, { dataDir: first.dataDir, runGit: offline });
    expect(await second.sync.syncNow()).toMatchObject({ commit: good, schema: "ok" });
    expect(second.sync.summary().to_do).toBe(2);
    expect(existsSync(join(first.dataDir, LAST_GOOD_FILE))).toBe(true);
  });

  it.each([
    ["not JSON", () => "{"],
    ["null", () => "null"],
    ["without a commit", () => JSON.stringify({ commit: "HEAD", payload: dashboard() })],
    [
      "from a newer Holt",
      () => JSON.stringify({ commit: "a".repeat(40), payload: dashboard({ schema_version: 2 }) }),
    ],
  ])("is ignored when it is %s", async (_label, content) => {
    const remote = makeRemote();
    const dataDir = makeTempDir();
    writeFileSync(join(dataDir, LAST_GOOD_FILE), content());
    const { sync } = makeSync(remote, { dataDir, runGit: offline });
    expect(await sync.syncNow()).toMatchObject({ commit: null, schema: "missing" });
  });

  it("is not read through a symlink, which a sync replaces", async () => {
    const remote = makeRemote();
    const target = join(makeTempDir(), "target");
    const content = JSON.stringify({ commit: "a".repeat(40), payload: dashboard() });
    writeFileSync(target, content);
    const dataDir = makeTempDir();
    symlinkSync(target, join(dataDir, LAST_GOOD_FILE));
    expect((await makeSync(remote, { dataDir, runGit: offline }).sync.syncNow()).commit).toBeNull();

    remote.publish({ note: "new" });
    await makeSync(remote, { dataDir }).sync.syncNow();
    expect(readFileSync(target, "utf8")).toBe(content);
    expect(statSync(join(dataDir, LAST_GOOD_FILE)).mode & 0o777).toBe(0o600);
  });

  it("is written by a later sync when writing fails", async () => {
    const remote = makeRemote();
    const good = remote.publish();
    const dataDir = makeTempDir();
    // A directory in the way of the rename.
    mkdirSync(join(dataDir, LAST_GOOD_FILE, "in-the-way"), { recursive: true });
    const warn = vi.fn();
    const { sync } = makeSync(remote, { dataDir, logger: { warn } });

    expect(await sync.syncNow()).toMatchObject({ commit: good, last_error: null });
    expect(warn).toHaveBeenCalledWith(
      { reason: expect.any(String) },
      "the last good scout data was not saved",
    );
    expect(existsSync(join(dataDir, `${LAST_GOOD_FILE}.tmp`))).toBe(false);
    rmSync(join(dataDir, LAST_GOOD_FILE), { recursive: true });
    await sync.syncNow();
    expect(JSON.parse(readFileSync(join(dataDir, LAST_GOOD_FILE), "utf8")).commit).toBe(good);
  });
});

describe("a rejected commit", () => {
  it.each([
    ["too new", "schema_too_new", { schema_version: 2 }],
    ["oversized", "invalid", { note: "x".repeat(21 * 1024 * 1024) }],
  ])("is not read again when it is %s", async (_label, schema, bad) => {
    const remote = makeRemote();
    remote.publish(bad);
    let tamper = false;
    const { sync, copy } = makeSync(remote, {
      // A valid file left in the work tree: a second read would accept it.
      runGit: async (args, options) => {
        const output = await runGit(args, options);
        if (tamper && args.includes("clean")) {
          writeFileSync(join(copy, "dashboard.json"), JSON.stringify(dashboard()));
        }
        return output;
      },
    });
    const first = await sync.syncNow();
    expect(first).toMatchObject({ schema, commit: null });
    tamper = true;

    expect(await sync.syncNow()).toEqual(first);
    expect(await sync.syncNow()).toEqual(first);

    const head = remote.publish({ note: "fixed" });
    tamper = false;
    expect(await sync.syncNow()).toMatchObject({ schema: "ok", commit: head });
  });

  // Root can read a file of mode 000, so there is nothing to see as root.
  const asRoot = process.getuid?.() === 0;

  it.skipIf(asRoot)("is read again when the read failed for a passing reason", async () => {
    const remote = makeRemote();
    const head = remote.publish();
    let block = true;
    const { sync, copy } = makeSync(remote, {
      runGit: async (args, options) => {
        const output = await runGit(args, options);
        if (block && args.includes("rev-parse") && args.includes("HEAD")) {
          chmodSync(join(copy, "dashboard.json"), 0o000);
        }
        return output;
      },
    });
    expect((await sync.syncNow()).last_error).toBe("dashboard.json cannot be opened (EACCES)");
    block = false;
    chmodSync(join(copy, "dashboard.json"), 0o600);

    expect(await sync.syncNow()).toMatchObject({ commit: head, last_error: null });
  });
});

describe("git hardening", () => {
  it("has the push URL disabled before a clone reaches the network", async () => {
    const remote = makeRemote();
    remote.publish();
    let staged: string[] = [];
    const { sync, dataDir, copy } = makeSync(remote, {
      runGit: (args, options) => {
        if (args.includes("fetch")) {
          const staging = join(dataDir, "data-repo.new");
          staged = ["pushurl", "url", "tagOpt"].map((key) =>
            git(staging, "config", "--get", `remote.origin.${key}`),
          );
          return Promise.reject(new Error("interrupted"));
        }
        return runGit(args, options);
      },
    });

    expect((await sync.syncNow()).last_error).toBe("interrupted");
    expect(staged).toEqual(["DISABLED", remote.url, "--no-tags"]);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(join(dataDir, "data-repo.new"))).toBe(false);
  });

  it("refuses a tag in place of a missing branch on a fresh clone", async () => {
    const remote = makeRemote();
    remote.publish({ note: "tagged only" });
    git(remote.work, "push", "origin", "HEAD:refs/tags/scout/data");
    git(remote.work, "push", "origin", ":refs/heads/scout/data");
    const { sync, dataDir, copy } = makeSync(remote);

    const status = await sync.syncNow();
    expect(status).toMatchObject({ commit: null, schema: "missing", last_ok_at: null });
    expect(status.last_error).toMatch(/couldn't find remote ref refs\/heads\/scout\/data/);
    expect(sync.summary().note).toBe("");
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(join(dataDir, "data-repo.new"))).toBe(false);
    expect(existsSync(join(dataDir, LAST_GOOD_FILE))).toBe(false);
  });

  it("fetches the branch, not a tag of the same name", async () => {
    const remote = makeRemote();
    const old = remote.publish({ note: "tagged" });
    const recorder = recordingGit();
    const { sync, copy } = makeSync(remote, { runGit: recorder.run });
    await sync.syncNow();
    git(remote.work, "push", "origin", `${old}:refs/tags/scout/data`);
    const head = remote.publish({ note: "branch" });

    expect(await sync.syncNow()).toMatchObject({ commit: head, last_error: null });
    const fetch = recorder.calls.find((call) => call.args.includes("fetch"))!;
    expect(fetch.args).toContain("--no-tags");
    expect(fetch.args.at(-1)).toBe("refs/heads/scout/data");
    expect(git(copy, "tag", "--list")).toBe("");
  });

  it("removes only regular lock files, following no symlink", async () => {
    const remote = makeRemote();
    remote.publish();
    const { sync, copy } = makeSync(remote);
    await sync.syncNow();
    const outside = makeTempDir();
    writeFileSync(join(outside, "other.lock"), "keep");
    const refs = join(copy, ".git", "refs");
    symlinkSync(outside, join(refs, "linked"));
    symlinkSync(join(outside, "other.lock"), join(refs, "file.lock"));
    mkdirSync(join(refs, "directory.lock"));
    writeFileSync(join(refs, "directory.lock", "stale.lock"), "");
    const head = remote.publish({ note: "next" });

    expect(await sync.syncNow()).toMatchObject({ commit: head, last_error: null });
    expect(readFileSync(join(outside, "other.lock"), "utf8")).toBe("keep");
    expect(existsSync(join(refs, "directory.lock"))).toBe(true);
    expect(existsSync(join(refs, "directory.lock", "stale.lock"))).toBe(false);
  });

  it("does not follow a symlinked .git/refs", async () => {
    const remote = makeRemote();
    remote.publish();
    const { sync, copy } = makeSync(remote);
    await sync.syncNow();
    const outside = makeTempDir();
    writeFileSync(join(outside, "other.lock"), "keep");
    rmSync(join(copy, ".git", "refs"), { recursive: true });
    symlinkSync(outside, join(copy, ".git", "refs"));

    await sync.syncNow();
    expect(readFileSync(join(outside, "other.lock"), "utf8")).toBe("keep");
  });

  describe("a copy damaged before the fetch", () => {
    /** Syncs once, then damages HEAD as the next fetch starts, which fails. */
    async function damaged(cloneWorks: boolean) {
      const remote = makeRemote();
      const good = remote.publish();
      let damage = false;
      const recorder = recordingGit();
      const made = makeSync(remote, {
        runGit: (args, options) => {
          if (damage && args.includes("fetch")) {
            if (args.includes(made.copy)) {
              writeFileSync(join(made.copy, ".git", "HEAD"), "garbage");
              return Promise.reject(new Error("fetch failed"));
            }
            if (!cloneWorks) {
              return Promise.reject(new Error("network is down"));
            }
          }
          return recorder.run(args, options);
        },
      });
      await made.sync.syncNow();
      damage = true;
      return { ...made, remote, good, recorder, status: await made.sync.syncNow() };
    }

    it("is replaced by a fresh clone", async () => {
      const { status, good, copy, recorder } = await damaged(true);
      expect(status).toMatchObject({ commit: good, last_error: null, schema: "ok" });
      expect(git(copy, "rev-parse", "HEAD")).toBe(good);
      expect(recorder.commands("init")).toBe(2);
    });

    it("is kept when the clone fails too", async () => {
      const { status, good, copy, dataDir } = await damaged(false);
      expect(status).toMatchObject({ commit: good, last_error: "network is down" });
      expect(readFileSync(join(copy, "dashboard.json"), "utf8")).toContain("a note");
      expect(existsSync(join(dataDir, "data-repo.new"))).toBe(false);
    });
  });

  it("keeps a sound copy when the fetch fails", async () => {
    const remote = makeRemote();
    remote.publish();
    let broken = false;
    const recorder = recordingGit();
    const { sync, copy } = makeSync(remote, {
      runGit: (args, options) =>
        broken && args.includes("fetch")
          ? Promise.reject(new Error("network is down"))
          : recorder.run(args, options),
    });
    await sync.syncNow();
    broken = true;

    expect((await sync.syncNow()).last_error).toBe("network is down");
    expect(recorder.commands("init")).toBe(1);
    expect(existsSync(join(copy, "dashboard.json"))).toBe(true);
  });

  it("keeps an unreadable copy while the remote is unreachable", async () => {
    const remote = makeRemote();
    remote.publish();
    const first = makeSync(remote);
    await first.sync.syncNow();
    writeFileSync(join(first.copy, ".git", "HEAD"), "garbage");

    const second = makeSync(remote, { dataDir: first.dataDir, runGit: offline });
    expect((await second.sync.syncNow()).last_error).toBe("network is down");
    expect(existsSync(join(first.copy, "dashboard.json"))).toBe(true);

    const third = makeSync(remote, { dataDir: first.dataDir });
    expect((await third.sync.syncNow()).last_error).toBeNull();
  });

  it("stops during the check of a copy after a failed fetch", async () => {
    const remote = makeRemote();
    remote.publish();
    let broken = false;
    const made = makeSync(remote, {
      runGit: (args, options) => {
        if (broken && args.includes("fetch")) {
          return Promise.reject(new Error("fetch failed"));
        }
        if (broken && args.includes("--git-dir")) {
          void made.sync.stop();
          return Promise.reject(new Error("git was aborted"));
        }
        return runGit(args, options);
      },
    });
    await made.sync.syncNow();
    broken = true;

    expect((await made.sync.syncNow()).last_error).toBe("sync was stopped");
    expect(existsSync(join(made.copy, ".git"))).toBe(true);
  });
});

describe("replacing the copy", () => {
  it("clones again when the copy cannot be configured, though its commit still reads", async () => {
    const remote = makeRemote();
    remote.publish();
    const recorder = recordingGit();
    const { sync, dataDir, copy } = makeSync(remote, { runGit: recorder.run });
    await sync.syncNow();
    mkdirSync(join(copy, ".git", "config.lock"));
    const head = remote.publish({ note: "healed" });
    expect(git(copy, "rev-parse", "--verify", "HEAD^{commit}")).not.toBe("");

    expect(await sync.syncNow()).toMatchObject({ commit: head, last_error: null });
    expect(recorder.commands("init")).toBe(2);
    expect(existsSync(join(copy, ".git", "config.lock"))).toBe(false);
    expect(readdirSync(dataDir).sort()).toEqual([LAST_GOOD_FILE, "data-repo"]);
  });

  it("clones again after repeated fetch failures that the check cannot see", async () => {
    const remote = makeRemote();
    remote.publish();
    let broken = false;
    const recorder = recordingGit();
    const made = makeSync(remote, {
      runGit: (args, options) =>
        broken && args.includes("fetch") && args.includes(made.copy)
          ? Promise.reject(new Error("pack is corrupt"))
          : recorder.run(args, options),
    });
    await made.sync.syncNow();
    broken = true;
    const head = remote.publish({ note: "healed" });

    for (let failure = 0; failure < 2; failure += 1) {
      expect((await made.sync.syncNow()).last_error).toBe("pack is corrupt");
    }
    expect(recorder.commands("init")).toBe(1);
    expect(await made.sync.syncNow()).toMatchObject({ commit: head, last_error: null });
    expect(recorder.commands("init")).toBe(2);
  });

  it("keeps the copy through a long outage", async () => {
    const remote = makeRemote();
    const good = remote.publish();
    let broken = false;
    const { sync, dataDir, copy } = makeSync(remote, {
      runGit: (args, options) => (broken ? offline : runGit)(args, options),
    });
    await sync.syncNow();
    broken = true;
    for (let failure = 0; failure < 4; failure += 1) {
      expect((await sync.syncNow()).last_error).toBe("network is down");
    }

    expect(git(copy, "rev-parse", "HEAD")).toBe(good);
    expect(readdirSync(dataDir).sort()).toEqual([LAST_GOOD_FILE, "data-repo"]);
  });

  /** A synced data_dir whose copy was moved aside, as a stopped swap leaves it. */
  async function interrupted() {
    const remote = makeRemote();
    const good = remote.publish();
    const first = makeSync(remote);
    await first.sync.syncNow();
    const old = join(first.dataDir, "data-repo.old");
    renameSync(first.copy, old);
    rmSync(join(first.dataDir, LAST_GOOD_FILE));
    return { remote, good, old, ...first };
  }

  it("restores the old copy left by a swap that was cut short", async () => {
    const { remote, good, old, dataDir, copy } = await interrupted();
    const { sync } = makeSync(remote, { dataDir, runGit: offline });
    await sync.loadCached();

    expect(sync.status()).toMatchObject({ commit: good, schema: "ok" });
    expect(existsSync(join(copy, "dashboard.json"))).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  it("restores the old copy at startup even when the saved cache is valid", async () => {
    const remote = makeRemote();
    const good = remote.publish();
    const first = makeSync(remote);
    await first.sync.syncNow();
    const old = join(first.dataDir, "data-repo.old");
    renameSync(first.copy, old);

    const { sync } = makeSync(remote, { dataDir: first.dataDir, runGit: offline });
    await sync.loadCached();

    expect(sync.status()).toMatchObject({ commit: good, schema: "ok" });
    expect(existsSync(join(first.copy, "dashboard.json"))).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  it("does not restore a symlink as the old copy", async () => {
    const { remote, old, dataDir, copy } = await interrupted();
    const target = join(makeTempDir(), "target");
    renameSync(old, target);
    symlinkSync(target, old);
    const { sync } = makeSync(remote, { dataDir, runGit: offline });

    expect(await sync.syncNow()).toMatchObject({ commit: null, last_error: "network is down" });
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(join(target, "dashboard.json"))).toBe(true);
  });

  it("removes a left-over old copy when it swaps in a clone", async () => {
    const remote = makeRemote();
    remote.publish();
    const { sync, dataDir, copy } = makeSync(remote);
    mkdirSync(join(copy, ".git"), { recursive: true });
    mkdirSync(join(dataDir, "data-repo.old", "stale"), { recursive: true });

    expect((await sync.syncNow()).last_error).toBeNull();
    expect(readdirSync(dataDir).sort()).toEqual([LAST_GOOD_FILE, "data-repo"]);
  });

  it("puts the copy back when the clone cannot take its place", async () => {
    const remote = makeRemote();
    const good = remote.publish();
    let sabotage = false;
    const made = makeSync(remote, {
      runGit: async (args, options) => {
        const output = await runGit(args, options);
        // Gone just before the swap, so the second rename fails.
        if (sabotage && args.includes("reset")) {
          rmSync(join(made.dataDir, "data-repo.new"), { recursive: true });
        }
        return output;
      },
    });
    await made.sync.syncNow();
    mkdirSync(join(made.copy, ".git", "config.lock"));
    sabotage = true;

    const status = await made.sync.syncNow();
    expect(status.commit).toBe(good);
    expect(status.last_error).toMatch(/ENOENT.*rename/);
    expect(git(made.copy, "rev-parse", "HEAD")).toBe(good);
    expect(existsSync(join(made.dataDir, "data-repo.old"))).toBe(false);
  });
});

describe("a dashboard that could not be sent on", () => {
  it("is refused when it is not UTF-8", async () => {
    const remote = makeRemote();
    const good = remote.publish();
    const { sync } = makeSync(remote);
    await sync.syncNow();
    const [before, after] = JSON.stringify(dashboard({ note: "@" })).split("@") as [string, string];
    remote.commit({
      "dashboard.json": Buffer.concat([
        Buffer.from(before),
        Buffer.from([0xff, 0xfe]),
        Buffer.from(after),
      ]),
    });

    expect(await sync.syncNow()).toMatchObject({
      schema: "invalid",
      commit: good,
      last_error: "dashboard.json is not valid UTF-8",
    });
    expect(sync.summary().note).toBe("a note");
  });

  it.each([
    ["in the log", { log: { actions: ["@raw"] } }],
    ["in in_flight", { in_flight: [{ deep: "@raw" }] }],
    [
      "in a field only the item route returns",
      { inbox: [{ id: "a", label: "A", items: [{ key: "k", slug: "o__r__1", pr: "@raw" }] }] },
    ],
  ])("is refused when it is nested too deeply %s", async (_label, overrides) => {
    const remote = makeRemote();
    const good = remote.publish({ note: "good" });
    const { sync, dataDir } = makeSync(remote);
    await sync.syncNow();
    const saved = readFileSync(join(dataDir, LAST_GOOD_FILE), "utf8");
    remote.commit({ "dashboard.json": rawDashboard(overrides, nested(100_000)) });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await sync.syncNow()).toMatchObject({
        schema: "invalid",
        commit: good,
        last_error: "dashboard.json is invalid: nested too deeply to serve",
      });
    }
    expect(JSON.parse(JSON.stringify(sync.summary()))).toMatchObject({ note: "good" });
    expect(readFileSync(join(dataDir, LAST_GOOD_FILE), "utf8")).toBe(saved);
  });

  it("is not served from a saved file either", async () => {
    const remote = makeRemote();
    const dataDir = makeTempDir();
    const payload = rawDashboard({ log: { runs: ["@raw"] } }, nested(100_000));
    writeFileSync(
      join(dataDir, LAST_GOOD_FILE),
      `{"commit":"${"a".repeat(40)}","payload":${payload}}`,
    );
    const { sync } = makeSync(remote, { dataDir, runGit: offline });

    expect(await sync.syncNow()).toMatchObject({ commit: null, schema: "missing" });
    expect(() => JSON.stringify(sync.summary())).not.toThrow();
  });

  it("is saved as it was written, so numbers do not grow past the limit", async () => {
    const remote = makeRemote();
    // JSON.stringify would write each 9e20 as 21 digits: past twice the limit.
    const numbers = `[${"9e20,".repeat(2_500_000)}9e20]`;
    const raw = rawDashboard({ log: { runs: "@raw" } }, numbers);
    const head = remote.commit({ "dashboard.json": raw });
    const first = makeSync(remote);
    expect(await first.sync.syncNow()).toMatchObject({ commit: head, last_error: null });

    const saved = readFileSync(join(first.dataDir, LAST_GOOD_FILE), "utf8");
    expect(saved).toBe(`{"commit":"${head}","payload":${raw}}`);
    const next = makeSync(remote, { dataDir: first.dataDir, runGit: offline });
    await next.sync.loadCached();
    expect(next.sync.status()).toMatchObject({ commit: head, schema: "ok" });
    expect(next.sync.summary().log.runs).toHaveLength(2_500_001);
  }, 30_000);

  it("checks a wide dashboard without quadratic growth", async () => {
    async function measure(size: number) {
      const remote = makeRemote();
      const items = Array.from({ length: size }, (_, i) => ({
        key: `o/r#${i + 1}`,
        slug: `o__r__${i + 1}`,
        title: `Item ${i + 1}`,
      }));
      const head = remote.publish({
        inbox: [{ id: "briefings", label: "New briefings", items }],
      });
      const { sync } = makeSync(remote);
      const startedAt = performance.now();
      const status = await sync.syncNow();
      const elapsedMs = performance.now() - startedAt;
      expect(status).toMatchObject({ commit: head, schema: "ok", last_error: null });
      expect(sync.summary().inbox[0]?.items).toHaveLength(size);
      return elapsedMs;
    }
    const small = await measure(5_000);
    const large = await measure(25_000);
    // Five times the input should stay well below quadratic growth (25 times).
    expect(large).toBeLessThan(small * 12);
  }, 30_000);
});

describe("syncAfterCurrent", () => {
  /** Real git, with each fetch held until the test lets it go. */
  function gatedFetches() {
    const waiting: (() => void)[] = [];
    let fetches = 0;
    const run: GitRunner = async (args, options) => {
      if (args.includes("fetch")) {
        fetches += 1;
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
      return runGit(args, options);
    };
    const releaseOne = async () => {
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      waiting.shift()!();
    };
    return { run, releaseOne, fetches: () => fetches };
  }

  it("starts one sync when none is running", async () => {
    const remote = makeRemote();
    const head = remote.publish();
    const recording = recordingGit();
    const { sync } = makeSync(remote, { runGit: recording.run });
    expect(await sync.syncAfterCurrent()).toMatchObject({ commit: head });
    expect(recording.commands("fetch")).toBe(1);
  });

  it("follows a running sync with exactly one more, shared by every caller", async () => {
    const remote = makeRemote();
    remote.publish();
    const gate = gatedFetches();
    const { sync } = makeSync(remote, { runGit: gate.run });
    const first = sync.syncNow();
    const after = sync.syncAfterCurrent();
    const alsoAfter = sync.syncAfterCurrent();
    expect(alsoAfter).toBe(after);
    await gate.releaseOne();
    await first;
    // Published after the first sync fetched.
    const head = remote.publish({ note: "pushed by the run" });
    await gate.releaseOne();
    expect(await after).toMatchObject({ commit: head });
    expect(gate.fetches()).toBe(2);

    // The next call is not handed the follow-up that already ran.
    const again = sync.syncAfterCurrent();
    expect(again).not.toBe(after);
    await gate.releaseOne();
    await again;
    expect(gate.fetches()).toBe(3);
  });

  it("starts no follow-up once stopped", async () => {
    const remote = makeRemote();
    remote.publish();
    const recording = recordingGit();
    const { sync } = makeSync(remote, { runGit: recording.run });
    void sync.syncNow();
    const after = sync.syncAfterCurrent();
    await sync.stop();
    const fetches = recording.commands("fetch");
    await after;
    expect(recording.commands("fetch")).toBe(fetches);
  });
});

describe("pull requests and in-flight items", () => {
  it("knows nothing before a dashboard has been read", () => {
    const { sync } = makeSync(makeRemote());
    expect(sync.pullRequests()).toBeUndefined();
    expect(sync.repoModes("o/r")).toBeUndefined();
    expect(sync.inFlightStatus("o__r__7")).toBeUndefined();
  });

  it("reads open pull requests and submitting items from the in_flight rows", async () => {
    const remote = makeRemote();
    remote.publish(
      dashboard({
        in_flight: [
          { kind: "open_pr", key: "o/r#7", repo: "o/r", number: 12, status: "in_review" },
          { kind: "suggestion", key: "o/r#8", repo: "o/r", number: 8, status: "pr_open" },
          {
            kind: "suggestion",
            key: "o/r#9",
            slug: "o__r__9",
            repo: "o/r",
            number: 9,
            status: "submitting",
          },
          { kind: "open_pr", repo: "o/r", status: "in_review" },
          "not a row",
        ].filter((row) => typeof row === "object"),
        contributions: {
          prs: [{ repo: "a/b", number: 1, status: "merged", branch: "fix/1" }, { repo: "a/b" }],
        },
      }),
    );
    const { sync } = makeSync(remote);
    await sync.syncNow();
    // Read, and nothing is said of this repository.
    expect(sync.repoModes("no/where")).toEqual([]);
    expect(sync.pullRequests()).toEqual([
      { repo: "a/b", number: 1, status: "merged", branch: "fix/1" },
      { repo: "o/r", number: 12, status: "open", branch: null, key: "o/r#7" },
      { repo: "o/r", number: 8, status: "open", branch: null, key: "o/r#8" },
    ]);
    expect(sync.inFlightStatus("o__r__9")).toBe("submitting");
    expect(sync.inFlightStatus("o__r__7")).toBeUndefined();
  });
});
