# Usage and Cost Meter

> **Notice:** API-equivalent estimate at public per-token prices. Not your bill.

Holt meters token usage and estimates API-equivalent USD cost across Claude Code
and Codex CLI sessions. The usage pipeline stores token counts and identifiers only.

## Verified CLI Log Formats (Checked 2026-12-17)

### Claude Code (`2.1.346`)

- **Location:** `~/.claude/projects/<encoded-cwd>/<session-uuid>.jsonl` (and
  optional subagent logs under `<session-uuid>/subagents/*.jsonl`).
- **Directory encoding:** Every character outside `[A-Za-z0-9-]` (including `/`,
  `.`, and `_`) is replaced with `-` (`re.sub(r"[^A-Za-z0-9-]", "-", cwd)`).
- **`--print --output-format=stream-json`:** Persists session JSONL files under
  `~/.claude/projects/` by default unless `--no-session-persistence` is passed.
- **Usage event shape:** Lines with `type == "assistant"` carry
  `message.id`, `message.model`, `message.usage`, and top-level `timestamp`
  (UTC ISO-8601) and `sessionId`:
  - `input_tokens`: uncached input tokens.
  - `cache_read_input_tokens`: cache hit/refresh tokens.
  - `cache_creation_input_tokens`: total cache write tokens, split by
    `cache_creation.ephemeral_5m_input_tokens` and
    `cache_creation.ephemeral_1h_input_tokens`. When `cache_creation` is absent
    or unsplit while `cache_creation_input_tokens > 0`, all cache-write tokens
    are assigned to `cache_write_5m_tokens` and `cache_split_assumed = true`.
  - `output_tokens` and `output_tokens_details.thinking_tokens`: `output_tokens`
    includes `thinking_tokens` on the observed Claude Code CLI (`output_tokens >=
thinking_tokens` in all 1,764 checked lines). The extractor subtracts
    `thinking_tokens` from `output_tokens` (clamped `>= 0`) when included, and
    preserves both if reported separately (`thinking_tokens > output_tokens` or
    `output_tokens_includes_thinking: false`).
  - `service_tier`: normalized against an allowlist (`standard`, `priority`,
    `batch`, `flex`, `scale`, `fast`), defaulting to `standard` when absent and
    `unknown` otherwise. When `usage.speed == "fast"`, `service_tier` is mapped
    to `fast`.
  - `server_tool_use.web_search_requests`: integer search request count.
  - **Deduplication:** Repeated assistant lines with the same `message.id` are
    deduplicated in-chunk by keeping the maximum total generated output
    `(output_tokens + reasoning_tokens)` (with `output_tokens` as tie-breaker),
    and in SQLite (`UNIQUE (provider, dedupe_id)`) by updating only when
    `(excluded.output_tokens + excluded.reasoning_tokens) > (usage_events.output_tokens + usage_events.reasoning_tokens)`
    (or equal sum with `excluded.output_tokens > usage_events.output_tokens`).
  - Synthetic status entries (`message.model == "<synthetic>"`) are ignored.

### Codex CLI (`0.166.0`)

- **Location:** `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`.
- **Session metadata (`type == "session_meta"`):** `payload.id` (rollout ID),
  `payload.cli_version`, `payload.cwd`, and `payload.timestamp`.
- **Model tracking (`type == "turn_context"`):** `payload.model` records the
  active model name (for example `gpt-6.3-astra`, `gpt-6.2-sol`,
  `gpt-6.1-terra`). The extractor tracks the latest seen model per rollout file
  inside the agent-side cursor state across incremental polls.
- **Usage event shape (`type == "event_msg"`, `payload.type == "token_count"`):**
  - `payload.info.total_token_usage` holds cumulative session counters:
    `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`,
    `output_tokens`, `reasoning_output_tokens`, `total_tokens`.
  - Verified across 602 real events in 67 session logs: `cached_input_tokens`
    is a subset of `input_tokens`, `reasoning_output_tokens` is a subset of
    `output_tokens`, and `input_tokens + output_tokens == total_tokens`.
  - The extractor normalizes `uncached_input = input_tokens - cached_input_tokens`
    (when subset) and `visible_output = output_tokens - reasoning_output_tokens`
    (when subset, also handling reasoning-separate logs where
    `total_tokens == input_tokens + output_tokens + reasoning_output_tokens` or
    `reasoning_output_tokens > output_tokens`).
  - `cache_write_input_tokens` maps to `cache_write_5m_tokens`.
  - Events with `info: null` or where cumulative `total_tokens` did not grow
    (including repeated status / `rate_limits: null` events) are ignored.
  - Per-row deltas are computed from the prior normalized cumulative totals so
    the sum of emitted rows equals the final `total_token_usage`.
  - `dedupe_id` is `<rollout_id>:<cumulative_total_tokens>`, and SQLite ignores
    duplicate inserts (`ON CONFLICT ... WHERE provider = 'claude' ...`).

## Security Boundary & Extraction Pipeline

1. **Allowlist extractor (`deploy/agentctl/usage_extract.py`):** Python 3.9+
   stdlib-only module installed root-owned (`0644`) at
   `/usr/local/libexec/holt/usage_extract.py`. Performs a cheap substring
   pre-check before strict `json.loads` (rejecting `NaN`/`Infinity`),
   constructs records strictly from an integer/id allowlist (dropping prompts,
   answers, and file contents by construction), rejects booleans/negatives/`>=
10^9` token counts and out-of-range timestamps, and counts malformed or
   unrecognized lines in `skipped_unparsed` and `skipped_unknown_shape` while
   isolating errors per line.
2. **Isolated usage broker (`deploy/files/agent-usage-broker`, `holt-usage.service`):**
   Runs as `User=agent` with `ProtectHome=tmpfs`, `BindPaths=/home/agent`,
   `ReadOnlyPaths=/home/agent /srv/holt/tmux`, `ReadWritePaths=/srv/holt/usage`,
   `InaccessiblePaths=/var/lib/holt`, and `RestrictAddressFamilies=AF_UNIX` (no
   network), so `holt.service` keeps `ProtectHome=yes` intact. Listens on
   `/srv/holt/usage/sock` (`0600 agent:agent`), accepts only
   `{"session_id": "<8 hex>", "cursor": "<=256 bytes>"}\n` (never file paths),
   resolves session logs under `/home/agent/.claude/projects/` and
   `/home/agent/.codex/sessions/` with `O_NOFOLLOW`, persists per-file cursor
   state (including per-rollout Codex cumulative state) in
   `/srv/holt/usage/.cursor-<id8>.json` (`0600`), and returns an opaque cursor
   token (`<= 64` bytes). Each reply is limited to 5,000 records or 4 MiB.
   The next poll continues at the saved offsets. `agentctl usage-read <id8> <cursor>`
   refreshes the session metadata's mtime and proxies to `/srv/holt/usage/sock`.
   The local extractor is available in development and tests when the systemd
   unit is absent.
3. **Collector (`server/src/usage/ingest.ts`):** Polls active sessions every 5s
   and continues for 30s after a session ends. Re-validates every record with
   Zod (`jitless: true`), stores rows in `usage_events` and cursors in
   `usage_cursors` (migration `0013_usage.sql`), and resumes from stored cursors
   on restart.

Private one-turn document runs disable CLI session persistence, so the log
extractor never sees them. The runner reads Claude Code's final
`--output-format json` result (`type: "result"`) and relays only `session_id`,
`usage.service_tier`, `usage.speed`, the two `usage.cache_creation` lifetime
counts, and the numeric `modelUsage` counters (`inputTokens`, `outputTokens`,
`cacheReadInputTokens`, `cacheCreationInputTokens`, `webSearchRequests`, and
`thinkingTokens` or per-lifetime cache counts when present). It drops `result`,
`costUSD`, and every other field. Holt validates each `modelUsage` entry against
the same record schema as the extractor and writes one row per provider session
and model through the same store and price catalog, with the calling app's tag
in `usage_events.app` and dedupe key `document:<session_id>:<model>`. The tier
rule matches the extractor. A single-model run takes its cache lifetimes from
`usage.cache_creation` when they add up to `cacheCreationInputTokens`.
Otherwise unsplit cache writes go to the five-minute bucket with
`cache_split_assumed` set. Replaying a result hits the same dedupe key and the
same `ON CONFLICT` rule, so it is not counted twice. A fresh provider session is
a separate call.

Rows from the log extractor, including those that existed before migration
`0014`, have `app = NULL` and appear as **Not from an app** under **Usage → Cost → Apps**, which
shows each app's totals. CSV exports include an `app` column, and
`group=app` exports one row per app. Other grouped exports keep a separate row
for each app within a group.

## Pricing (`prices/models.toml`)

- Verified on **2026-12-17** against Anthropic
  (`https://platform.claude.com/docs/en/about-claude/pricing`) and OpenAI
  (`https://developers.openai.com/api/docs/pricing`).
- Cost is computed at **read time** by exact `(provider, id/alias, service_tier)`
  and UTC message date within `[effective_from, effective_to]`.
- When `reasoning_per_mtok` is omitted on an entry, `reasoning_tokens` are
  priced at `output_per_mtok`.
- Long-context surcharges (for example Haiku 5.5 >100K input tiers) are not
  modelled separately by this per-token catalog.
- Unmatched models/tiers (including `fast` unless explicitly configured) or
  nonzero token buckets without an explicit rate produce
  `price_status = "unknown"` and `cost_usd = null`, never guessed from a similar
  model and never counted as `$0` in totals.
- Run `pnpm check:prices` (also enforced in CI) to verify metadata, date formats,
  non-negative rates, and non-overlapping date ranges.
- If the oldest `checked` date across entries is more than 90 days old, the API
  and UI surface a stale price warning.

## API, CSV Export, and Metrics

- Protected behind sign-in cookie + Tailscale identity + Origin checks
  (`401` without cookie, `403` on foreign `Origin` or agent socket while absent
  `Origin` is allowed for same-origin GET / `<a download>`, `Cache-Control:
no-store`):
  - `GET /api/usage` (date-only `YYYY-MM-DD` `to` query parameter is treated as
    inclusive UTC end-of-day `23:59:59.999Z`)
  - `GET /api/usage/session/:id`
  - `GET /api/usage/by-key`
  - `GET /api/usage.csv?from=&to=&group=` (includes `# prices_version=... prices_hash=...` header comment, neutralizes leading whitespace/`=`, `+`, `-`, `@`, tab, CR, LF spreadsheet formula prefixes, and writes a `usage.export` audit row with counts and bounds only)
- Prometheus metrics on `/metrics` (seeded from SQLite on startup, model labels
  normalized against `prices/models.toml` with unknown models mapped to
  `"other"`, no issue keys or user text in labels):
  - `holt_usage_tokens_total{provider,model,type}`
  - `holt_usage_cost_usd_total{provider,model}`
  - `holt_usage_unpriced_messages_total{provider,model}`
  - `holt_usage_skipped_lines_total{provider,reason}`
  - `holt_usage_last_ingest_timestamp_seconds`

## The Cost page

**Usage → Cost** (`/usage`) shows the cost and tokens of one period: 7 days, 30
days, this month, all, or two dates. Periods are whole UTC days and include
today. The chart has one bar for each day and leaves days without usage empty.
Ranges over 92 days get one bar for each month. **What it went on** groups the
same usage by session, model, project, day or app, highest cost first. A cost
without a known price reads "unknown", never $0. The CSV download uses the period
and grouping on screen; week and month groups are available from
`GET /api/usage.csv?group=week` and `group=month`.

## Subscription limits

Open **Usage → Limits** (`/usage/limits`). The page starts with every provider
and window: the percentage used, the time to the reset, when it was read, and
when it runs out at the current pace. The mark on each bar is the first phone
alert threshold. Charts, estimates, alerts, manual readings and plan prices are
in the sections below. Codex
`token_count` readings arrive through the usage broker even when the cumulative
token counters are unchanged or `info` is null. The broker sends only the two
recognized durations, timestamps, percentages, allowlisted plan types and
numeric or boolean credits fields. Usage and limit records share the existing
5,000-record and 4 MiB reply caps. The server validates the envelope again and
advances the cursor in the same SQLite transaction as the new readings.

A null window contributes no reading. The extractor accepts limit events when
the bucket ID is absent, null or `codex`. It counts other buckets and readings above
105% in `skipped_unknown_shape`. The server treats a reported reset within 15
minutes of an already stored reset for that provider and window as that reset.
A real next window resets at least 5 hours (or 7 days) later, so the tolerance
can't merge two windows. A confirmed reset never snaps onto an inferred one. The
server records percentage changes and new windows and samples unchanged readings at 10-minute
intervals. Codex values over 100 through 105 stay visible with an over-cap label. The exact
percentage step size, reset behavior and credits schema await confirmation on a
real account. The tracker displays neither credits nor an inferred provider plan
price. For Claude Code, see the [status line decision](decisions/claude-limit-source.md).
The page shows rolling usage for 5 hours and 7 days when a current percentage
is unavailable.

Enter a manual reading with the reset time shown by the provider when possible.
Without it, Holt reuses a known reset for that window or estimates one at one
window duration after observation. Inferred resets are labelled and are excluded
from estimates and phone alerts. A later reading with a confirmed reset, manual
or from Codex logs, moves the inferred readings observed in that window onto the
confirmed reset, and the window then counts in estimates and alerts. Manual points are marked in the chart and in the windows
used for estimates. Enter plan prices separately. The comparison uses the
latest plan effective as of today's UTC date for each provider and needs both
prices for the combined value ratio.

**Usage over time** has two charts on one time axis for each window: the
percentage of the limit used, and the usage Holt logged. It uses the reported reset minus the window duration as its
starting point. It defaults to API-equivalent USD and can show tokens excluding
cache reads, which are counted separately. The runway projection extends the
observed percentage slope in the current window after its last decrease and
requires a recent rising reading. It displays a projected cap time only if the
projection falls within that window.

A completed window qualifies when it reset in the last 90 days, has a known
reset time, and has a final reading of at least 10% between zero and 10 minutes
after its last logged usage. Holt divides that
window's usage by its final percentage and compares medians and interquartile
ranges. Dollar estimates and model comparisons use fully priced qualifying
windows. A model needs at least 80% of that window's known dollar total. The
model table scales qualifying window totals to 100% of the provider cap.
Confidence reaches high only while every device that pushes usage
([usage-import.md](usage-import.md), #36) has pushed in the last 24 hours
(`allDevicesRecent`). With no such device it tops out at medium, because Holt
can't tell whether usage happened elsewhere. The window percentage is a provider
counter, while the estimated tokens and dollars cover logs from the mini PC and
the devices that push, and the page names which. The value
comparison uses UTC calendar months, lists unpriced messages, and projects
month-end value linearly from time elapsed after the first 24 hours of the month.

The private API serves the report at `GET /api/usage/limits` and accepts manual
readings at `POST /api/usage/limits/snapshots`, prices at
`PUT /api/usage/limits/plan` and thresholds at `PUT /api/usage/limits/alerts`.
The two numbers for [unattended work](operations.md#unattended-work) are set at
`PUT /api/usage/limits/unattended`. The rules for
[the jobs Holt starts](operations.md#saving-quota) are at `/api/usage/quota`.
The page polls the report every 30 seconds, so the report reads and prices
only completed windows that reset in the last 90 days
(`LIMIT_RULES.estimateHistoryDays`), never the whole history. A completed
window doesn't change after it resets, so the server keeps each one's priced
usage in memory, along with the final readings, the model lists and the whole
hours of the month to date. Migration `0015` also adds triggers that raise a revision
counter for each provider and UTC hour whenever a usage row is inserted, updated
(including an upsert that keeps the row ID) or deleted, and for each provider
and window whenever a reading changes. A poll reads only the windows, hours and
readings whose counters moved, so an unchanged poll reads and prices no
history, apart from a refresh of the model lists and the month to date once an
hour, when their hour boundaries move. The current window, the current hour and the partial first hour of the
lookback are read fresh every time. A new price catalog starts an empty cache.
The cache holds at most 1,024 windows and drops windows that leave the lookback.
Owner changes are audited. The limit metrics on `/metrics` are
`holt_limit_used_percent{provider,window}`,
`holt_limit_snapshot_age_seconds{provider,window}`, and
`holt_limit_alerts_total{provider,window}`.

## Experiments

The Evaluations page can run an experiment: two models of one provider, or two providers, on one kind of task. The kinds come from the evaluation settings.

1. Start it with **New experiment**. Only one experiment can run for each kind of task.
2. When you start a chat from a pick, open the pick and set **Kind of task**. If an experiment is running for that kind, Holt picks the side and shows it in the chat. You can leave a single chat out.
3. Finish and clean up the sessions as usual. Changing the model, provider or effort during a chat takes that session out of the results, and the page shows how many were not counted.

Below 10 counted sessions on each side the report says there are too few to compare. Below 30 it calls the result inconclusive. **Version to share** is the same report without issue keys, project names, session ids or the experiment's name.
