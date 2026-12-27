# Holt updates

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
