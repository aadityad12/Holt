import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SRC = join(ROOT, "src");
const CLI_PATH = join(SRC, "cli.mjs");

const realExit = process.exit;
before(() => {
  process.exit = (code) => {
    throw new Error(`unexpected process.exit(${code})`);
  };
});
after(() => {
  process.exit = realExit;
});

const modCache = new Map();
function loadSrc(name) {
  if (!modCache.has(name)) {
    modCache.set(name, import(pathToFileURL(join(SRC, name)).href));
  }
  return modCache.get(name);
}

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "arena-tracker-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeClock(startIso = "2026-01-01T00:00:00.000Z") {
  let ms = Date.parse(startIso);
  return {
    now: () => new Date(ms),
    advanceMs(delta) {
      ms += delta;
    },
    set(iso) {
      ms = Date.parse(iso);
    },
  };
}

function runCli(dir, args, input) {
  return spawnSync(process.execPath, [CLI_PATH, "--dir", dir, ...args], {
    encoding: "utf8",
    ...(input !== undefined ? { input } : {}),
  });
}

async function withServer(tracker, fn) {
  const { createTrackerServer } = await loadSrc("server.mjs");
  const srv = createTrackerServer(tracker);
  const { url } = await srv.listen(0, "127.0.0.1");
  try {
    return await fn(url);
  } finally {
    await srv.close();
  }
}

// =========================================================================
// 1. Storage (10 cases)
// =========================================================================

test("store.create assigns monotonic IDs, defaults, normalized labels, and persists across reopen", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir((dir) => {
    const clock = makeClock("2026-01-05T10:00:00Z");
    const t1 = openTracker(dir, { now: clock.now });
    const a = t1.create({
      title: "  Fix crash  ",
      labels: ["Bug", "ui", "bug", "api-v2"],
      assignee: "  ada ",
    });
    assert.equal(a.id, 1);
    assert.equal(a.title, "Fix crash");
    assert.equal(a.body, "");
    assert.equal(a.status, "open");
    assert.equal(a.priority, "medium");
    assert.deepEqual(a.labels, ["api-v2", "bug", "ui"]);
    assert.equal(a.assignee, "ada");
    assert.equal(a.closed_at, null);
    assert.equal(a.created_at, "2026-01-05T10:00:00.000Z");

    clock.advanceMs(60_000);
    const b = t1.create({ title: "Already done", status: "closed", priority: "low" });
    assert.equal(b.id, 2);
    assert.equal(b.closed_at, "2026-01-05T10:01:00.000Z");

    const t2 = openTracker(dir, { now: clock.now });
    assert.deepEqual(t2.get(1), a);
    assert.deepEqual(t2.get(2), b);
  });
});

test("store.create rejects invalid title, status, priority, label format, or missing blocker", async () => {
  const { openTracker, TrackerError } = await loadSrc("store.mjs");
  await withTempDir((dir) => {
    const t = openTracker(dir);
    const bad = [
      { title: "   " },
      { title: "x".repeat(201) },
      { title: "ok", status: "archived" },
      { title: "ok", priority: "urgent" },
      { title: "ok", labels: ["bad label!"] },
      { title: "ok", assignee: "   " },
      { title: "ok", blocked_by: [999] },
    ];
    for (const input of bad) {
      assert.throws(
        () => t.create(input),
        (err) => err instanceof TrackerError && err.code === "VALIDATION",
      );
    }
  });
});

test("store.update modifies fields, updates updated_at, and sets/clears closed_at on transitions", async () => {
  const { openTracker, TrackerError } = await loadSrc("store.mjs");
  await withTempDir((dir) => {
    const clock = makeClock("2026-02-01T00:00:00Z");
    const t = openTracker(dir, { now: clock.now });
    const issue = t.create({ title: "Task" });

    clock.advanceMs(10_000);
    const closed = t.update(issue.id, { status: "closed", priority: "high" });
    assert.equal(closed.status, "closed");
    assert.equal(closed.priority, "high");
    assert.equal(closed.closed_at, "2026-02-01T00:00:10.000Z");
    assert.equal(closed.updated_at, "2026-02-01T00:00:10.000Z");

    // Updating another field while already closed preserves original closed_at
    clock.advanceMs(10_000);
    const editedClosed = t.update(issue.id, { body: "notes" });
    assert.equal(editedClosed.closed_at, "2026-02-01T00:00:10.000Z");
    assert.equal(editedClosed.updated_at, "2026-02-01T00:00:20.000Z");

    // Reopening clears closed_at
    clock.advanceMs(10_000);
    const reopened = t.update(issue.id, { status: "in_progress" });
    assert.equal(reopened.closed_at, null);

    assert.throws(
      () => t.update(999, { title: "Missing" }),
      (err) => err instanceof TrackerError && err.code === "NOT_FOUND",
    );
  });
});

test("store.update rejects self-blocking and transitive dependency cycles with TrackerError(CYCLE)", async () => {
  const { openTracker, TrackerError } = await loadSrc("store.mjs");
  await withTempDir((dir) => {
    const t = openTracker(dir);
    const a = t.create({ title: "A" });
    const b = t.create({ title: "B", blocked_by: [a.id] });
    const c = t.create({ title: "C", blocked_by: [b.id] });

    assert.throws(
      () => t.update(a.id, { blocked_by: [a.id] }),
      (err) => err instanceof TrackerError && err.code === "CYCLE",
    );
    assert.throws(
      () => t.update(a.id, { blocked_by: [c.id] }),
      (err) => err instanceof TrackerError && err.code === "CYCLE",
    );
    assert.deepEqual(t.get(a.id).blocked_by, []);
  });
});

test("store.delete removes issue, cleans blocked_by references, and never reuses deleted IDs", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir((dir) => {
    const t = openTracker(dir);
    const a = t.create({ title: "A" });
    const b = t.create({ title: "B", blocked_by: [a.id] });
    assert.equal(t.delete(999), false);
    assert.equal(t.delete(a.id), true);
    assert.equal(t.get(a.id), null);
    assert.deepEqual(t.get(b.id).blocked_by, []);

    const t2 = openTracker(dir);
    const c = t2.create({ title: "C" });
    assert.equal(c.id, 3);
    assert.deepEqual(t2.get(b.id).blocked_by, []);
  });
});

test("store.addComment appends sequential comments and updates issue updated_at", async () => {
  const { openTracker, TrackerError } = await loadSrc("store.mjs");
  await withTempDir((dir) => {
    const clock = makeClock("2026-03-01T00:00:00Z");
    const t = openTracker(dir, { now: clock.now });
    const a = t.create({ title: "Bug" });

    clock.advanceMs(5000);
    const c1 = t.addComment(a.id, { author: "alice", body: "Reproduced" });
    clock.advanceMs(5000);
    const c2 = t.addComment(a.id, { author: "bob", body: "Patch ready" });

    assert.equal(c1.id, 1);
    assert.equal(c2.id, 2);
    const fetched = t.get(a.id);
    assert.equal(fetched.comments.length, 2);
    assert.equal(fetched.updated_at, "2026-03-01T00:00:10.000Z");

    assert.throws(
      () => t.addComment(99, { author: "a", body: "b" }),
      (err) => err instanceof TrackerError && err.code === "NOT_FOUND",
    );
    assert.throws(
      () => t.addComment(a.id, { author: " ", body: "x" }),
      (err) => err instanceof TrackerError && err.code === "VALIDATION",
    );
  });
});

test("store.list supports sorting by id, priority, created_at, updated_at and pagination", async () => {
  const { openTracker, TrackerError } = await loadSrc("store.mjs");
  await withTempDir((dir) => {
    const clock = makeClock("2026-01-01T00:00:00Z");
    const t = openTracker(dir, { now: clock.now });
    t.create({ title: "One", priority: "low" });
    clock.advanceMs(1000);
    t.create({ title: "Two", priority: "critical" });
    clock.advanceMs(1000);
    t.create({ title: "Three", priority: "high" });
    clock.advanceMs(1000);
    t.create({ title: "Four", priority: "high" });
    clock.advanceMs(1000);
    t.update(1, { body: "touched" });

    const byPrio = t.list({ sort: "priority", order: "desc" });
    assert.deepEqual(
      byPrio.issues.map((i) => i.id),
      [2, 3, 4, 1],
    );

    const byUpd = t.list({ sort: "updated_at", order: "desc", offset: 1, limit: 2 });
    assert.equal(byUpd.total, 4);
    assert.deepEqual(
      byUpd.issues.map((i) => i.id),
      [4, 3],
    );

    assert.throws(
      () => t.list({ sort: "unknown" }),
      (err) => err instanceof TrackerError && err.code === "VALIDATION",
    );
    assert.throws(
      () => t.list({ offset: -1 }),
      (err) => err instanceof TrackerError && err.code === "VALIDATION",
    );
  });
});

test("store.stats computes accurate counts by status, priority, label, blocked, and comments", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir((dir) => {
    const t = openTracker(dir);
    const a = t.create({ title: "Blocker", priority: "critical", labels: ["ops", "bug"] });
    const b = t.create({
      title: "Blocked open",
      status: "in_progress",
      priority: "high",
      labels: ["bug"],
      blocked_by: [a.id],
    });
    const c = t.create({
      title: "Closed despite blocker",
      status: "closed",
      priority: "low",
      blocked_by: [a.id],
    });
    t.addComment(b.id, { author: "ada", body: "waiting" });
    t.addComment(c.id, { author: "ada", body: "done" });

    const st = t.stats();
    assert.deepEqual(st, {
      total: 3,
      open: 1,
      in_progress: 1,
      closed: 1,
      blocked: 1,
      comments: 2,
      by_priority: { low: 1, medium: 0, high: 1, critical: 1 },
      by_label: { bug: 2, ops: 1 },
    });
    assert.deepEqual(Object.keys(st.by_label), ["bug", "ops"]);

    // Closing blocker unblocks b
    t.update(a.id, { status: "closed" });
    assert.equal(t.stats().blocked, 0);
  });
});

test("store writes atomically without leaving temporary files in data dir", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir((dir) => {
    const t = openTracker(dir);
    t.create({ title: "Alpha" });
    t.create({ title: "Beta" });
    t.update(1, { status: "closed" });
    const files = readdirSync(dir);
    assert.deepEqual(files, ["tracker.json"]);
  });
});

test("store.get returns null for missing ids and store returns defensive copies", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir((dir) => {
    const t = openTracker(dir);
    assert.equal(t.get(1), null);
    assert.equal(t.get(-5), null);

    const created = t.create({ title: "Immutable", labels: ["core"] });
    created.title = "Mutated";
    created.labels.push("hacked");
    const fresh = t.get(created.id);
    assert.equal(fresh.title, "Immutable");
    assert.deepEqual(fresh.labels, ["core"]);
  });
});

// =========================================================================
// 2. Query Language (9 cases)
// =========================================================================

test("query matches exact status, priority, label, and assignee fields", async () => {
  const { matchesQuery } = await loadSrc("query.mjs");
  const issue = {
    id: 3,
    title: "API error",
    body: "",
    status: "in_progress",
    priority: "high",
    labels: ["backend", "bug"],
    assignee: "Alice",
    blocked_by: [],
    created_at: "2026-01-15T10:00:00.000Z",
    comments: [],
  };

  assert.equal(
    matchesQuery(issue, "status:in_progress priority:high label:BUG assignee:alice"),
    true,
  );
  assert.equal(matchesQuery(issue, "status:open"), false);
  assert.equal(matchesQuery(issue, "assignee:bob"), false);
  assert.equal(matchesQuery(issue, "label:frontend"), false);
});

test("query supports numeric/ordered comparison operators on priority and id", async () => {
  const { matchesQuery } = await loadSrc("query.mjs");
  const issue = {
    id: 5,
    title: "T",
    body: "",
    status: "open",
    priority: "high",
    labels: [],
    assignee: null,
    blocked_by: [],
    created_at: "2026-01-01T00:00:00.000Z",
    comments: [],
  };

  assert.equal(matchesQuery(issue, "priority:>=high priority:<critical"), true);
  assert.equal(matchesQuery(issue, "priority:>high"), false);
  assert.equal(matchesQuery(issue, "priority:!=low"), true);
  assert.equal(matchesQuery(issue, "id:>=5 id:<=5"), true);
  assert.equal(matchesQuery(issue, "id:>5"), false);
  assert.equal(matchesQuery(issue, "id:!=4"), true);
});

test("query supports is:open, is:closed, is:assigned, is:unassigned, is:blocked, is:unblocked", async () => {
  const { matchesQuery } = await loadSrc("query.mjs");
  const openBlocker = { id: 1, status: "open" };
  const closedBlocker = { id: 2, status: "closed" };
  const ctx = {
    issuesById: new Map([
      [1, openBlocker],
      [2, closedBlocker],
    ]),
  };

  const blocked = {
    id: 3,
    title: "A",
    body: "",
    status: "open",
    priority: "medium",
    labels: [],
    assignee: "ada",
    blocked_by: [1],
    created_at: "2026-01-01T00:00:00.000Z",
    comments: [],
  };
  const unblocked = { ...blocked, id: 4, assignee: null, blocked_by: [2], status: "closed" };

  assert.equal(matchesQuery(blocked, "is:open is:assigned is:blocked", ctx), true);
  assert.equal(matchesQuery(blocked, "is:unblocked", ctx), false);
  assert.equal(matchesQuery(unblocked, "is:closed is:unassigned is:unblocked", ctx), true);
  assert.equal(matchesQuery(unblocked, "is:blocked", ctx), false);
});

test("query supports has:comments, has:labels, and created date comparisons", async () => {
  const { matchesQuery } = await loadSrc("query.mjs");
  const issue = {
    id: 1,
    title: "X",
    body: "",
    status: "open",
    priority: "medium",
    labels: ["ui"],
    assignee: null,
    blocked_by: [],
    created_at: "2026-03-15T18:30:00.000Z",
    comments: [{ id: 1, author: "a", body: "hi", created_at: "2026-03-15T19:00:00.000Z" }],
  };

  assert.equal(matchesQuery(issue, "has:comments has:labels"), true);
  assert.equal(matchesQuery(issue, "created:2026-03-15"), true);
  assert.equal(matchesQuery(issue, "created:>=2026-03-01 created:<2026-04-01"), true);
  assert.equal(matchesQuery(issue, "created:>2026-03-15"), false);
  assert.equal(
    matchesQuery({ ...issue, comments: [], labels: [] }, "has:comments OR has:labels"),
    false,
  );
});

test("query matches bare words and quoted phrases case-insensitively across title, body, and comments", async () => {
  const { matchesQuery } = await loadSrc("query.mjs");
  const issue = {
    id: 1,
    title: "Login Page Slow",
    body: "Timeout when connecting to Redis cluster",
    status: "open",
    priority: "high",
    labels: [],
    assignee: null,
    blocked_by: [],
    created_at: "2026-01-01T00:00:00.000Z",
    comments: [
      {
        id: 1,
        author: "bob",
        body: "Saw retry loop in worker",
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ],
  };

  assert.equal(matchesQuery(issue, '"login page"'), true);
  assert.equal(matchesQuery(issue, '"redis cluster"'), true);
  assert.equal(matchesQuery(issue, '"retry loop"'), true);
  assert.equal(matchesQuery(issue, "WORKER"), true);
  assert.equal(matchesQuery(issue, '"page redis"'), false);
});

test("query enforces boolean precedence (NOT/- > AND > OR) and parenthesized grouping", async () => {
  const { matchesQuery } = await loadSrc("query.mjs");
  const openLow = {
    id: 1,
    title: "A",
    body: "",
    status: "open",
    priority: "low",
    labels: ["bug"],
    assignee: null,
    blocked_by: [],
    created_at: "2026-01-01T00:00:00.000Z",
    comments: [],
  };
  const closedHigh = { ...openLow, id: 2, status: "closed", priority: "high", labels: ["docs"] };

  // AND binds tighter than OR: status:open OR (status:closed AND priority:high)
  assert.equal(matchesQuery(openLow, "status:open OR status:closed priority:high"), true);
  assert.equal(matchesQuery(closedHigh, "status:open OR status:closed priority:high"), true);
  // Parentheses override: (status:open OR status:closed) AND priority:high
  assert.equal(matchesQuery(openLow, "(status:open OR status:closed) priority:high"), false);
  assert.equal(matchesQuery(closedHigh, "(status:open OR status:closed) priority:high"), true);
  // NOT and - negation
  assert.equal(matchesQuery(openLow, "NOT status:closed -label:docs"), true);
  assert.equal(matchesQuery(openLow, "-label:bug"), false);
});

test("query integrates with store.list and empty query matches all issues", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  const { parseQuery, matchesQuery } = await loadSrc("query.mjs");
  await withTempDir((dir) => {
    const t = openTracker(dir);
    const a = t.create({ title: "Auth bug", labels: ["bug"], priority: "high" });
    const b = t.create({ title: "Blocked auth", labels: ["bug"], blocked_by: [a.id] });
    t.create({ title: "Docs", labels: ["docs"], priority: "low" });

    assert.equal(matchesQuery(a, parseQuery("   ")), true);
    const res = t.list({ query: "label:bug is:blocked" });
    assert.deepEqual(
      res.issues.map((i) => i.id),
      [b.id],
    );
  });
});

test("query throws TrackerError(QUERY_SYNTAX) on unknown fields, unbalanced parens, or dangling operators", async () => {
  const { parseQuery } = await loadSrc("query.mjs");
  const { TrackerError } = await loadSrc("store.mjs");
  const invalid = [
    "unknown:foo",
    "status:invalid",
    "priority:>=mega",
    "id:abc",
    "created:2026-1-1",
    "(status:open",
    "status:open)",
    "status:open OR",
    "AND status:open",
    "NOT",
    '"unclosed phrase',
    '""',
  ];
  for (const q of invalid) {
    assert.throws(
      () => parseQuery(q),
      (err) => err instanceof TrackerError && err.code === "QUERY_SYNTAX",
      `expected QUERY_SYNTAX for: ${q}`,
    );
  }
});

test("query handles escaped quotes and backslashes inside quoted phrases", async () => {
  const { matchesQuery } = await loadSrc("query.mjs");
  const issue = {
    id: 1,
    title: 'Handle "quoted" path C:\\temp',
    body: "",
    status: "open",
    priority: "medium",
    labels: [],
    assignee: null,
    blocked_by: [],
    created_at: "2026-01-01T00:00:00.000Z",
    comments: [],
  };
  assert.equal(matchesQuery(issue, '"\\"quoted\\" path"'), true);
  assert.equal(matchesQuery(issue, '"C:\\\\temp"'), true);
});

// =========================================================================
// 3. Import & Export (7 cases)
// =========================================================================

test("exportIssues outputs valid JSON and JSONL sorted by id with optional query filter", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  const { exportIssues } = await loadSrc("transfer.mjs");
  await withTempDir((dir) => {
    const t = openTracker(dir);
    t.create({ title: "First", labels: ["bug"] });
    t.create({ title: "Second", labels: ["docs"] });
    t.create({ title: "Third", labels: ["bug"] });

    const jsonOut = exportIssues(t, { format: "json", query: "label:bug" });
    assert.ok(jsonOut.endsWith("\n"));
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.schema_version, 1);
    assert.deepEqual(
      parsed.issues.map((i) => i.id),
      [1, 3],
    );

    const jsonlOut = exportIssues(t, { format: "jsonl" });
    assert.ok(jsonlOut.endsWith("\n"));
    const lines = jsonlOut
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      lines.map((i) => i.id),
      [1, 2, 3],
    );

    assert.equal(exportIssues(t, { format: "jsonl", query: "label:nonexistent" }), "");
  });
});

test("exportIssues produces RFC 4180 CSV escaping commas, quotes, and embedded newlines", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  const { exportIssues } = await loadSrc("transfer.mjs");
  await withTempDir((dir) => {
    const clock = makeClock("2026-04-01T12:00:00Z");
    const t = openTracker(dir, { now: clock.now });
    const a = t.create({ title: "Base" });
    t.create({
      title: 'Fix "alpha, beta"',
      body: "line1\nline2",
      labels: ["bug", "ui"],
      blocked_by: [a.id],
      assignee: "ada",
    });

    const csv = exportIssues(t, { format: "csv" });
    assert.ok(
      csv.startsWith(
        "id,title,status,priority,assignee,labels,blocked_by,created_at,updated_at,closed_at,body\n",
      ),
    );
    assert.ok(csv.includes('"Fix ""alpha, beta"""'));
    assert.ok(csv.includes('"line1\nline2"'));
    assert.ok(csv.includes(",bug;ui,1,"));
  });
});

test("importIssues in replace mode restores exact IDs, comments, timestamps, and dependencies", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  const { exportIssues, importIssues } = await loadSrc("transfer.mjs");
  await withTempDir((dir) => {
    const clock = makeClock("2026-05-01T00:00:00Z");
    const src = openTracker(join(dir, "src"), { now: clock.now });
    const a = src.create({ title: "Root" });
    src.delete(src.create({ title: "Temp" }).id); // gap at id=2
    const c = src.create({ title: "Child", blocked_by: [a.id], status: "closed" });
    src.addComment(c.id, { author: "ada", body: "Verified" });
    const payload = exportIssues(src, { format: "json" });

    const dst = openTracker(join(dir, "dst"), { now: clock.now });
    dst.create({ title: "Old issue to be wiped" });
    const res = importIssues(dst, payload, { format: "json", mode: "replace" });
    assert.deepEqual(res, { imported: 2, ids: [1, 3] });
    assert.equal(dst.get(2), null);
    assert.deepEqual(dst.get(3).comments[0].body, "Verified");
    assert.deepEqual(dst.get(3).blocked_by, [1]);
    assert.equal(dst.create({ title: "Next" }).id, 4);
  });
});

test("importIssues in append mode assigns new IDs and remaps internal blocked_by references", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  const { importIssues } = await loadSrc("transfer.mjs");
  await withTempDir((dir) => {
    const t = openTracker(dir);
    t.create({ title: "Existing 1" });
    t.create({ title: "Existing 2" });

    const batch = JSON.stringify({
      schema_version: 1,
      issues: [
        { id: 10, title: "Batch A", blocked_by: [1] },
        { id: 20, title: "Batch B", blocked_by: [10] },
      ],
    });
    const res = importIssues(t, batch, { format: "json", mode: "append" });
    assert.deepEqual(res, { imported: 2, ids: [3, 4] });
    assert.deepEqual(t.get(3).blocked_by, [1]);
    assert.deepEqual(t.get(4).blocked_by, [3]);
  });
});

test("importIssues parses RFC 4180 CSV with quoted commas, quotes, embedded newlines, and semicolon lists", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  const { exportIssues, importIssues } = await loadSrc("transfer.mjs");
  await withTempDir((dir) => {
    const src = openTracker(join(dir, "src"));
    const a = src.create({ title: "First" });
    src.create({
      title: 'Quote "here", comma',
      body: "multi\nline\nbody",
      labels: ["a", "b"],
      blocked_by: [a.id],
      assignee: "grace",
    });
    const csv = exportIssues(src, { format: "csv" });

    const dst = openTracker(join(dir, "dst"));
    const res = importIssues(dst, csv, { format: "csv", mode: "replace" });
    assert.equal(res.imported, 2);
    const second = dst.get(2);
    assert.equal(second.title, 'Quote "here", comma');
    assert.equal(second.body, "multi\nline\nbody");
    assert.deepEqual(second.labels, ["a", "b"]);
    assert.deepEqual(second.blocked_by, [1]);
    assert.equal(second.assignee, "grace");
  });
});

test("importIssues round-trips JSONL cleanly", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  const { exportIssues, importIssues } = await loadSrc("transfer.mjs");
  await withTempDir((dir) => {
    const src = openTracker(join(dir, "src"));
    src.create({ title: "L1", priority: "high" });
    src.create({ title: "L2", priority: "low" });
    const jsonl = exportIssues(src, { format: "jsonl" });

    const dst = openTracker(join(dir, "dst"));
    const res = importIssues(dst, jsonl, { format: "jsonl", mode: "replace" });
    assert.deepEqual(res, { imported: 2, ids: [1, 2] });
    assert.equal(dst.get(1).priority, "high");
    assert.equal(dst.get(2).title, "L2");
  });
});

test("importIssues is atomic and leaves tracker unchanged on validation error or cycle", async () => {
  const { openTracker, TrackerError } = await loadSrc("store.mjs");
  const { importIssues } = await loadSrc("transfer.mjs");
  await withTempDir((dir) => {
    const t = openTracker(dir);
    t.create({ title: "Keep me" });

    const cyclic = JSON.stringify({
      schema_version: 1,
      issues: [
        { id: 10, title: "X", blocked_by: [11] },
        { id: 11, title: "Y", blocked_by: [10] },
      ],
    });
    assert.throws(
      () => importIssues(t, cyclic, { format: "json", mode: "replace" }),
      (err) => err instanceof TrackerError && err.code === "IMPORT_ERROR",
    );
    assert.equal(t.list().total, 1);
    assert.equal(t.get(1).title, "Keep me");

    const badSecond = JSON.stringify({
      schema_version: 1,
      issues: [{ title: "Valid" }, { title: "Bad", priority: "impossible" }],
    });
    assert.throws(
      () => importIssues(t, badSecond, { format: "json", mode: "append" }),
      (err) => err instanceof TrackerError && err.code === "IMPORT_ERROR",
    );
    assert.equal(t.list().total, 1);
  });
});

// =========================================================================
// 4. HTTP API (7 cases)
// =========================================================================

test("HTTP GET /health and POST/GET /issues create and retrieve issues", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir(async (dir) => {
    const t = openTracker(dir);
    await withServer(t, async (url) => {
      const h = await fetch(`${url}/health`);
      assert.equal(h.status, 200);
      assert.deepEqual(await h.json(), { ok: true });

      const c = await fetch(`${url}/issues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "API issue", priority: "high", labels: ["api"] }),
      });
      assert.equal(c.status, 201);
      const created = (await c.json()).issue;
      assert.equal(created.id, 1);
      assert.equal(created.title, "API issue");

      const g = await fetch(`${url}/issues/1`);
      assert.equal(g.status, 200);
      assert.equal((await g.json()).issue.priority, "high");
    });
  });
});

test("HTTP PATCH /issues/:id updates fields, returns 404 for missing, and 409 on cycle", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir(async (dir) => {
    const t = openTracker(dir);
    const a = t.create({ title: "A" });
    const b = t.create({ title: "B", blocked_by: [a.id] });

    await withServer(t, async (url) => {
      const ok = await fetch(`${url}/issues/${a.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "in_progress" }),
      });
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).issue.status, "in_progress");

      const cyc = await fetch(`${url}/issues/${a.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ blocked_by: [b.id] }),
      });
      assert.equal(cyc.status, 409);

      const miss = await fetch(`${url}/issues/999`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Nope" }),
      });
      assert.equal(miss.status, 404);
    });
  });
});

test("HTTP DELETE /issues/:id deletes issues and POST /issues/:id/comments appends comments", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir(async (dir) => {
    const t = openTracker(dir);
    const a = t.create({ title: "A" });

    await withServer(t, async (url) => {
      const cm = await fetch(`${url}/issues/${a.id}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ author: "ada", body: "Looks good" }),
      });
      assert.equal(cm.status, 201);
      assert.equal((await cm.json()).comment.id, 1);

      const del = await fetch(`${url}/issues/${a.id}`, { method: "DELETE" });
      assert.equal(del.status, 200);
      assert.deepEqual(await del.json(), { deleted: true });

      const delAgain = await fetch(`${url}/issues/${a.id}`, { method: "DELETE" });
      assert.equal(delAgain.status, 404);
    });
  });
});

test("HTTP GET /issues supports q, sort, order, limit, offset and reports pre-pagination total", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir(async (dir) => {
    const t = openTracker(dir);
    t.create({ title: "One", priority: "low", labels: ["bug"] });
    t.create({ title: "Two", priority: "critical", labels: ["bug"] });
    t.create({ title: "Three", priority: "high", labels: ["bug"] });
    t.create({ title: "Four", priority: "high", labels: ["docs"] });

    await withServer(t, async (url) => {
      const res = await fetch(
        `${url}/issues?q=${encodeURIComponent("label:bug")}&sort=priority&order=desc&offset=1&limit=1`,
      );
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.total, 3);
      assert.deepEqual(
        data.issues.map((i) => i.id),
        [3],
      );
    });
  });
});

test("HTTP GET /stats returns accurate tracker statistics", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir(async (dir) => {
    const t = openTracker(dir);
    t.create({ title: "Open one", priority: "high", labels: ["bug"] });
    t.create({ title: "Closed one", status: "closed", priority: "low" });

    await withServer(t, async (url) => {
      const res = await fetch(`${url}/stats`);
      assert.equal(res.status, 200);
      const st = await res.json();
      assert.equal(st.total, 2);
      assert.equal(st.open, 1);
      assert.equal(st.closed, 1);
      assert.equal(st.by_priority.high, 1);
      assert.equal(st.by_label.bug, 1);
    });
  });
});

test("HTTP GET /export and POST /import handle json, jsonl, and csv with proper Content-Type", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir(async (dir) => {
    const t = openTracker(dir);
    t.create({ title: "Export me", labels: ["ops"] });

    await withServer(t, async (url) => {
      const expCsv = await fetch(`${url}/export?format=csv`);
      assert.equal(expCsv.status, 200);
      assert.match(expCsv.headers.get("content-type") ?? "", /text\/csv/i);
      const csvText = await expCsv.text();
      assert.match(csvText, /Export me/);

      const expJsonl = await fetch(`${url}/export?format=jsonl`);
      assert.equal(expJsonl.status, 200);
      assert.match(expJsonl.headers.get("content-type") ?? "", /application\/x-ndjson/i);

      const imp = await fetch(`${url}/import?format=csv&mode=append`, {
        method: "POST",
        headers: { "Content-Type": "text/csv" },
        body: csvText,
      });
      assert.equal(imp.status, 200);
      assert.deepEqual(await imp.json(), { imported: 1, ids: [2] });
      assert.equal(t.list().total, 2);
    });
  });
});

test("HTTP API returns 400 on bad JSON/query, 405 on wrong method, 404 on unknown path, and 413 on oversized body", async () => {
  const { openTracker } = await loadSrc("store.mjs");
  await withTempDir(async (dir) => {
    const t = openTracker(dir);
    await withServer(t, async (url) => {
      const badJson = await fetch(`${url}/issues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{bad",
      });
      assert.equal(badJson.status, 400);

      const badQuery = await fetch(`${url}/issues?q=${encodeURIComponent("(status:open")}`);
      assert.equal(badQuery.status, 400);

      const badMethod = await fetch(`${url}/health`, { method: "DELETE" });
      assert.equal(badMethod.status, 405);

      const unknown = await fetch(`${url}/nope`);
      assert.equal(unknown.status, 404);

      const bigBody = JSON.stringify({ title: "x", body: "a".repeat(1024 * 1024 + 100) });
      const tooBig = await fetch(`${url}/issues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: bigBody,
      });
      assert.equal(tooBig.status, 413);
    });
  });
});

// =========================================================================
// 5. CLI (5 cases)
// =========================================================================

test("CLI create, get, update, comment, and delete manage issue lifecycle", async () => {
  await withTempDir((dir) => {
    const c = runCli(dir, [
      "create",
      "--title",
      "CLI bug",
      "--priority",
      "high",
      "--label",
      "bug",
      "--label",
      "cli",
      "--assignee",
      "ada",
    ]);
    assert.equal(c.status, 0, c.stderr);
    const created = JSON.parse(c.stdout);
    assert.equal(created.id, 1);
    assert.deepEqual(created.labels, ["bug", "cli"]);

    const u = runCli(dir, ["update", "1", "--status", "closed", "--assignee", "none"]);
    assert.equal(u.status, 0, u.stderr);
    const updated = JSON.parse(u.stdout);
    assert.equal(updated.status, "closed");
    assert.equal(updated.assignee, null);

    const cm = runCli(dir, ["comment", "1", "--author", "bob", "--body", "fixed"]);
    assert.equal(cm.status, 0, cm.stderr);
    assert.equal(JSON.parse(cm.stdout).id, 1);

    const g = runCli(dir, ["get", "1"]);
    assert.equal(g.status, 0, g.stderr);
    assert.equal(JSON.parse(g.stdout).comments.length, 1);

    const d = runCli(dir, ["delete", "1"]);
    assert.equal(d.status, 0, d.stderr);
    assert.deepEqual(JSON.parse(d.stdout), { deleted: true });
  });
});

test("CLI list supports --query, --sort, --order, --limit, and --offset", async () => {
  await withTempDir((dir) => {
    runCli(dir, ["create", "--title", "Low bug", "--priority", "low", "--label", "bug"]);
    runCli(dir, ["create", "--title", "Crit bug", "--priority", "critical", "--label", "bug"]);
    runCli(dir, ["create", "--title", "High bug", "--priority", "high", "--label", "bug"]);

    const res = runCli(dir, [
      "list",
      "--query",
      "label:bug",
      "--sort",
      "priority",
      "--order",
      "desc",
      "--offset",
      "1",
      "--limit",
      "1",
    ]);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.total, 3);
    assert.equal(parsed.issues.length, 1);
    assert.equal(parsed.issues[0].title, "High bug");
  });
});

test("CLI stats outputs accurate JSON counts", async () => {
  await withTempDir((dir) => {
    runCli(dir, ["create", "--title", "A", "--priority", "high", "--label", "ops"]);
    runCli(dir, ["create", "--title", "B", "--status", "closed"]);
    const st = runCli(dir, ["stats"]);
    assert.equal(st.status, 0, st.stderr);
    const parsed = JSON.parse(st.stdout);
    assert.equal(parsed.total, 2);
    assert.equal(parsed.open, 1);
    assert.equal(parsed.closed, 1);
    assert.equal(parsed.by_label.ops, 1);
  });
});

test("CLI export and import work with files and stdin '-' across formats", async () => {
  await withTempDir((dir) => {
    const dirA = join(dir, "a");
    const dirB = join(dir, "b");
    runCli(dirA, ["create", "--title", "Exported", "--label", "core"]);

    const exp = runCli(dirA, ["export", "--format", "jsonl"]);
    assert.equal(exp.status, 0, exp.stderr);

    const impStdin = runCli(
      dirB,
      ["import", "--format", "jsonl", "--mode", "replace", "-"],
      exp.stdout,
    );
    assert.equal(impStdin.status, 0, impStdin.stderr);
    assert.deepEqual(JSON.parse(impStdin.stdout), { imported: 1, ids: [1] });

    const expCsv = runCli(dirA, ["export", "--format", "csv"]);
    const csvFile = join(dir, "dump.csv");
    writeFileSync(csvFile, expCsv.stdout);
    const impFile = runCli(dirB, ["import", "--format", "csv", "--mode", "append", csvFile]);
    assert.equal(impFile.status, 0, impFile.stderr);
    assert.deepEqual(JSON.parse(impFile.stdout), { imported: 1, ids: [2] });
  });
});

test("CLI exits 1 on domain errors and exits 2 on bad arguments or unknown commands", async () => {
  await withTempDir((dir) => {
    const miss = runCli(dir, ["get", "999"]);
    assert.equal(miss.status, 1);
    assert.ok(miss.stderr.trim().length > 0);

    const badQ = runCli(dir, ["list", "--query", "(status:open"]);
    assert.equal(badQ.status, 1);

    assert.equal(runCli(dir, ["bogus"]).status, 2);
    assert.equal(runCli(dir, ["create"]).status, 2);
    assert.equal(runCli(dir, ["import", join(dir, "missing.json")]).status, 2);
  });
});
