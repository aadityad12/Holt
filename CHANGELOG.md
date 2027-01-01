# Holt updates

## 0.2.3 · 2026-12-31

This release rebuilds Arena, gives OSS Scout its own workspace and all apps one shell and one set of symbols, lets chats hand work to each other, and saves quota on background jobs.

- **Arena, rebuilt** — Claude, Codex and Gemini setups can all run a match, with the same rights: what a chat with Full access runs without asking. Runs use the same sign-in as your chats, and Holt says before the match why a tool cannot start. The tests of your own tasks may use the network. **Compare a variation** tests a setup against the same one with another skill, other instructions or another model, and says what the only difference is. Each run now keeps its code changes, tests, steps and last message, and is scored by the share of tests it passed. A match shows two setups side by side, by name: their code, answers and tests, with cost and time above. Runs that broke no longer count against a setup. A match says beside each result when a setup ran out of time, was refused a command or changed nothing. Results show quality against cost, tokens, plan limits or time, with a ranking for each kind and size of task, and name a better setup only when there are enough runs. You can make tasks from a commit of your own project. The starter tasks are fairer and harder, and there are new ones for debugging, refactoring, writing tests, code review and one large app. Run `sudo deploy/provision.sh` with the upgrade. Results of the old starter tasks stay readable but are not mixed with new ones.
- **One shell for all apps** — A strip with the apps stays in place on every page, and Chat, Scout and System each have a sidebar beside it. Every chat is in one app only: those about a pick or in somebody else's repository are in Scout, all others in Chat, with the code beside them when they work in a repository. Ctrl+K (⌘K on a Mac) finds any app, page or chat. A phone has the same bar everywhere, and Scout's pages in tabs.
- **A workspace for OSS Scout** — Scout has its own dashboard and workspace, on a desktop and a phone, to find an issue, work on it with an agent and answer the maintainer without leaving it. Issues and pull requests beside a chat read as they do on GitHub, with Conversation, Checks and Files changed. The website has a sample of it to try in the browser.
- **Holt icons** — The website, desktop and phone now share a set of app symbols, including a stadium for Arena. Phones can fetch the otter icon when adding Holt to the home screen. If an existing shortcut still shows an H, remove it and add it again after upgrading.
- **Helpers** — The agent of a chat can hand a task to another agent on any model of any provider you use, wait for its answer and go on with it. A Claude chat can ask GPT for a review, or a small model for a wide search. A helper only reads unless its task says otherwise, never may do more than the chat that started it, and ends when that chat does. The chat shows a row for each helper, with its model, where it stands and Stop. Claude and Codex chats can start helpers; Gemini can be one. Run `sudo deploy/provision.sh` with the upgrade: chats need the new runner for it. `helpers = false` under `[sessions]` turns it off.
- **Chats that know of each other** — An agent can look at your other chats in the same project, read what they did and changed, and write to them. You see each message in both chats. A message never gives a permission, never reaches a chat that may do more, and puts no quiet chat to work unless it answers that chat. `project_chats = false` under `[sessions]` turns it off.
- **Fewer needless refusals** — Codex chats can write a file with a shell heredoc again, and a file written in the same command as `node --test` is no longer taken for a program. Gemini may keep its list of steps and search the web with Full access. Run `sudo deploy/provision.sh` with the upgrade.
- **Saving quota** — Jobs Holt starts by itself or in bulk (Applier's Prepare all and Inbox summaries) can go to the next subscription you allow when their own is nearly full, or wait for room. Off until you turn it on: use up quota that is about to reset, for these jobs, for chats you left and for Arena matches that wait for it. Usage, under Limits, shows what waits, the last choices with their reasons, and the rules.
- **From contributors** — `pnpm demo --help` answers without building the app (sarthakshetty94, `#198`), the website's previews have a keyboard test (saviodeaguiar, `#191`), and dictation has its glossary and a comparison of speech models, with no change to the app yet (thanycodes, `#200`).

## 0.2.2 · 2026-12-29

This release improves startup speed, initial bundle size, static asset serving, demo setup, and landing-page animation loading.

- **Web loading & bundle splitting** — Extracted shared URL and keyboard helpers (`href.ts`, `send-key.ts`, `NeedsYou.tsx`, `DashboardPage.tsx`) so `SafeMarkdown`, `ChatPage`, `DashboardPage`, `PicksList`, `PullLists`, `ProjectPage`, and `WorkBriefing` stay out of the initial entry bundle (~42% smaller entry JS and Service Worker precache), and added `<link rel="preload">` for the primary Latin webfont.
- **Web runtime** — Shared the loaded chat model catalog across `NewChatPage`, `App`, and `ChatPage` to avoid redundant `/api/chat/models` requests, and skipped redundant `:root` CSS variable writes on mobile `visualViewport` scroll frames.
- **Server static startup** — Switched `createWebStaticHandler` to lazy, deduplicated async Brotli/Gzip compression cached on first request, cutting static preload time at server startup from ~563 ms to ~21 ms while keeping zero synchronous filesystem I/O on requests.
- **Local demo setup** — Eliminated artificial 300 ms document delays during initial demo seeding, parallelized live chat settling, removed redundant database migration on startup, and batched usage/history inserts into SQLite transactions (~2–3× faster `pnpm demo` startup).
- **Landing page & demo animation** — Added a lossless animated WebP demo tour (`docs/site/tour.webp`, ~31% smaller than GIF) with `<picture>` fallback and hover/focus prefetching on **Watch demo**, plus font/hero preloads and image fetch prioritization.

## 0.2.1 · 2026-12-28

This release refines 0.2 with bug fixes, workflow improvements, and broad server, database, and UI performance optimizations across every app.

- **Gemini & chat** — Hardened Gemini permission enforcement, guard hook, and ACP session lifecycle (`#175`); fixed chat queue clearing/preview, approval `waiting` status, attachment/provider switching on continue, draft persistence, and code-block copy buttons (`#179`).
- **Arena** — Fixed usage polling, Gemini sandbox/logging/credentials, failure accounting, and custom provider setups (`#176`); added setup management, versioning (`PUT /api/arena/recipes/:id`), skill files, helper agents, and failure retry actions (`#186`).
- **Projects, Changes & Publish** — Fixed destructive cleanup/removal ordering and `PublishSheet` open-PR draft handling (`#177`); improved Changes with scope-keyed Read marks, Unread filter, file jump, Quote in chat, PR base diffs, and `git status` fast-path snapshots (`#182`, `#186`).
- **Applier, Inbox & OSS Scout** — Preserved `?next=`/`#save=` redirects through pairing, improved LaTeX editing, soft-delete roles, Tracker sorting/search, and Inbox triage (`#180`); fixed PR polling on closed PRs, clock-skew settling, renamed forks, check deduplication, and incremental evaluation outcomes (`#181`).
- **Usage, Limits & core** — Fixed Codex-to-Gemini limit attribution, forward clock-skew push clamping, Gemini search pricing, notification links, and upgrade backup ordering (`#178`).
- **Performance** — Added Brotli/Gzip response compression, preloaded static caching with ETags, and route-level code splitting (`#183`); switched chat streaming to O(1) sliding-window deltas and visibility-aware polling (`#184`); added SQLite PRAGMAs/indexes, indexed price lookup, SQL usage aggregation, streaming CSV export, idle-poll short-circuiting, batched queries, Owner Shell audit reuse, inline Arena contenders, and local offline benchmarks (`#185`, `#186`).

## 0.2.0 · 2026-12-26

This release adds Gemini (Antigravity) alongside Claude Code and Codex, plus unattended work, Applier link reading and highlighted edits, Scout PR tracking, and all 0.1.1 interface improvements.

- **Gemini (Antigravity)** — Run Gemini models through `agy acp` across chats (with live model and thinking-level discovery, mid-chat model switching, and Read-only / Can edit / Full access permission enforcement), Usage cost tracking, Limits cards, and Arena setups. Guarded by `/usr/local/lib/holt/gemini/run-guard` and a read-only bind-mounted `PreToolUse` hook inside `holt-chat.service`.
- **Unattended work** — Let long-running tasks pause at a safe point, rest idle chats, and resume with one click while recording pauses and budget limits in the audit log.
- **Applier** — Read public job links directly, discuss a highlighted line of a resume or posting with suggested edits, and save roles from your browser with Save to Holt.
- **OSS Scout** — Follow a published pull request through checks and reviews until it is merged.

## 0.1.1 · 2026-12-26

This update focuses on the interface and setup. It supports Claude Code and Codex. Gemini support is planned for 0.2.

- **Setup** — Follow the [first-run guide](docs/getting-started.md) from the demo to a read-only task on a second device. If no chat provider is configured, New chat explains what to change and lets you retry without losing your draft.
- **Chat** — Search recent chats, choose a project beside the composer and keep drafts visible when resizing the window. Model and permission menus stay on screen. New chat explains what Full access allows before you send.
- **Projects** — Open **Work → Projects → New project**. Switching between a GitHub repository and an empty folder preserves what you typed for each.
- **Work and review** — Filter sessions, collapse Dashboard activity while keeping requests visible, move through Picks with the keyboard and find History entries with transcripts.
- **Usage** — Navigate cost charts by touch or keyboard. See where limit readings came from, how old they are and what the warning marks mean. **Devices → Connect a device** explains usage imports.
- **Connectors** — Search Inbox, filter Applier roles, read long profile fields on phones and compare Arena results more easily.
- **Navigation** — Work and Usage are in the desktop sidebar. On phones, open **Chats → Work and projects**. The Current otter, green accents and clearer active states appear across the app. Pairing and audit pages share the wordmark. Audit filters are easier to clear.
