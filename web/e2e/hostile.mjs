/**
 * Backend answers full of hostile Markdown, as a stranger's issue could put it
 * into the scout's data. Served to a browser that carries the cookie
 * `holt_fixture=hostile`; every field starts with a marker the tests look for,
 * so a field that is not shown at all cannot pass as safe.
 */
export const HOSTILE_SESSION = "holt-0123abcd";
const KEY = "owner/repo#7";
const SLUG = "owner__repo__7";

/** Markup and links that would run something if any of them were rendered. */
export const PAYLOAD = [
  "<script>window.__xss = 'script'</script>",
  `<img src="x" onerror="window.__xss = 'img'">`,
  `<svg onload="window.__xss = 'svg'"><script>window.__xss = 'svg-script'</script></svg>`,
  `<iframe src="javascript:window.__xss='iframe'"></iframe>`,
  `<a href="javascript:window.__xss='anchor'">raw anchor</a>`,
  `<form action="https://evil.example/post"><button formaction="javascript:alert(1)">b</button></form>`,
  `<body onload="window.__xss = 'body'">`,
  "[script link](javascript:window.__xss='link')",
  "[mixed case](JaVaScRiPt:window.__xss='mixed')",
  "[encoded](&#106;avascript:window.__xss='entity')",
  "[data link](data:text/html,<script>parent.__xss='data'</script>)",
  "[protocol relative](//evil.example/x)",
  "<javascript:window.__xss='autolink'>",
  "[reference][r]",
  "![remote image](https://evil.example/pixel.png)",
  "",
  "[r]: javascript:window.__xss='reference'",
].join("\n\n");

const hostile = (marker) => `MARK-${marker}\n\n${PAYLOAD}`;
const BAD_URL = "javascript:window.__xss='url'";

const briefing = (place) => ({
  mode: "draft",
  summary: hostile(`${place}-summary`),
  why: hostile(`${place}-why`),
  walkthrough: hostile(`${place}-walkthrough`),
  plan_steps: [hostile(`${place}-step`)],
  risks: [hostile(`${place}-risk`)],
});

const item = (place) => ({
  key: KEY,
  slug: SLUG,
  status: "ready",
  title: `MARK-${place}-title <img src=x onerror="window.__xss='title'">`,
  url: BAD_URL,
  html_url: BAD_URL,
  briefing: briefing(place),
});

const sync = {
  last_ok_at: "2026-12-03T00:00:00Z",
  last_error: null,
  commit: "abc123",
  schema: "ok",
};

const session = {
  id: HOSTILE_SESSION,
  key: KEY,
  slug: SLUG,
  repo: "owner/repo",
  mode: "draft",
  provider: "agent-cli",
  title: null,
  tmux_name: HOSTILE_SESSION,
  status: "running",
  started_at: "2026-12-03T00:00:00Z",
  agent_started_at: "2026-12-03T00:00:00Z",
  ended_at: null,
  exit_code: null,
  end_reason: null,
  started_by: "owner:phone",
  unattended_since: null,
  own_changed: false,
  own_changed_at: null,
  own_banner: null,
  viewers: 1,
};

const pull = {
  key: "owner/repo#12",
  repo: "owner/repo",
  number: 12,
  url: "https://github.com/owner/repo/pull/12",
  title: `MARK-pull-title <img src=x onerror="window.__xss='pull'">`,
  item_key: null,
  state: "open",
  finished_at: null,
  turn: "you",
  reason: "@stranger wrote to you.",
  since: "2026-12-03T00:00:00Z",
  checked_at: "2026-12-03T00:00:00Z",
  problem: null,
  can_settle: true,
  chats: [HOSTILE_SESSION],
};
const PULL_PATH = `MARK-pull-path ${PAYLOAD}.js`;
const pullMessage = (id, code = null) => ({
  id,
  kind: code === null ? "comment" : "line",
  by: "stranger",
  avatar: null,
  role: "contributor",
  reactions: [{ kind: "heart", count: 1 }],
  who: "person",
  at: "2026-12-03T00:00:00Z",
  body: hostile(id),
  cut: false,
  url: "https://github.com/owner/repo/pull/12#issuecomment-1",
  verdict: null,
  code: code === null ? null : { path: PULL_PATH, side: "new", thread: id, state: "open", ...code },
});
const pullHunk = `@@ -0,0 +1 @@\n+MARK-pull-code ${PAYLOAD.replaceAll("\n", " ")}`;

const hostileLine = (marker) => `MARK-${marker} ${PAYLOAD.replaceAll("\n", " ")}`;
const labels = [{ name: hostileLine("label"), color: "d73a4a" }];
const about = {
  description: pullMessage("pull-description"),
  updated_at: "2026-12-03T00:00:00Z",
  draft: false,
  base: hostileLine("pull-base"),
  head: hostileLine("pull-head"),
  labels,
  reviewers: [{ login: "stranger", avatar: null, state: "changes" }],
  checks: [{ name: hostileLine("pull-check"), state: "failed", url: null }],
  commits: 1,
  changed_files: 1,
  added: 1,
  removed: 0,
};
const issue = {
  key: KEY,
  url: "https://github.com/owner/repo/issues/7",
  title: hostileLine("issue-title"),
  state: "open",
  closed_as: null,
  updated_at: "2026-12-03T00:00:00Z",
  labels,
  assignees: [{ login: "stranger", avatar: null }],
  messages: [pullMessage("issue-text"), pullMessage("issue-comment")],
  messages_cut: false,
  read_at: "2026-12-03T00:00:00Z",
  is_pull: false,
};

export const TRANSCRIPT = `MARK-transcript ${PAYLOAD}`;

export const hostileBodies = {
  "/api/scout": {
    generated_at: "2026-12-03T00:00:00Z",
    to_do: 2,
    note: hostile("note"),
    login: "owner",
    submit_url: "https://example.com",
    inbox: [
      {
        id: "waiting",
        label: "Waiting",
        items: [
          {
            ...item("waiting"),
            key: "owner/repo#8",
            slug: "owner__repo__8",
            since: "2026-12-01T00:00:00Z",
            comments: [{ author: "stranger", body: hostile("comment") }],
          },
        ],
      },
      { id: "ready", label: "Ready", items: [item("ready")] },
    ],
    in_flight: [],
    limits: { featured: 3, summary: 200 },
    portfolio: { merged_prs: 0, open_prs: 0, projects_with_merged_pr: 0, total_projects: 0 },
    log: { actions: [], runs: [] },
    sync,
  },
  [`/api/scout/item/${SLUG}`]: { item: item("work"), sync },
  "/api/scout/item/owner__repo__8": {
    item: {
      ...item("waiting"),
      key: "owner/repo#8",
      slug: "owner__repo__8",
      comments: [{ author: "stranger", body: hostile("comment") }],
    },
    sync,
  },
  "/api/scout/pulls": { available: true, pulls: [pull] },
  "/api/scout/issues/owner/repo/7": issue,
  "/api/scout/pulls/owner/repo/12": {
    pull,
    followed: true,
    commit: "a".repeat(40),
    about,
    messages: [
      pullMessage("pull-comment"),
      pullMessage("pull-line", { line: 1, hunk: pullHunk }),
      pullMessage("pull-gone", { line: null, state: "outdated", hunk: pullHunk }),
    ],
    messages_cut: false,
    files: [{ path: PULL_PATH, old_path: null, added: 1, removed: 0, patch: pullHunk }],
    files_cut: false,
    open: ["pull-comment", "pull-line"],
    chat: {
      material: hostile("pull-material"),
      fix: { title: "Fix #12", message: "Fix it." },
      reply: null,
      reply_note: "You send it.",
      checks: [{ name: hostileLine("pull-check"), title: "Fix #12", message: "Fix it." }],
    },
  },
  "/api/sessions": { max_sessions: 2, providers: [], sessions: [session] },
  [`/api/sessions/${HOSTILE_SESSION}`]: { session },
  [`/api/sessions/${HOSTILE_SESSION}/approvals`]: { approvals: [] },
  "/api/history": {
    entries: [
      {
        id: 1,
        session_id: HOSTILE_SESSION,
        title: null,
        key: KEY,
        repo: "owner/repo",
        mode: "draft",
        provider: "agent-cli",
        started_at: "2026-12-03T00:00:00Z",
        ended_at: "2026-12-03T01:00:00Z",
        exit_code: 0,
        duration_seconds: 3600,
        outcome_note: `MARK-outcome <script>window.__xss='outcome'</script>`,
        transcript_available: true,
        created_at: "2026-12-03T01:00:00Z",
      },
    ],
  },
  "/api/history/1/transcript": { transcript: TRANSCRIPT },
};
