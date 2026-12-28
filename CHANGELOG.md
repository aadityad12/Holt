# Holt updates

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
