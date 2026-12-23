# App boundary gaps found by Applier

Recorded 2026-12-18 for #67 (the app format). Applier (#65) is the second app built inside Holt and the first one that is not coding work. These are the places where it had to reach into the core because there is no app boundary yet. Each item says what Applier does today and where.

## Data

- **Raw database and shared migrations.** Applier gets the core's `Db` handle and owns the `applier_*` tables, which live in the core's single migration sequence as `server/migrations/0014_applier.sql`. Its usage tag also needs a new `usage_events.app` column in the same file. To tell whether it may start, `Applier.open` looks for the newest table it needs, `applier_sent` from migration 0026 (`server/src/applier/applier.ts`). Any app migration takes a core version number, so two apps that are changed at the same time must agree on the order.
- **No per-app storage.** Applier receives the whole `dataDir` and builds its own paths in it: `applier-context/` for the library and `applier-audit.key` for its audit HMAC key. It checks folder and file owners and modes itself (`server/src/applier/library.ts`). Provisioning and the boundary check name its folder by hand (`deploy/provision.sh`, `deploy/verify-boundary.sh`).

## Wiring

- **Hand-wired routes and startup.** `server/src/http.ts` imports and registers `registerApplierApi`. `server/src/runtime.ts` builds the private document sessions, opens Applier, and orders its shutdown (`documentSessions.close()` then `applier.drain()`).
- **Hand-wired web.** `web/src/App.tsx` imports `ApplierPage`, adds its route and its nav link, and shows its link only when `GET /api/status` lists `applier` in a hand-written `apps` field, because there is no registry of installed apps. Its styles live in the global `web/src/styles/app.css`.
- **Shared schemas in the core package.** Applier's request and response schemas are exported from `@holt/shared` (`shared/src/applier.ts`) beside the core's.
- **Dependencies in the core packages.** PDF export adds `pdfkit`, `marked` and `@fontsource/noto-sans` to `server/package.json`, and version compare adds `diff` to `web/package.json`.

## Security

- **Origin checks are opt-in per app.** Each app scope must add `refuseForeignOrigin` itself (`server/src/applier/routes.ts`). Only `server/tests/boundaries/auth.test.ts`, which lists every route, catches a missing one.
- **Each app writes its own error handler** to keep personal data out of error bodies, and picks its own body limits.
- **No app identity.** The usage `app` tag is a free string that `server/src/usage/document-usage.ts` checks only against `^[a-z][a-z0-9-]{0,62}$`. Audit actions are a free `applier.` prefix under the actor `owner`. Nothing stops one app from metering or auditing as another.
- **Document runs share the `agent` UID** with chat sessions in `holt-chat.service`. Documents never touch disk, but a concurrent, prompt-injected chat session can open the runner's or CLI's pipes through `/proc/<pid>/fd` while a draft runs (`docs/threat-model.md` §6). Closing this needs a separate UID, or a separate unit, for document runs.

## Providers and sessions

- **Private documents work with Claude only.** `PrivateDocumentSessions` keeps only providers whose command is `claude` and whose extra flags are `--model` and `--effort` (`server/src/sessions/private-documents.ts`). Codex providers, and Claude providers with any other flag, are dropped without a message. The panel says only that no provider is configured.
- **Claude-specific runner.** The root-owned document runner (`agent-runner/private-document.mjs`) builds Claude Code's flags, reads its JSON result, and passes `--json-schema` for structured output. A second provider family would need its own runner.
- **The session limit counts runs the Work view cannot show.** Document runs share `max_sessions` with agent sessions. The refusal names both counts, and `holt_document_runs_running` reports them, but the Work view lists only agent sessions.
- **The broker's private mode is a core feature with one user.** `agentctl chat-start <name> --temporary` and the broker's `"dir": null` mode exist only for document runs (`deploy/files/agentctl`, `deploy/files/agent-chat-broker`).
- **Core metrics registry.** The document-run gauge `holt_document_runs_running` is added to the core's metric registry, not to an app-owned one.
- **No enable or disable switch.** `Applier.open` looks for its own tables, which always exist, so Applier is always on. There is no per-app setting to turn an app off.
