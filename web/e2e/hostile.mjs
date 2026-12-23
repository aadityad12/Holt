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
