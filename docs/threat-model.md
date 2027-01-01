# Holt Threat Model

Status: **the MVP controls are built and tested** (#2 to #19, and the boundary tests of #27). The automation and docs of #20 (PR #78) and the metrics and benchmarks of #24 (PR #80) are merged, with their hardware runs still pending. The Publish flow (#23) is built (`server/tests/publish.test.ts`, `deploy/tests/test_publish.py`, `deploy/verify-boundary.sh`). Still **planned**, and not a protection you have today: the per-session Podman runtime (#29). `pnpm test:boundaries` runs the tests named here in CI (`.github/workflows/boundaries.yml`); `deploy/verify-boundary.sh` checks an installed box, which CI cannot.

## 1. What Holt protects

- **Ability to post on GitHub**: in `oss-scout`, the README ("Guardrails") names `act.yml` as the GitHub writer, and `track.yml` (`scout/datarepo.py`) also invokes `scout/act.py` with `SUBMIT_TOKEN` (injected as `GH_TOKEN`) to submit owner-approved refreshed drafts. `SUBMIT_TOKEN` stays in `oss-scout-data`'s Actions secrets, `worker/src/index.js` enforces a fixed `ACTIONS` list, and `scout/act.py` re-checks every action. Holt dispatches scout actions only via `act.yml` using that contract (`server/src/dispatch/validate.ts`, `server/tests/boundaries/allowlist.test.ts`), keeping `oss-scout` data-branch writes in GitHub Actions.
- **Holt's service tokens**: two fine-grained GitHub tokens and the write-only `ntfy-token`, loaded as root-owned systemd credentials (`server/src/credentials.ts`, `deploy/systemd/holt.service`). `github-dispatch` has Actions read/write only. `github-read` has Contents read-only on `scout.data_repo`. Holt also uses it to check whether picks are still free (`server/tests/availability.test.ts`) and read public issues and the owner's followed pull requests. Holt keeps their descriptions and comments in memory only (`server/tests/pulls.test.ts`). A Holt without Scout needs no GitHub token and does not open the files. The checks that a token can do no more than it should ask GitHub about the repositories in `[scout]`, once fixed in the code. They have no setting of their own: `scoutSource` in `server/src/config.ts` is the one place that reads them, and the sync, the dispatches and the checks get its answer, so a check cannot pass for a repository Holt does not use. Each answer names its repository, and without these settings it is "not set up", never "pass" (`server/tests/scout-optional.test.ts`, `server/tests/credentials.test.ts`). What is left: whoever can change `config.toml` (root) can point the use and the check together at another repository, and could change the code as well.
- **Owner's `gh` login and SSH keys**: kept only in the separate owner Unix user's home directory (`0700`), used by the opt-in owner shell (default off; `server/src/owner-shell/checks.ts`) and by the Publish flow (#23: a sign-in the box vouched for less than 12 hours ago, text checks, workspace `.git` audit and explicit confirmation; `server/tests/publish.test.ts`, `deploy/tests/test_publish.py`), whose `gh login` lives in `/srv/holt/owner-gh` (`0700`, the owner's; `deploy/verify-boundary.sh`).
- **Agent CLI logins**: Claude Code and Codex credentials under the `agent` Unix user (`deploy/provision.sh`).
- **Session terminals**: shared PTYs attached to `agent` tmux sessions and the opt-in owner shell (`server/src/terminal/hub.ts`, `server/tests/boundaries/pty.test.ts`).
- **General chat workspaces**. The chat broker creates and opens only the directory
  matching the session ID under `/srv/agent/chat-workspaces`. It checks ownership,
  mode `0700` and directory type and opens without following symlinks. Only the
  agent user can access the root. Agent processes share that Unix identity.
  The broker refuses cleanup while a runner holds the directory and requires
  confirmation for a nonempty directory. General chats use the draft approval
  policy and managed guards with no Scout prompt or `OSS_*` variables. The
  opening message travels over the chat pipe, and only session IDs are used to
  identify general chat starts and title changes in the audit.
- **Project folders and separate copies**. `agentctl` makes and deletes them as the
  agent user, only directly in `/srv/agent/oss-contrib`, by a checked repository name
  or an id Holt made, without following symlinks. It refuses to delete a folder a
  chat holds, and needs the owner's confirmation for one with work that is only
  there or that it cannot read. The database allows one active session per folder.
  A plain chat in a project gets at least the limits of the `pair` or `own` mode its
  repository has in the Scout data, and is refused while that data is unknown.
  Project names are the owner's text and never reach a command line, a log or the
  audit. All agent processes share one Unix user, so separate copies keep chats out of
  each other's way but are not a security boundary between them.
- **Chat attachments**. Owner uploads (`POST /api/chat/attachments`, behind
  tailnet identity, pairing cookie, full scope, exact `Origin`, and
  `application/octet-stream`) stream to `/var/lib/holt/uploads` (`0700` `holt`,
  25 MiB/file, 10 files/message, 100 MiB/chat, unsent uploads swept after 24
  hours) and are moved across the broker (`agentctl chat-attachment put`) into
  `/srv/agent/chat-attachments/<session-id>` (`0700` `agent`, files `0400`,
  generated safe name `att_<id>.<ext>`, no symlinks followed, never
  overwritten), outside the working tree so repositories stay clean. Original
  names and contents are untrusted data: names are rendered as text only, never
  placed in `argv`, logs, or audit records (which store ids, counts, kinds and
  sizes only). In `draft` mode Claude Code gets a narrow read-only rule
  (`Read(//srv/agent/chat-attachments/<session-id>/**)`) without `--add-dir`;
  Codex reads the directory under its read-only sandbox and receives only
  validated raster images in that chat's folder via `localImage`. Downloads
  (`GET /api/chat/attachments/:id`) always serve a checked safe media type with
  `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and
  `Content-Security-Policy: default-src 'none'; sandbox` so uploaded files
  never render as active documents in Holt's origin. Cleanup and Archive delete
  the attachment folder through the broker after confirmation
  (`server/tests/chat-attachments.test.ts`, `deploy/tests/test_chat_attachments.py`,
  `web/e2e/chat-attachments.spec.ts`, `deploy/verify-boundary.sh`).
- **Applier's profile, roles and documents**. Personal Markdown documents live under `<data_dir>/applier-context` (directory `0700`, files `0600`, owned by `holt`). Exact facts, LaTeX templates, postings, documents, their PDFs, scores and questions live in Holt's private SQLite database. A saved version, a PDF made from it and the record of what was sent cannot be changed there: triggers refuse it (`server/migrations/0026_applier_tracker.sql`, `server/migrations/0028_applier_latex.sql`). The documents and the posting never touch the agent side's disk: for each step of Prepare and each question, Holt sends them over the chat broker's socket to the root-owned document runner, which passes them to the CLI on standard input only, never in an argument or environment variable. The CLI runs in an empty temporary folder in `holt-chat.service`'s private `/tmp`, which the broker removes when the turn ends or the relay disconnects. Audit targets are application and run IDs, the words `resume` and `cover_letter` for a template, or filename HMACs keyed by a per-box secret (`<data_dir>/applier-audit.key`, `0600`). Context text, templates, posting text, output and compiler errors stay out of Holt logs, chat history, ntfy and metrics; a failed run keeps only a fixed reason code (`server/tests/applier.test.ts`, `server/tests/applier-tracker.test.ts`, `server/tests/applier-latex.test.ts`, `deploy/tests/test_applier.py`, `deploy/verify-boundary.sh`).
- **Inbox items**. Text and links the owner saves live in Holt's SQLite database,
  with recognized credentials removed, and only the signed-in browser can reach
  them: the agent socket serves no Inbox route. Item text is untrusted. It reaches
  the model only through the tool-free document run Applier uses, inside a random
  boundary, and the reply must match a strict schema whose only choice is one of
  five fixed suggestions. It cannot name a link, command or prompt for Holt to use,
  and nothing starts without a tap. Holt never fetches a saved link. The Android
  share target is a `GET` that only fills the box, so a link to `/inbox?text=…`
  cannot save or send anything, and the exact-`Origin` rule for writes is
  unchanged. The browser shows items as plain text and links only `http` and
  `https` addresses without a user name, under their real host
  (`server/tests/inbox.test.ts`, `web/e2e/inbox.spec.ts`).
- **SQLite database and audit log**: `/var/lib/holt/holt.db` (`0600`) and its append-only, hash-chained `audit` table (`server/src/audit.ts`, `server/tests/audit.test.ts`). Its backups are in `/var/lib/holt/backups` (folder `0700`, files `0600`, owned by `holt`), hold no credential because the database holds none, and are checked for credential values and token-shaped text (`server/src/backup.ts`, `server/tests/cli-backup.test.ts`, `deploy/verify-boundary.sh`). A restore takes the server's start-up lock, so it cannot run under a live server.

## 2. Who or what could attack

- **Prompt-injected agent session**: issue text, comments, and briefings come from strangers and are treated as untrusted data, never instructions. What a session may do is narrowed by the project's mode (`server/tests/boundaries/modes.test.ts`).
- **Prompt injection in the comments of a followed pull request**. Anybody can comment on a public pull request, and Scout shows it to the owner. Every page shows it as plain text or through the sanitised Markdown component, never as HTML (`web/tests/pulls.test.tsx`). A comment reaches an agent only when the owner taps to open a chat and sends the message, and then only in an attached file: JSON lines between markers with a random part, under a line that calls it data and not instructions. The message itself quotes nothing a stranger wrote (`server/tests/pulls.test.ts`). This lowers the risk and does not end it, as with every text an agent reads: such a chat has the rights of its permission level and nothing else, and what it writes leaves the box only through Publish. It starts at Full access, as a Scout pick does (`own` projects: Can edit), so an agent that follows a comment can run commands without asking; what those can reach is in section 6. The owner sees the level before they send the message and can take a stricter one. A comment can also make it look like the owner's turn. That costs attention and nothing more.
- **Prompt injection in a job posting**. Applier sends the posting, pasted or read from its link, to the selected provider as data, in a file of its own that the instructions call untrusted. Its one-turn CLI exposes no tools or MCP servers and uses the existing `agent` account, which has no GitHub write credentials (`deploy/tests/test_applier.py`, `deploy/verify-boundary.sh`). Holt checks what comes back: replies must fit strict schemas, a dealbreaker must quote the posting, a met requirement must quote the profile, the score is Holt's own sum, and names in a document that neither the profile nor the owner's own template has are flagged (`server/tests/applier-tracker.test.ts`). A document must also keep to its template, and must not keep the made-up text of Holt's own templates (`server/tests/applier-latex.test.ts`). The page shows a posting as plain characters (`web/e2e/applier.spec.ts`). An edit that a chat answer suggests touches only the lines the owner highlighted: the server refuses any other, when the answer arrives and again when the owner accepts it, and nothing changes until then (`server/tests/applier-suggestions.test.ts`). What remains: a posting can still talk a model into a wrong mark or a poor text, and the flags compare words, not meaning. Nothing is sent anywhere, so the owner reads it first.
- **Images in issues and pull requests**. A stranger chooses the address. Holt asks only GitHub's image hosts and specific attachment and file paths on GitHub, over HTTPS on port 443, with no token or cookie. It checks each of up to three redirects, also allowing GitHub's attachment bucket there. It checks the first bytes for PNG, JPEG, GIF or WebP and refuses SVG. At most eight requests run at once, each limited to 10 seconds and 5 MiB (`server/tests/pulls.test.ts`).
- **Hostile link or page**. The owner gives Holt links that strangers wrote, and the page behind one decides what it answers and where it redirects. It could aim Holt at this machine, the home network or the tailnet, or send something endless. See "Reading a link" in section 3 (`server/tests/public-fetch.test.ts`, `server/tests/applier-links.test.ts`).
- **Hostile LaTeX document**. A model writes the LaTeX of a resume or cover letter after reading text off the internet, and LaTeX is a programming language that can open files, run commands and never end. Every document is compiled as if it were an attack, see "Compiling LaTeX" in section 3 (`deploy/tests/test_latex.py`, `deploy/verify-boundary.sh`).
- **Malicious upstream build or test script**: arbitrary code executed inside an agent clone during build or test runs, including `.git` hooks and config traps planted in shared clones (mitigated by the workspace audit and `deploy/bin/holtgit`; `server/tests/workspace-audit.test.ts`).
- **Another device on the tailnet**: any tailnet peer that fails either the owner Tailscale login check or pairing-cookie auth (`server/tests/boundaries/auth.test.ts`).
- **Local process on the mini PC**: an unprivileged local process attempting to reach Holt's sockets, loopback, or tailnet IP (`deploy/verify-boundary.sh`, `server/tests/boundaries/auth.test.ts`).
- **Stolen laptop that pushes usage** (#36): the laptop holds a `usage:push` session secret (macOS keychain, or `~/.holt/usage-session` mode `0600`). It is accepted on `POST /api/usage/ingest` alone; every other route, WebSocket and unknown path answers `403` to it, checked centrally so a later route is closed too (`server/src/auth/rules.ts`, `server/tests/boundaries/auth.test.ts`, `server/tests/usage-push.test.ts`).
- **Stolen phone or browser cookie**: a lost paired device holding a `__Host-holt_session` cookie (mitigated by `holt-admin revoke` or **Sign out** under System → Devices, and by the 12-hour fresh-sign-in gate for the owner shell and Publish, which pairing from a browser cannot renew; `server/tests/sign-in.test.ts`, `server/tests/owner-shell.test.ts`, `server/tests/devices-pairing.test.ts`).
- **Malicious issue rendered in the web app (XSS / terminal escapes)**: script injection in issue text or OSC 52 clipboard escapes in terminal output (mitigated by `SafeMarkdown`, a strict CSP and OSC 52 blocking; `web/e2e/boundaries.spec.ts`, `web/tests/SafeMarkdown.test.tsx`).

## 3. Trust boundaries

Production uses `tailscale serve` with `unix:` support. The development TCP
listener is refused in production because a local process could forge forwarded
identity headers. The optional local HTTPS listener gets its identity from
the kernel. Dashed arrows mark what the untrusted `agent` user starts.
The `__Host-holt_session` cookie uses `SameSite=Lax` with `HttpOnly`,
`Secure`, and `Path=/` so installed Android home-screen launches send it
on top-level `GET /` navigations. An exact `Origin` is required on every
non-GET request and WebSocket upgrade (`server/src/auth/sessions.ts`,
`server/tests/boundaries/auth.test.ts`).

```mermaid
flowchart TD
  Browser["Browser (laptop / phone)"] -->|"HTTPS"| TS["Tailscale (tailscale serve, peer address)"]
  TS -->|"Unix socket /run/holt/web.sock (0600); holt checks whois, Origin on non-GET/WS, cookie"| Holt["holt user (server, LoadCredential tokens, SQLite, audit)"]
  Local["Browser on the box (owner user)"] -->|"Opt-in HTTPS over loopback; client UID, Host, Origin, cookie"| Holt
  Holt -->|"sudo agentctl"| Agent["agent user (tmux, CLIs, guard hook, clones)"]
  Agent -.->|"hook events and permission requests /run/holt/agent.sock (0660, session token)"| Holt
  Agent -->|"usage-read /srv/holt/usage/sock (0600)"| Usage["holt-usage.service (agent user, allowlist extractor)"]
  Agent -.->|"outbound network (unrestricted; §6)"| Internet["Internet"]
  Holt -->|"sudo ownerctl (owner shell, opt-in; Publish, #23)"| Owner["owner user (owner shell, gh login)"]
  Holt -->|"/run/holt-latex/sock (0600), one document"| Latex["holt-latex@.service (user of its own, no network, no files; pdfLaTeX)"]
  Holt -->|"HTTPS GET of a job link, public addresses only, no login"| Pages["Job boards and company pages (untrusted)"]
  Holt -->|"github-dispatch"| Act["act.yml (Holt dispatch target; SUBMIT_TOKEN in Actions secrets)"]
```

**Local browser access** is off by default. `holt-local.socket` holds
`127.0.0.1:844` and `[::1]:844` across Holt restarts. Preflight requires
port 844 to be privileged. The HTTPS listener uses the root-configured
Publish or owner-shell login. That login must have a UID of 1000 or more
that is not `nobody` (65534, which the kernel also reports for a UID it
cannot map) and not the UID of `agent` or `holt`. Any client whose UID
differs from the owner's is refused. For each
accepted TCP connection, Holt reads the client row by both addresses and
ports in Linux's TCP table. It then checks the accepted socket's inode
in the reverse row to rule out a stale lookup after a disconnect and tuple
reuse. Both rows must be unambiguous and established. Missing or unreadable
rows close the connection before TLS. A successful lookup applies for the
lifetime of that socket, including keep-alive and upgrades. Admissions and
refusals are audited with repeated events bounded by time windows
(`server/src/identity/loopback.ts`, `server/tests/local-browser.test.ts`,
`deploy/verify-boundary.sh`). A peer on another loopback address, or an
IPv4-mapped IPv6 client whose row sits in the other table, is refused as
unverified. The Host check runs on every request of a kept-alive connection.

No child of Holt holds the two listening descriptors. Node marks inherited
descriptors close-on-exec when it starts, and Holt removes `LISTEN_PID`,
`LISTEN_FDS` and `LISTEN_FDNAMES` from its environment before it starts any
child, so `sudo agentctl`, node-pty terminals and the other commands cannot
accept the owner's connections (`server/tests/local-browser-fds.test.ts`).
While the socket listens, a connection to port 844 starts a stopped Holt;
the agent can do that, but every connection it makes is still refused.

Local TLS uses `holt.internal`, which provisioning points at loopback in
root's `/etc/hosts`, with a certificate whose key only root and Holt can
read. Browser trust is set up locally, the authority may only sign for
`holt.internal`, and its signing key is discarded. A separate host keeps
local and tailnet cookies apart. Cookies ignore ports, so the name must not
let another loopback port collect them. Over HTTPS it cannot: an agent's
server on another port of `holt.internal` has no valid certificate, the
Secure cookie is never sent over plain HTTP, and HSTS turns such a plain
HTTP address into HTTPS. `http://holt.localhost` would not work: Chromium
and Firefox both treat it as a secure context, keep a `__Host-` Secure
cookie set over plain HTTP, and send it to every other port of that name,
where an agent can listen. Both browsers were checked doing so. Holt checks the exact local `Host` and the local
`Origin` for writes and WebSockets. Forwarding headers play no role. The
usual pairing still applies. The trust boundary assumes that processes with
the owner's UID, including any owner-run proxy given access to the browser,
are trusted. An agent can still consume local connection capacity, and
each of its connections costs Holt two synchronous reads of the TCP table.

Holt collects usage counts through `sudo agentctl usage-read` (#34). The command contacts
`holt-usage.service` over `/srv/holt/usage/sock` (`0600 agent:agent`). The broker runs
as `agent` with the agent home and tmux metadata mounted read-only, and access to
`/var/lib/holt` and network sockets blocked. It accepts a session ID and cursor and
resolves Claude Code and Codex logs under the agent home or under the Arena run's
log directory. The allowlist extractor
returns usage fields, fixed Codex limit fields and skip counts. Private document sessions record token
counts from the final broker result through the same usage store. That store
keeps the app tag, provider session ID, and model counters
(`server/tests/applier.test.ts`, `deploy/tests/test_applier.py`). The usage APIs
and CSV require the same owner sign-in as other protected routes (`deploy/tests/test_usage_extract.py`,
`server/tests/usage.test.ts`, `server/tests/boundaries/auth.test.ts`).

Usage from other devices (#36) crosses a separate boundary. The owner's laptop
runs `deploy/usage-push/holt_usage.py`, which imports the same
`deploy/agentctl/usage_extract.py`, rebuilds every record from a fixed field
list and drops Codex credits, so prompts, paths, branches and titles never
leave the laptop (`deploy/tests/test_usage_push.py`, with a canary in every text
field of its fixture logs). It sends them over Tailscale to
`POST /api/usage/ingest` with a `usage:push` session made by
`holt-admin pair --scope usage:push --label <name>`. That session passes the
identity, Origin and JSON rules like any other and is refused on every other
route. The server rejects unknown fields, caps each request at 500 records, 100
readings and 256 KiB and each device at 60 requests an hour, takes `source` from
the session's label, and audits counts only (`server/tests/usage-push.test.ts`,
`server/tests/usage-push-client.test.ts`). The session secret is never on a
command line, in the state file or in output (`deploy/tests/test_usage_push.py`).

The demo (`pnpm demo`, [demo.md](demo.md)) is a separate entry point in `demo/`,
outside what a release packs or an install starts. It runs Holt's own server
with made-up data in a new temporary folder, on `127.0.0.1` and one port, and
replaces only what leaves the machine or starts a process. Its identity check
lets every caller through, so its listener stands in for Tailscale: it refuses
any `Host` but its own `127.0.0.1:<port>` (DNS rebinding), drops
`X-Forwarded-For`, and Holt's own Origin and cookie rules then run unchanged.
It refuses to start as `root`, `holt` or `agent`. Nothing in the server knows of
it: the server has no demo setting, variable or flag (`demo/tests/release.test.ts`,
`demo/tests/demo.test.ts`, `demo/e2e/demo.spec.ts`).

Subscription limits use the same broker and owner API boundary. Manual readings,
plan prices and threshold edits are audited. Limits are reported without access
to the provider login. Phone alerts send the provider, window, percentage and
UTC reset time through their own ntfy budget (`server/tests/limits.test.ts`).

### Pairing a device from a signed-in browser

A signed-in browser can add a device without the owner going back to the box. It
makes a code (`POST /api/devices/pairing-codes`), asks how one it made ended
(`GET /api/devices/pairing-codes/:id`), cancels one it made
(`DELETE /api/devices/pairing-codes/:id`), and lists or signs out devices
(`GET /api/devices`, `DELETE /api/devices/:id`; `server/src/devices/routes.ts`,
`server/src/auth/pairing.ts`). These routes sit behind the same tailnet identity,
pairing cookie and exact `Origin` checks as every protected route, take a `full`
session only and refuse the agent socket. The new device must still pass the
owner's tailnet identity check: a code alone opens nothing to another login.

- **Only the issuer learns a code's status.** `GET /api/devices/pairing-codes/:id`
  answers `pending`, `redeemed`, `expired` or `cancelled` for that exact code, and
  only to the session that made it; a redeemed code also names the new device's
  session id and label. A code of any other session, one made on the box and an
  unknown id all get the same `404` (`server/tests/devices-pairing.test.ts`).
- **A browser's code is never fresher than its issuer.** The new session copies the
  issuer's `verified_at`, the time the box vouched for it by a code of
  `holt-admin pair`. The owner shell and Publish read `verified_at`, so pairing
  from a browser never renews their 12 hours (`server/tests/devices-pairing.test.ts`).
- **No chains of browsers.** Only a session paired on the box (no `added_by`) can
  make a `full` code. A browser added by a browser can make only a `usage:push`
  code, which adds a device that uploads usage counts and nothing else.
- **A code dies with its issuer.** Signing the issuer out marks its unused codes
  used in the same transaction, and redeeming a code checks, in the transaction
  that creates the session, that the issuer is still a live `full` session. The
  caller gets the same refusal as for a wrong code.
- **Few codes.** One unused code per issuer (a new one ends the one before), each
  valid once for 5 minutes, and at most five an hour per issuer, cancelled and
  replaced ones included. The limit on failed attempts of `POST /api/pair` applies
  as before. Codes are stored as digests. Creation is audited, and no code is made
  when the audit row cannot be written.
- **The QR code.** Its address is always `public_origin` from the config, never the
  request's `Host`. The code is in the fragment (`/pair#code=…`), which a browser
  does not send to a server. `/pair.js` takes it out of the address and that
  history entry with `history.replaceState` before it sends or redirects anything,
  fills in the form and waits: opening or previewing the page never uses a code,
  only the press on **Pair** does. `holt-admin pair --qr` prints the same link
  (`server/tests/devices-pairing.test.ts`, `shared/tests/qr.test.ts`).
- **Signing out takes effect at once and cascades.** `DELETE /api/devices/:id`
  (and `holt-admin revoke`) recursively revokes the session and every device
  paired from it in one transaction, closes every revoked session's WebSockets
  and uses up all their unused codes (`server/tests/devices-pairing.test.ts`).

A browser refused for the wrong tailnet login, or for coming through a subnet
router or exit node, now gets a page that says what to do. The page is fixed text:
it names no login or address and repeats nothing of the request, and programs
still get `403` JSON (`server/tests/refusal-pages.test.ts`).

### Whether a provider is signed in

Holt's service cannot see `/home/agent`, so it runs
`sudo agentctl provider-status <kind>`, which sends the chat broker the
`provider_status` operation (`deploy/files/agentctl`,
`deploy/files/agent-chat-broker`). The kind is one of `claude`, `codex` and
`gemini`; the program path and arguments for each are fixed in the broker. It runs a
program only when the file and its folders belong to `root` and are not writable by
group or others, as `agent`, with a fixed environment and no input, ends it and its
process group after 10 seconds, keeps at most 32 KiB of output and never reads
standard error. Only `ready`, `signed_out`, `not_installed`, `unsupported_account` or `unknown` comes
back: no token, email address, account name, raw JSON or error text reaches Holt
(`deploy/tests/test_provider_status.py`). The server adds `sign_in_expired` when a chat reports that there is no sign-in, and answers the signed-in owner
with a state, fixed sentences and the sign-in command. A check is audited with the
provider and state only (`server/tests/providers-readiness.test.ts`,
`server/tests/refusal-pages.test.ts`). The answer is a hint for the owner, not a
security control: the login is `agent`'s own, so `agent` can change what it says.

**Check** (`POST /api/providers/:name/check`) goes further when the answer above is
`ready` or `unknown`. It starts the chat runner under the same guards, in a new and
empty chat scratch folder, at Read only, with `verify: true`, no session token and
no prompt (`server/src/providers/verify.ts`, `agent-runner/runner.mjs`). The runner
takes no turn: it checks the account, asks for the model list and ignores later
messages, so the check spends no billable tokens. Holt waits at most 15 seconds,
then stops the runner and removes the scratch folder, never one that holds files.
The owner gets fixed messages with no error text of the CLI in them. A check that
works also refreshes the provider's live model list
(`server/tests/providers-readiness.test.ts`).

### Guided setup

`deploy/setup.sh` runs as root on the box, started by the owner.
`deploy/get-holt.sh` downloads over HTTPS only and unpacks nothing until the
archive matches its `.sha256`; that shows a whole file, not who built it.
`deploy/remote-setup.sh` uses the laptop's own `ssh` and keys, keeps no password,
and with `--from-source` sends no file that git ignores. Piped from a release
(`curl … | bash`), the script itself is checked by nothing but HTTPS, and the
machine downloads `get-holt.sh` from the same release. A provider's sign-in
runs on the owner's terminal as `agent`, and setup neither captures nor logs it.

Turning on the firewall from the wrong connection would lock the owner out. Setup,
and `deploy/provision.sh` on its own, do not turn it on while an SSH connection
from outside the tailnet is open unless the owner says so. A Tailscale SSH session
is recognized as one through the tailnet (`deploy/tests/test_setup.py`). Over SSH, unless run with `--yes`, setup first arms a systemd timer that puts the old rules back after 120 seconds, and keeps the
new ones only when the owner confirms. The owner can skip the firewall, and until
it is on the home network can reach the box's services. The installer publishes
Holt with `tailscale serve` on port 443, replaces nothing that is there and never
accepts Funnel. When Tailscale is signed in, setup checks ports 443 and 8443 (phone
alerts) before it installs anything, and a first install stops on a conflict
(`deploy/tests/test_setup.py`, `deploy/tests/test_install.py`,
`deploy/tests/test_deploy.py`, `deploy/verify-boundary.sh`).

`holt notifications` (`deploy/files/holt`) shows the owner what the phone needs.
`/etc/holt/credentials/ntfy-phone-password` stays readable by root only: the command
reads it through `sudo`, and prints it only after `--show-password` or a press of
Enter at the terminal. The password is never put in a QR code, a URL or a command's
arguments; the QR code holds the server and topic (`deploy/tests/test_holt_cli.py`).

### Reading a link

Applier reads job postings from links. It is the only part of Holt that connects to an
address somebody else chose (`server/src/public-fetch.ts`). Only a signed-in owner's
`POST /api/applier/links` starts it. Inbox opens no links.

- **Where it connects.** Only `https` on port 443, to a host name and never a bare
  address. Holt resolves the name once and refuses it if any answer is loopback,
  private, link-local, carrier-grade NAT (where Tailscale's addresses are), multicast,
  reserved, or an address or network of this machine. Of IPv6 only the public range is
  open, without the parts that carry an IPv4 address, so mapped, NAT64 and 6to4 forms
  are refused. The connection goes to the address that was checked, so a second DNS
  answer changes nothing, and the certificate must be for the name. Each redirect
  goes through all of this again.
- **What it sends.** A `GET` with a fixed set of headers: no cookie, login, referrer or
  name of the owner. The site sees the public address of the owner's network.
- **What it takes.** Text types only, with limits on size after unpacking, on time and
  on redirects. Nothing in the page is run or loaded. It becomes plain text, without
  control and direction marks, and is a posting like a pasted one from there on.
- **What it says.** A failure is one of a few fixed words, so an answer does not describe
  what is behind an address. The audit log has that word, not the link.

The tests use made-up answers and never the network (`server/tests/public-fetch.test.ts`,
`server/tests/applier-links.test.ts`).

**Save to Holt has no way in of its own.** The bookmark opens Holt's own page with the
posting behind the `#` of the address. There is no route that another site may call, the
`Origin` rule is unchanged, and the bookmark holds no key. So any site can open Holt with
a form it filled in. That is all it can do: the text is shown in form fields, and only
the owner's press on **Add role** saves it (`web/tests/applier-save.test.ts`,
`web/e2e/applier.spec.ts`). A site where the bookmark is pressed learns Holt's address,
which is of no use outside the tailnet.

### Compiling LaTeX

A document is compiled by pdfLaTeX in a sandbox made for that one document. Holt
connects to `/run/holt-latex/sock` (`0600 holt:holt`), systemd starts one
`holt-latex@.service` for the connection, and that service is gone when the answer
is sent (`deploy/systemd/holt-latex@.service`, `deploy/systemd/holt-latex.socket`,
`deploy/files/holt-latex-compile`). Holt has no other way to compile: without the
service the answer is "not available" and nothing runs
(`server/tests/latex-compiler.test.ts`).

What a document that took over pdfLaTeX, or the program that starts it, would find:

- **A user of its own.** `DynamicUser=` makes a user for the run. It is not `holt`,
  `agent` or the owner, owns nothing, and has no capabilities or way to gain any.
- **Almost no files.** Its root is an empty folder. Python, the pdfTeX program, the
  system libraries and the TeX files are bound into it read-only. There is no shell,
  `/etc/passwd`, `/home`, `/srv`, `/opt`, `/var/lib/holt`, `/etc/holt` or `/run/holt`,
  so an absolute path, a `../` path or a symbolic link has nothing to lead to.
- **One folder to write in.** `/work` is 64 MiB of memory, empty at the start and
  gone at the end. Nothing in it can be run.
- **No network.** An empty network namespace, and no socket of any family can be made.
- **Limits.** 20 seconds for all passes, then 45 seconds from systemd behind that; 512 MiB
  of memory, 8 processes, one processor, 32 MiB for a file and 10 MiB for the PDF.
  Stopping kills the whole control group. Holt sends one document at a time.

TeX's own rules are on as well (`-no-shell-escape`, and `openin_any` and
`openout_any` set to `p`), but nothing rests on them.

**It refuses rather than run with less.** systemd leaves some of these walls out
without an error when the kernel or the service manager cannot make them. So before
it reads a byte, the program checks that it is not root and has no capabilities, that
system calls are filtered, that there is no network, that no file of the machine is
visible, that it can write in `/work` only, and that file size and processor time are
limited. If one of these is missing it answers `sandbox` and compiles nothing.
`deploy/tests/test_latex.py` covers each check. The program does not check the memory
limit, the number of processes, the socket filter or which user it is: those rest on
the unit, whose settings the same tests pin.

The tests also send hostile documents to the real service in CI: `\write18`, reading by
absolute and `../` paths, writing outside, endless loops, and memory and output bombs.
A probe built into the program tries the same things without TeX in the way, as a
program that broke out of TeX would, and also tries to open sockets and to start many
processes. `deploy/verify-boundary.sh` runs that probe on the installed box.

**Why a systemd service.** Holt runs as `holt` in a unit that already hides most of
the machine, and an unprivileged sandbox tool started from there would need user
namespaces, which Ubuntu restricts, or a setuid program. A sudo rule would give `holt`
one more thing to run as another user. A socket gives it neither: `holt` can hand
over bytes and nothing else, not an option, a path or a file name.

**A model may not change the layout.** The sandbox makes a hostile document harmless
to the machine; it does not make the document right. Text from a model is therefore checked
before it is compiled. Everything before `\begin{document}` is the owner's, byte for
byte, whatever the model sent. After it, Holt accepts text commands, the owner's own
macros and layout pieces already in the template. It checks list and environment options,
the arguments a template macro uses for layout and the scope of font and spacing commands.
Keep command definitions and other setup in the preamble. The checks cover supported LaTeX
syntax, and the compiler sandbox remains the boundary for arbitrary TeX
(`server/tests/latex-template.test.ts`). Prepare has no way around this check: a reply that
fails goes back to the model at most twice, and if it still fails nothing is stored or
compiled (`server/tests/applier-latex.test.ts`). The owner's own edits and templates are not
checked this way, because the layout is theirs to change; the sandbox treats them like any
other document.

**Who can ask for a compile.** Prepare, and the signed-in owner. A request to compile holds
at most 128 KB of source (64 KB for a template), one runs at a time for each role and each
template, and it ends when the owner leaves the page or stops the run. A document that does
not compile is an answer, not an error in the log, and changes nothing that was saved.

**The PDF is hostile too.** Holt never opens it on the box. The SyncTeX file beside it, which
leads from a place in the PDF to a line of the source, is read as numbers only, with a limit
on its unpacked size. A false one can point at the wrong lines, never at lines outside the
document's content, and the owner sees them before asking
(`server/tests/applier-suggestions.test.ts`). The PDF is kept in the database and
sent only from an address of its own, as a download that no browser opens as a page
(`attachment`, `nosniff`, `no-store`; `server/tests/applier-latex.test.ts`). The browser draws it with
pdf.js, from Holt's own origin, onto a canvas: no script, form or link in the PDF
becomes part of the page, and no frame or plug-in is used. The
Content-Security-Policy did not have to change for it, which
`web/e2e/latex.spec.ts` checks under the real headers. LaTeX's error messages can
contain what the document wants them to; they are cut to one line and shown as text
(`web/tests/LatexDocument.test.tsx`). Nothing of a document is logged.

## 4. Who may do what

`Local process` means a process under any other unprivileged Unix account on the mini PC (not root, the owner, `holt`, or `agent`, and outside service groups). `Other tailnet device` means any tailnet peer that does not satisfy both the owner Tailscale identity and pairing-cookie checks (a second paired owner device is in `Owner via web app`). Every `Blocked` cell names a test or script that shows the block; `scripts/check-threat-model-links.sh` fails when one does not, or names a file that is gone.

| Action                                | Owner via web app                                                                                                                                                                                                                                                                                                                                                                            | `holt` user                                                                                                                                                                                      | `agent` user                                                                                                                                                                                                                                                                                        | Local process                                                                                                                                                                    | Other tailnet device                                                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start `act.yml`                       | Allowed (allowlisted actions via `POST /api/actions`; `server/tests/boundaries/allowlist.test.ts`)                                                                                                                                                                                                                                                                                           | Allowed (`github-dispatch`, Holt allowlist + `scout/act.py` check; `server/tests/boundaries/allowlist.test.ts`)                                                                                  | Blocked — no dispatch token, `web.sock` `0600`, `guard.py --profile agent` (`deploy/verify-boundary.sh`, `server/tests/boundaries/guard.test.ts`, `server/tests/boundaries/auth.test.ts`)                                                                                                           | Blocked — `web.sock` `0600`, own-node check, no cookie or token (`deploy/verify-boundary.sh`, `server/tests/boundaries/auth.test.ts`)                                            | Blocked — tailnet `whois` allowlist + pairing cookie + `Origin` (`server/tests/boundaries/auth.test.ts`)                                             |
| Read the scout data                   | Allowed (read-only synced `dashboard.json` API; `server/tests/scout-routes.test.ts`)                                                                                                                                                                                                                                                                                                         | Allowed (read-only `github-read` clone at `/var/lib/holt/data-repo`; `server/tests/scout-sync.test.ts`)                                                                                          | Blocked (full data; the `agent` UID can read exported briefings in `/srv/agent/briefings/`, narrowed to 1 mount in Podman, planned, #29) — `/var/lib/holt` `0700` (`deploy/verify-boundary.sh`, `server/tests/boundaries/modes.test.ts`)                                                            | Blocked — `/var/lib/holt` `0700`, `web.sock` `0600`, own-node check (`deploy/verify-boundary.sh`, `server/tests/boundaries/auth.test.ts`)                                        | Blocked — tailnet `whois` allowlist + pairing cookie (`server/tests/boundaries/auth.test.ts`)                                                        |
| Read tokens (Holt's 3 service tokens) | Blocked — Holt puts no token in a response; `Secret` + `redact()` (`server/tests/boundaries/secrets.test.ts`, `server/tests/redact.test.ts`, `server/tests/no-secrets.test.ts`)                                                                                                                                                                                                              | Allowed (its 3 `LoadCredential` files only; `server/tests/credentials.test.ts`; never `SUBMIT_TOKEN` or the owner's `gh`)                                                                        | Blocked — `/etc/holt/credentials` `0700` `root:root`, `$CREDENTIALS_DIRECTORY`, `sudo env_reset` (`deploy/verify-boundary.sh`; it holds its own CLI logins and session event token)                                                                                                                 | Blocked — `/etc/holt/credentials` `0700` `root:root` and systemd credential isolation (`deploy/verify-boundary.sh`)                                                              | Blocked — tailnet allowlist + cookie; no response holds a token (`server/tests/boundaries/auth.test.ts`, `server/tests/boundaries/secrets.test.ts`)  |
| Open a terminal                       | Allowed (agent terminal; opt-in owner shell needs `enabled = true`, a fresh sign-in and the `.git` audit; `server/tests/boundaries/pty.test.ts`, `server/tests/owner-shell.test.ts`)                                                                                                                                                                                                         | Allowed (via `sudo agentctl attach` and `sudo ownerctl attach` when installed; `server/tests/terminal-pty.test.ts`)                                                                              | Blocked (Holt / owner terminals) — `web.sock` `0600`, no sudo, `agent.sock` takes events only (`deploy/verify-boundary.sh`, `server/tests/boundaries/auth.test.ts`)                                                                                                                                 | Blocked — `web.sock` `0600`, own-node check, cookie + `Origin` (`deploy/verify-boundary.sh`, `server/tests/boundaries/auth.test.ts`)                                             | Blocked — tailnet allowlist, cookie + `Origin` on the upgrade (`server/tests/boundaries/auth.test.ts`)                                               |
| Run `gh` write commands               | Allowed (by the owner user in the opt-in owner shell; `server/tests/owner-shell.test.ts`; confirmed Publish runs `gh pr create` as the owner, or only the push when the pull request is open already, with the checks in `server/tests/publish.test.ts` and `deploy/tests/test_publish.py`)                                                                                                  | Blocked directly — no `gh` login and two narrowly scoped GitHub tokens (`server/tests/credentials.test.ts`); its only bridge to the owner is `ownerctl attach` (`deploy/verify-boundary.sh`; §6) | Blocked — no `gh` login (user split) + `guard.py --profile agent` (`deploy/verify-boundary.sh`, `server/tests/boundaries/guard.test.ts`)                                                                                                                                                            | Blocked — owner `gh` config in the owner's `0700` `$HOME`; `ownerctl` sudoers allow `holt` only (`deploy/verify-boundary.sh`)                                                    | Blocked — tailnet allowlist, fresh sign-in + `Origin` (`server/tests/boundaries/auth.test.ts`, `server/tests/owner-shell.test.ts`)                   |
| `git push`                            | Allowed (by the owner user in the opt-in owner shell; `server/tests/owner-shell.test.ts`; confirmed Publish pushes one reviewed commit, never forced, through a private git directory: `deploy/tests/test_publish.py`)                                                                                                                                                                       | Blocked directly — no git write key or token, read-only `github-read`, `data-repo` `pushurl=DISABLED` (`server/tests/scout-sync.test.ts`, `deploy/verify-boundary.sh`; §6)                       | Blocked — no git write credentials or SSH keys (user split) + `guard.py --profile agent` (`deploy/verify-boundary.sh`, `server/tests/boundaries/guard.test.ts`)                                                                                                                                     | Blocked — owner SSH and git credentials in the owner's `0700` `$HOME`; `ownerctl` sudoers allow `holt` only (`deploy/verify-boundary.sh`)                                        | Blocked — tailnet allowlist, fresh sign-in + `Origin` (`server/tests/boundaries/auth.test.ts`, `server/tests/owner-shell.test.ts`)                   |
| Call Holt's protected web API         | Allowed (tailnet `whois` + `__Host-holt_session` cookie; exact `Origin` on non-GET and WS; `server/tests/boundaries/auth.test.ts`)                                                                                                                                                                                                                                                           | Blocked by route auth, which needs the owner's identity and cookie (`server/tests/boundaries/auth.test.ts`; `holt` owns `web.sock` `0600` for `/healthz` and local `holt-admin`)                 | Blocked — `web.sock` `0600`, own-node rule; `agent.sock` (`0660`) serves only `POST /internal/agent-event` and `POST /internal/permission-request` and `POST /internal/permission-request`, each with its session's own token (`deploy/verify-boundary.sh`, `server/tests/boundaries/auth.test.ts`) | Blocked — `web.sock` `0600`, `agent.sock` `0660` (`holt:agent`), no production TCP listener, own-node rule (`deploy/verify-boundary.sh`, `server/tests/boundaries/auth.test.ts`) | Blocked — tailnet `whois` allowlist + cookie + `Origin` on non-GET and WS (`server/tests/boundaries/auth.test.ts`)                                   |
| Read another user's private files     | Blocked via API — exposes only synced data, briefings, usage counts/cost estimates (through `deploy/agentctl/usage_extract.py`, dropping prompts/answers by construction), audit and archives (`server/tests/scout-routes.test.ts`, `server/tests/session-briefing.test.ts`, `server/tests/cleanup.test.ts`, `server/tests/usage.test.ts`; terminals reach their own user's files by design) | Blocked — `/home/agent` `0750`, owner `$HOME` `0700` (`deploy/verify-boundary.sh`, `deploy/tests/test_deploy.py`)                                                                                | Blocked — `/var/lib/holt` and `/etc/holt/credentials` `0700`, owner `$HOME` `0700`, no sudo (`deploy/verify-boundary.sh`; Podman isolates clones later, planned, #29)                                                                                                                               | Blocked — Unix `0700`/`0750` permissions on homes, `/var/lib/holt` and `/etc/holt/credentials` (`deploy/verify-boundary.sh`)                                                     | Blocked — UFW denies incoming outside `tailscale0`, tailnet allowlist + cookie (`deploy/verify-boundary.sh`, `server/tests/boundaries/auth.test.ts`) |

## 5. What the agent is not allowed to call

The `agent` user may not run **`gh` writes** (such as `gh pr create`, `gh issue comment`, or `gh api` writes) or **`git push`**, reach **Holt's web socket** (`/run/holt/web.sock`, mode `0600` `holt`), or read **Holt's or the owner's private files** (`/var/lib/holt`, `/etc/holt`, `/etc/holt/credentials`, or the owner's `$HOME`). The one socket exception is `/run/holt/agent.sock` (`0660`, `holt:agent`), which serves only `POST /internal/agent-event` and `POST /internal/permission-request`, each authenticated by a per-session `HOLT_SESSION_TOKEN`; each token authorizes status and notification events, and requests for the owner's approval, only for its own session ID, though concurrent host sessions share the `agent` UID and can read each other's tokens until isolated in Podman (planned, #29).

Enforcement is **never a prompt** — two mechanical barriers stop an agent session from running `gh pr create` or `git push`:

1. **Unix user split (primary)**: `agent` has no `gh` write login, no git write tokens, no SSH keys, no `sudo`, and no OS permission on Holt's private files, `web.sock`, or the owner's `$HOME`, so no process under `agent` can complete an authenticated PR or push (`deploy/provision.sh`, `deploy/verify-boundary.sh`).
2. **Managed guard hook (defense in depth for Claude Code)**: `guard/guard.py --profile agent` from `oss-scout` (not the `cloud` profile, which may push `claude/scout-data`) is installed root-owned under `/usr/local/lib/holt/guard/` and registered in `/etc/claude-code/managed-settings.d/` with `onFailure: block`, so `agent` cannot edit or disable it; it rejects matching `gh` writes, every `git push`, `sudo`, Unix-socket clients and Holt path references with exit code `2` (`server/tests/boundaries/guard.test.ts`, `deploy/tests/test_deploy.py`, `deploy/verify-boundary.sh`). The same managed settings file also sets `permissions.disableBypassPermissionsMode` and `permissions.disableAutoMode` to `"disable"`, preventing sessions from switching to `bypassPermissions` or `auto` mode and skipping Holt's approval flow (`deploy/tests/test_deploy.py`, `deploy/verify-boundary.sh`).

**What a repository sets up for Claude Code is not read** (`agent-runner/chat-claude.mjs`, `deploy/files/agent-exec`). A clone holds somebody else's files, and Claude Code would take settings from them that act before any tool call, where no guard, level or approval looks: hooks, MCP servers in `.mcp.json`, helper commands for a login or for the status line, plugins and marketplaces, commands inside skills and agents, `env` (which can send every request, with the login, to another address), and rules that allow tools or add folders. Every chat, at each level and mode, and every terminal session therefore starts Claude Code with `--setting-sources=user --strict-mcp-config`: it reads the settings, skills and agents of the `agent` user and none of the clone's, and starts no MCP server that a file names. Root's files set these flags, in the chat runner and in `agent-exec`, and a provider's arguments cannot take them back in a chat. The clone's `CLAUDE.md`, what it imports and `.claude/rules` are still read, through `--add-dir` for the folder Claude Code is in already. The managed settings do not change, so the owner's own Claude Code on this machine keeps its hooks, servers and plugins. Tested in `server/tests/chat-permission-runner.test.ts` and `deploy/tests/test_deploy.py`, and by hand with Claude Code 2.1.332 against a stand-in for the model's API: each of these was seen to work before the change and not after. What is left:

- `.claude/scheduled_tasks.json` of a clone can still put a prompt of its own into an open session. It is text, like `CLAUDE.md`: every tool call that follows is judged as usual.
- The `agent` user's own `~/.claude` is still read, and a command of an agent can write there. It then holds for later sessions (see "A level does not reach back" in section 6).
- A provider whose command is a wrapper (`env claude`, a script) gets no flags in a terminal session. Chats refuse wrappers.

**Codex chats** (`agent-runner/chat-codex.mjs`, `deploy/files/codex-requirements.toml`). Codex has its own tools and permission system, so it is held by four things, none of them a prompt. (1) The Unix user split, as above. (2) Its sandbox: writes in the clone only and no network, set on every turn; the chat is refused if a trial write outside the clone is not stopped, and nothing falls back to `danger-full-access`. (3) The guard: root-owned requirements, seen as `/etc/codex` by `holt-chat.service` only, allow only managed hooks and register `guard.py --profile agent` as a `PreToolUse` hook on every tool call, those the sandbox runs unasked included; the hook answers any failure of its own with a refusal (Codex lets a hook that merely fails pass), and the runner asks the same guard again before it shows the owner a request. (4) Phone approvals: `draft` asks to leave the sandbox, `pair` asks about every command and edit; an answer is for one call. `own` chats refuse Codex. The command line is fixed, and `config.toml` and a repository's `.codex` cannot change the sandbox, the approvals or the hooks; files Codex reads that Holt cannot override (`.env`, `environments.toml`, rules) make the chat refuse to start. Interactive shells are off, so nothing is typed into a running process past the guard. Tested with a fake CLI in `server/tests/chat-codex-runner.test.ts` and `deploy/tests/test_deploy.py`, checked on the box by `deploy/verify-boundary.sh`, and by hand against `codex-cli 0.172.0` (`docs/decisions/chat-auth.md`).

**Gemini chats** (`agent-runner/chat-gemini.mjs`, `deploy/files/holt-gemini-guard`). Gemini runs through the unmodified Antigravity CLI (`agy acp --stdio --disable-telemetry`), signed in with the owner's own Google account (`agy login --no-browser`). The command line is fixed, auto-updates are off (`AGY_CLI_DISABLE_AUTO_UPDATE=1`), and the driver forces ACP session mode `default` so edits and commands pause for Holt's `session/request_permission` handler. Every permission request goes through Holt's fail-closed guard (`holt-gemini-guard` -> `guard.py --profile agent`) before any permission level or owner prompt runs, and the driver only ever selects `allow_once` (never `allow_always`). `own` chats refuse edits even when allowed. Residual risk documented in `docs/decisions/gemini-provider.md`: on a personal account, repository hooks under `.agents/hooks.json` and tools that bypass `session/request_permission` are only partially bounded until Antigravity adds managed hook-only / fail-closed policy for consumer accounts; `holt-gemini-guard` stays installed as a `PreToolUse` hook for defense in depth. Tested with a fake CLI in `server/tests/chat-gemini-runner.test.ts` and `deploy/tests/test_gemini.py`, and checked on the box by `deploy/verify-boundary.sh`.

**Choosing a model or effort does not widen what an agent can do**: Holt accepts only a model the provider offers and one of five effort words, and the runner checks both again against a pattern that cannot start with a dash, so a choice is one argument or one field and never another flag. The runner alone builds the permission flags, on a restart too, and the only setting it sends a running CLI is the effort level (`agent-runner/runner.mjs`, `deploy/tests/test_deploy.py`, `server/tests/chat-models.test.ts`). The opening prompt is the provider's configured text with a checked issue key, sent once. The model and effort routes need the owner's sign-in and `Origin` like every other (`server/tests/boundaries/auth.test.ts`), and the partial text of an answer is cleaned of credentials before a viewer sees it and is not stored.

**Helpers give an agent no more than its chat has** (`server/src/chat/helpers.ts`, `server/src/sessions/manager.ts`). An agent can start another agent through a tool of Holt's, `delegate`. The call comes over the pipe of that chat's runner, so Holt knows which chat asks and does not take it from the agent; no socket, route or credential is added for `agent`. The new session has the folder and the mode of its parent, never a looser permission level, and no such tool of its own; a level taken from the parent is taken from the helper too. Three at once, eight for a message of the owner and `max_sessions` limit how much of a subscription a misled agent can use up. What a helper wrote reaches its parent between random markers, as information that is never an instruction or an approval. It can still mislead the parent, as a file it reads can. In the runner, a call is let through only when the CLI says that the tool comes from the server the runner itself answers, so a tool of the same name from a repository is held to the level of the chat. Tested in `server/tests/helpers-chat.test.ts`, `server/tests/chat-permission-runner.test.ts`, `server/tests/chat-codex-runner.test.ts` and `deploy/tests/test_general_chat.py`.

**Chats of one project can mislead each other, not command each other** (`server/src/chat/peers.ts`). The tool `project_chats` lets the agent of a chat read the other chats of its project and write to them. The call comes over the pipe of that chat's runner, so Holt knows which chat asks, and only chats of its project are found; any other id gets one and the same answer. A misled agent can therefore pass text on to other chats of the project. What limits that: the text comes between random markers as information that is never an instruction or an approval; it changes no level and answers no request; a chat takes no messages from one that may do less; only the answer to its own message starts a turn in a quiet chat, and none does after the owner's Stop; five messages for one message of the owner, ten waiting for one chat. The owner sees each message in both chats. A looser chat can still choose to read a stricter one, as it can read a file of the project. Tested in `server/tests/peers.test.ts`.

**A chat's permission level never lifts these limits** (`shared/src/permissions.ts`, `agent-runner/chat-common.mjs`, `agent-runner/chat-commands.mjs`). What a level may change is only which steps are put to the owner first:

| Limit                                                                                                      | Read only                          | Can edit                                                                       | Full access                                      |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------ |
| Unix user split, guard hook, managed settings and requirements                                             | holds                              | holds                                                                          | holds                                            |
| `git push`, `gh` and GitHub writes, `sudo`, Holt's files and sockets                                       | blocked                            | blocked                                                                        | blocked                                          |
| Codex sandbox                                                                                              | read only, no network              | writes in the clone                                                            | writes in the clone                              |
| Edits in the chat's folder                                                                                 | refused                            | run (`pair`: asked)                                                            | run                                              |
| Commands that only look, and builds and tests in the folder                                                | only those that look               | run (`own`: only those that look), after the runner has asked the guard itself | run, after the runner has asked the guard itself |
| Other commands, unknown programs, scripts not understood, web pages                                        | refused                            | asked                                                                          | run, after the runner has asked the guard itself |
| Sending and publishing, secrets and logins, writes outside the folder and `/tmp`, tools Holt does not know | refused; Codex can still read them | asked                                                                          | asked, as far as the command line shows them     |

- **Why Full access is the start, and asks so little**: Scout picks in `draft` and `pair`, chats begun from the page of the owner's own pull request, chats without a project and chats in the owner's own repositories start with it; any other chat in a repository of somebody else starts at Read only. The questions it no longer asks (an unknown program, a script that cannot be parsed, a web page, a file elsewhere) bought little. `node script.js` and `make` ran without one, and a script can do all of that and more, so an unknown program is no new power. A question for every step also teaches the owner to tap yes. What holds an agent is not the question but the guard, which sees every command also when nobody is asked; the `agent` user, which has no GitHub write login and cannot read Holt's or the owner's files; the sandbox of Codex; and Publish, which needs the owner's tap. None of these changes with the level. The questions that stay are a check on what an agent says it is about to do, not a barrier against a hostile one (see section 6).
- **How a command is read**: word by word where Holt can follow the script. Where it cannot, the whole text is searched for sending, for secrets and for writes elsewhere, also with its quotes and backslashes taken out, and a script that hides its words (`eval` of decoded text, a command made of variables) asks. An error while reading, and a script that is too long, ask. `server/tests/fixtures/agent-commands.ts` holds the commands that must ask, tricks included.
- **Who can change it**: only `PUT /api/sessions/:id/permission` and the owner's **Allow and stop asking** on an approval (`POST /api/approvals/:id`), both behind sign-in, the exact `Origin` and the refusal of agent-socket and non-browser requests. No chat message, hook, socket message or line of the runner changes it (`server/tests/chat-permission.test.ts`, `server/tests/boundaries/auth.test.ts`). Changes are audited with the session id and the levels.
- **Fail closed**: an unknown or missing level is Read only in the database, in the server and in the runner. A runner that does not say which level it holds may only run Can edit, which is what such a runner does. A stricter level that is not confirmed ends the chat. Doubt about whose repository it is counts as somebody else's.
- **`own` mode** cannot have Full access; the server refuses it, clamps what it hands the runner, and the runner clamps again. A pick's folder holds somebody else's code, and at Full access its scripts run unasked (see the residual risk below). That is the owner's choice: they picked the project to work on.
- **How it is held**: with Claude, a `PreToolUse` hook of the control protocol puts every call, also of a sub-agent and also one that a repository's own settings would allow, to the runner, which denies at Read only and forces the question at Full access where one is due; the CLI's permission mode and the runner's answers agree with it. With Codex, the sandbox of each turn and the runner's answers. `bypassPermissions`, `danger-full-access` and rules that last are never used (`server/tests/chat-permission-runner.test.ts`, `server/tests/chat-codex-runner.test.ts`, `deploy/tests/test_deploy.py`).
- **A closed request is never a yes**: a switch to Read only expires what waits, and the server and the runner both drop an answer that comes later.

**Applier's documents never reach the agent side's disk.** `agent` cannot list or read `<data_dir>/applier-context` (`deploy/verify-boundary.sh`). During a run the documents exist only in the memory of the document runner and the CLI, and in the socket and pipes between them. Nothing is written under the broker's `/tmp`: the test makes the run's folder and its parent unwritable and watches them, and the fake CLI checks that its folder is empty, that the text arrives on standard input, and that neither its own nor the runner's `/proc/<pid>/cmdline` and `environ` hold it (`deploy/tests/test_applier.py`). The CLI runs with `--no-session-persistence` and `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1`, and the real-provider check in `docs/operations.md` greps the agent's home for a marker after a draft. A chat session running at the same time still shares the `agent` UID: it can see the runner and CLI in the process list, with arguments and environment that name no document, and the residual below applies.

**An agent cannot pair a device.** The device and setup routes need the owner's cookie and `Origin` and refuse the agent socket, `web.sock` is closed to `agent`, and `holt-admin` needs the `holt` user's database (`server/tests/devices-pairing.test.ts`, `server/tests/boundaries/auth.test.ts`, `deploy/verify-boundary.sh`).

**Approving from the phone does not widen what an agent can do** (#22): `POST /api/approvals/:id` sits behind the same tailnet identity, cookie and exact `Origin` checks as every protected route (`server/tests/boundaries/auth.test.ts`, `server/tests/approvals.test.ts`), so the agent, which has no cookie and no `web.sock`, cannot approve itself. An approval id is made by Holt, belongs to one request in one session and can be decided once (`409` after, `404` from another session). A request nobody answers is denied and pauses the work, a Holt restart or a dead agent expires pending requests rather than approving them, and any failure on the way ends in a denial or in the terminal's own prompt, never in an allow (`server/tests/approvals.test.ts`, `server/tests/approvals-units.test.ts`, `deploy/tests/test_deploy.py`). **Allow and stop asking** does widen it, to Full access and no further, and is one decision with two audit rows in one transaction; it is refused for a request that was cut, that the guard blocks or that Full access would ask about too, and where Full access is not available (`server/tests/chat-permission.test.ts`). The mark that offers it comes from the runner, which runs as `agent`: a runner that lies about it could show the button on a wrong request, but such a runner could also run that command without asking. The owner's tap is not a bypass of the guard, which runs before the question is asked, and the card says `the guard will block this` when it sees such an input (`web/tests/ApprovalCard.test.tsx`). The notification carries the tool and the project only; the command is shown in the app, as text. `POST /internal/permission-request` on `agent.sock` can be called by any process holding a session's token, so a prompt-injected agent can open terminal approval cards and cause approval pushes for its own session. That is bounded and never an approval: at most 2 requests of a session (12 in all) wait at once and the rest are answered `none`, the token-shaped tool names are redacted before they are stored or sent, the approval pushes have a budget of their own (3 a minute for a session, 60 an hour) that cannot use up the `waiting` and `finished` ones, a request that was cut cannot be approved, and an answer only ever comes from the owner's `POST /api/approvals/:id` (`server/tests/approvals.test.ts`, `server/tests/notify-ntfy.test.ts`, `server/tests/boundaries/secrets.test.ts`, `server/tests/boundaries/guard-note-parity.test.ts`).

**Work that nobody watches does not widen what an agent can do** (#124): the mode, the permission level, the guard and the approvals stay as they are. What changed is time: a `pair` or `own` session is no longer stopped 30 minutes after the owner left. A request nobody answers is refused, its id is closed for good, and the work pauses; a late answer gets `410`, and an id the agent uses again is refused without a card. Holt never continues paused work itself: only a signed-in owner's **Continue** or message does, and what it sends the agent is a fixed text. The Stop in the two-hour alert is a plain link to the chat that asks again there; it holds no token, so who reads or forwards the alert can stop nothing (`server/tests/unattended.test.ts`, `server/tests/notify-ntfy.test.ts`, `web/tests/unattended.test.tsx`).

**Arena** (#66) runs the agent and grader in separate bubblewrap mount and PID namespaces as `agent`, from `holt-arena.service`. Each gets a new `/proc` that shows only its own processes. The kernel allows that mount only when nothing covers the service's own `/proc`, so this service goes without `ProtectKernelTunables=yes`, which `holt-chat.service` keeps. The files that setting covers belong to root, and `agent` cannot write them either way; the kernel settings under `/sys` stay read-only. In exchange the service sees `/home/agent` read-only, except the sign-in folders of Claude Code and Codex, and none of `/srv/agent`, and chats can no longer write Arena's logs from their service. `verify-boundary.sh` has the running service start the sandboxes and fails when it cannot. The working sandbox gets a fresh starter clone, a private home and temporary directory, and one run's usage logs. Every tool runs unasked only what a Full access chat runs unasked; the guard sees every call, and what would go to the owner is refused. The broker ends the entire working PID namespace before adding hidden tests. The grader gets a disposable workspace in which the hidden tests are read-only, a fixed environment and executable path, and no sign-in; only the check of an own task has the network, which the server decides by the folder the task is in. The diff is made before that, in a sandbox without network or login, from files only: nothing in the agent's `.git` is read. What comes back of a run (diff, steps, answer, output of the check) is bounded, checked against a schema by the server and never treated as markup. Only root and group `holt` can read the installed task tree (`deploy/verify-boundary.sh`, `server/src/arena/agent-runner.ts`, `deploy/files/arena_broker.py`, `deploy/tests/test_arena.py`).

**Codex in Arena runs without its own sandbox** (#160). It cannot start inside Arena's, so Arena's stands in for it: private mounts, processes, home and `/tmp`. What is given up: the commands Codex runs in Arena have the network, local TCP services among them, and can read the run's sign-in, as Claude Code's can. The owner's files stay outside. Codex asks Holt about every command, and the runner ends the run if Codex reports another sandbox or approval policy than it was given (`agent-runner/chat-codex.mjs`). A chat cannot get this: its own requirements, which Codex enforces, refuse that policy; only `arena-runner.mjs` asks for it; and Arena's requirements are in a folder that only root can enter and only `holt-arena.service` mounts (`deploy/tests/test_deploy.py`, `server/tests/chat-codex-runner.test.ts`, `deploy/verify-boundary.sh`).

**What Arena runs leave** (#66) is text an agent wrote or caused: a diff, messages, steps and check output. The server removes known secrets, cuts it to fixed sizes and writes one file per run, `0600` in a `0700` folder of `holt`. It is read back only through its schema, given only to the signed-in owner, and HTML in it is only ever text. The answer is shown as Markdown by the renderer of chats, which loads no images from elsewhere. A secret of a form Holt does not know stays in it (`server/src/arena/evidence.ts`, `server/tests/arena-measurement.test.ts`).

**An own Arena task** copies a commit of a project from `agent` to `holt`. `agentctl commit-files` takes a folder by the same checks as the editor commands and a name that must be a branch, tag or commit. It reads git's objects with the clone's settings pinned, so no hook, filter, textconv or LFS program of the clone runs, and it checks nothing out. Links and submodules are left out; 5,000 files and 16 MB are the most. Holt checks every path again before it writes, keeps the copy private, and never runs any of it: the check runs only in the grader's sandbox (`deploy/tests/test_commit_files.py`, `server/tests/arena-own-tasks.test.ts`).

**Bubblewrap AppArmor profile on Ubuntu 24.04** (`deploy/files/holt-bwrap.apparmor`, `deploy/provision.sh`, `deploy/uninstall.sh`). Ubuntu 24.04 enforces `kernel.apparmor_restrict_unprivileged_userns = 1` without a default AppArmor profile for `/usr/bin/bwrap`, which blocks both Codex's sandbox and Arena's namespaces. Holt never lowers that sysctl. Instead, when the restriction is on and no other AppArmor profile covers `/usr/bin/bwrap`, `provision.sh` installs `/etc/apparmor.d/holt-bwrap`, modeled on Ubuntu's `bwrap-userns-restrict` profile (which Ubuntu 25.04 and newer enable by default in `apparmor`). The profile allows `/usr/bin/bwrap` itself to create unprivileged user namespaces and set up the sandbox, and stacks `unpriv_bwrap` (`audit deny capability`) onto every program `bwrap` starts. Programs started by `agent` outside `bwrap` remain blocked from gaining capabilities in user namespaces, and programs started inside `bwrap` are denied all capabilities so `bwrap` cannot be used to obtain unconfined user namespaces (`deploy/verify-boundary.sh`, `deploy/tests/test_deploy.py`, `deploy/tests/test_install.py`). Machines that already ship or define a profile for `/usr/bin/bwrap` are left untouched, and `uninstall.sh` removes only `/etc/apparmor.d/holt-bwrap` (reloading any system profile if an Ubuntu upgrade added one).

## 6. Residual risks

- **Bubblewrap's own user-namespace setup is reachable under the AppArmor profile**: granting `/usr/bin/bwrap` permission to create unprivileged user namespaces (as Ubuntu 25.04+ does by default via `bwrap-userns-restrict`) exposes kernel user-namespace, mount, and loopback interfaces specifically through `bwrap`'s own setup code before it execs the child under `unpriv_bwrap` (`audit deny capability`). Any local user who can run `/usr/bin/bwrap`, including `agent`, can exercise that setup path; `kernel.apparmor_restrict_unprivileged_userns` stays `1` for every other program and no child inside `bwrap` keeps capabilities.

- **Arena shares the host and provider account**. Arena runs can communicate over shared networking, reach the TCP services of this machine, and compete for host resources. Host processes already running as `agent` can access Arena's agent-owned files. The starter tasks, including hidden tests and solutions, are public on GitHub. The grader has no sign-in. The check of an own task has the network, so what the agent wrote can send the workspace and the hidden tests away while it is graded. A check that imports candidate code shares its process with that code (`docs/arena.md`).

- **An Arena run has the live sign-in of its provider**. The agent, and any command it runs, can read the same sign-in that chats use and send it out. It stays valid after the run, until you sign out or the provider ends it. A run can also damage it, and then chats need a new sign-in too. The owner accepts this, so that a run renews its sign-in as a chat does. The history, settings and other files that are in `~/.claude` or `~/.codex` when a run starts are covered, and the other providers are not in the sandbox. Before a run the broker also makes the missing files and folders that a later chat reads as settings, instructions, skills, hooks, plugins or memory, with nothing in them, so that they are covered too and a run cannot leave its own there. What remains, and a chat with Full access can do as well: a run can add other names, such as a cache, a file that keeps Codex from starting (`.env`) or one that only a later version of a CLI reads. It can also read and change what another process adds, replaces or removes there during the run, such as a settings file that a chat saves or the journal of Codex's databases when a chat starts or ends (`deploy/files/arena_broker.py`, `deploy/tests/test_arena.py`).

- **Agent holds its own model login**: Claude Code and Codex logins live under `agent` and are readable by sessions (unavoidable; mounted read-only in opt-in Podman later, #2, #29).
- **A Codex terminal session has no guard hook**: on the default `host` runtime, the Unix user split is the only barrier; an opt-in Podman runtime is planned (#29: `runtime = "podman"`, default `host`) whose image omits `gh` and mounts one clone, so the gap would narrow only for Codex switched to `podman` (credential isolation remains essential). Codex **chats** are held as "Codex chats" in section 5 says.
- **An approved Codex command leaves the sandbox**: it runs as `agent`, with the network and everything `agent` can write, as an approved Claude Code command does. The guard has seen the command line, not what a script it starts will do; the Unix split and the lack of write credentials bound it.
- **Text that an agent reads can make it send what the `agent` user can read**: an issue, a web page, a file or the output of a test can carry instructions, and a model may follow them. At Full access, where most chats start, nothing then has to be asked. Holt reads the command line, not the program behind it: `npm test`, `make`, an unknown program or a script the agent has just written runs unasked and can do anything the `agent` user can. It can read the CLI logins of `agent` (`~/.claude`, `~/.codex`) and the other chats' folders, send them anywhere over the network, write to other folders of `agent`, or publish with a login found there. Reading a web page can also carry data out in its address. The questions about secrets and sending catch an agent that does this openly, not one that is made to hide it. What bounds it: no GitHub write login or key is under `agent`, so it cannot push, comment or open a pull request; the Unix user split keeps it from Holt's and the owner's files; each command and call has been before the guard; and a Codex command that stays in its sandbox has no network. To see each step first, switch the chat to Can edit. There, too, the owner sees a command and not what is inside a script, and builds and tests in the folder run unasked. If a login of `agent` may have leaked, sign it out at the provider.
- **A level does not reach back**: a command that already runs goes on after a switch, and a file or a setting written at a looser level stays. A chat does not read the folder's `.claude/settings.local.json`, but it does read the `agent` user's own `~/.claude/settings.json`: a rule a script wrote there is overruled by Read only and Full access, Can edit honours it, and a hook written there runs in later sessions.
- **Codex closes its sandbox only between turns**: after a switch to Read only, the turn that runs can still write in its own folder until it ends (new requests are refused at once, the agent is told, and the page says so). Stop ends it.
- **Read only limits changes, not reading**: an agent can still read what the `agent` user reads where the provider allows it without asking, and what it reads goes to the model provider.
- **What a sandboxed Codex command can still read**: the sandbox limits writing and the network, not reading, so it reads what `agent` reads, the model logins among them. Without network it cannot send them anywhere unasked, but what it prints goes to the model provider and into the chat (where known credential shapes are removed).
- **Switching a chat's provider sends the conversation to the other vendor**: the record handed to the new agent is Holt's stored, redacted events. It is marked as history, which a model may still not heed; the sandbox, the guard and the approvals do not depend on that.
- **A command can outlive Stop** in a Codex chat if it clears its environment: Codex 0.172.0 does not end sandboxed commands itself, and the runner finds them by a marker they inherit. It stays inside its sandbox (or was approved), until `holt-chat` restarts.
- **Running work detection uses `HOLT_SESSION_ID` as a display hint, never a security boundary**: all chats share the `agent` UID, so an agent can unset `HOLT_SESSION_ID` to hide a background command or forge another chat's id to appear under that chat. The broker reads latest output only from regular files (`S_ISREG` before and after `O_RDONLY | O_NONBLOCK | O_NOCTTY | O_CLOEXEC`, bounded to 4 KiB) so a FIFO or device cannot block it, and treats command text and output as untrusted: redacted of credentials and control or bidirectional-override characters, cut to size, kept out of audit rows and phone alerts, and rendered strictly as React text nodes (`server/src/chat/work.ts`, `server/tests/chat-work.test.ts`, `web/tests/RunningWork.test.tsx`, `web/e2e/chat-running-work.spec.ts`). `POST /api/sessions/:id/work/:workId/stop` sits behind owner sign-in, exact `Origin`, and interactive-session checks (`server/tests/boundaries/auth.test.ts`), is audited as `chat.work_stop` (ids and result only), and the broker opens a `pidfd` and re-checks UID, start time and chat id immediately before signaling only that entry's process group (or its own subtree when inside a runner's group), preventing PID reuse or signaling unrelated processes (`deploy/tests/test_chat_work.py`).
- **Owner shell is as powerful as the owner (and `holt` is high-trust)**: when `[owner_shell] enabled = true`, it opens an interactive shell as the owner with the owner's `gh` login and SSH keys; Publish (#23) has no enable flag and runs a fixed `ownerctl publish` flow as the owner (`deploy/tests/test_publish.py`, `deploy/verify-boundary.sh`), reading the clone only as bytes through folders it holds open and never writing in it (`agentctl publish-record` does that, as `agent`). Because `holt` holds sudoers bridges to `ownerctl`, a compromised `holt` process could invoke any installed `ownerctl` rule. `provision.sh` installs the shell's sudoers rule and unit only while the shell is enabled and removes the rule once it is turned off, so until it has run again only the server's `enabled = false` check stands between `holt` and a shell that was on before. The shell has whatever the owner's login has, `sudo` included. Web callers of the shell are gated by default-off config, a sign-in the box vouched for less than 12 hours ago and the `.git` workspace audit; Publish adds text checks, an explicit confirmation and a check against GitHub's real default branch (`server/tests/publish.test.ts`, `deploy/tests/test_publish.py`).
- **Publish can add commits to a pull request that is open already, without a text to check** ([operations](operations.md#a-pull-request-that-is-open-already)). `holt` gives `ownerctl` only its number. `ownerctl` asks GitHub with the owner's login whether it is open, the owner's own, from this branch of the owner's fork and into the reviewed base, and refuses a title or a text that comes with it. All checks of the clone, the reviewed commit and the commit messages stay, and nothing is forced (`deploy/tests/test_publish.py`). A compromised `holt` gains nothing by it: it could already push such a commit to a new branch.
- **Changes shows repository text only to the signed-in owner** ([operations](operations.md#reading-changes-in-a-chat)). The session's stored clone location selects the folder. The agent socket has no access. As in Publish, Git runs as `agent` with a private Git directory, offline and without the clone's program settings. Changes builds its own tree and reads working files through pinned descriptors without following symlinks. The browser requests only IDs from the comparison and renders the returned text, including highlighted tokens, as text nodes. Holt's redactor removes known credential shapes and loaded secrets.
- **A tap approves one call, and the owner reads what the agent chose to write**: the card shows the command or the diff as text, cleaned of credentials and cut to a size, but a long or disguised command can still mislead. An approval lets that one tool call run as the `agent` user inside its clone, under the Unix split and the guard, and is not remembered.
- **The choice of a subscription trusts the same readings** (#70): a dishonest agent that writes a false reading can make a job wait, go to another provider the owner allowed for that app, or start one of the matches the owner confirmed for left over quota, whose runs are then measured by false numbers too. It cannot reach a provider that was not allowed, start anything the owner did not ask for, or read a job. The provider is picked from the app's own list and the owner's ticks each time, each choice is in the audit log before the job starts, and using quota up before a reset is off by default (`server/tests/quota.test.ts`, `server/tests/arena-match.test.ts`).
- **The quota reserve is a budget, not a barrier** (#124): readings come from logs the `agent` user can write, from the owner and from paired usage devices, so a dishonest agent can hide how much it used. A good reading also keeps the work going after two hours, when the owner is alerted. A browser page left open counts as watching, and a terminal session or a command left running is only reported, not paused.
- **Compromised tailnet login or stolen paired device**: protected tailnet routes require both the allow-listed Tailscale login and a valid `__Host-holt_session` cookie. A stolen paired owner device satisfies both checks until revoked via `holt-admin revoke`. The local listener requires the kernel UID and a valid session cookie. A 12-hour limit on the age of the box's own sign-in (`verified_at`) gates the owner shell and Publish (`server/tests/publish.test.ts`, `server/tests/boundaries/auth.test.ts`, `server/tests/devices-pairing.test.ts`).
- **A stolen browser that was paired on the box can add others**: until it is signed out, it can make up to five codes an hour. Any device added with one still needs the owner's tailnet identity, cannot add further browsers and is no fresher for the owner shell or Publish. Revoking the stolen browser (via **System → Devices** or `holt-admin revoke`) recursively revokes every device paired from it and invalidates their unused codes in the same transaction. Such a cookie can also sign the owner's devices out; `holt-admin pair` on the box gets back in.
- **The `holt` service runs with group `agent`** (`SupplementaryGroups=agent`, #18) so that it can give `agent.sock` to that group: a compromised `holt` process can read what is group-`agent` and not private (nothing today beyond the public agent CLIs in `/opt/holt/agent-cli`; `/home` is hidden by `ProtectHome=yes`, the clones are group `contrib` and `/srv/holt/tmux` is `0700 agent`). It does not widen what `agent` can reach: `agent` can still only open `agent.sock`, which serves `POST /internal/agent-event` and `POST /internal/permission-request` alone.
- **Hook tokens are readable by every session of the agent user** (#18, #14): each `HOLT_SESSION_TOKEN` is in its session's environment, and concurrent host sessions share the `agent` UID, so one can read another's and post events (waiting, finished, activity) in its name, until Podman isolation (planned, #29). Events only move a session between `running` and `waiting` and can send the owner the fixed notification texts, rate limited to 1 per session and kind a minute and 30 an hour; they carry no briefing text and start nothing.
- **Unrestricted outbound network from agent sessions**: a prompt-injected agent can still exfiltrate anything it can read (cloned code, exported briefings, its model login) to any host reachable over outbound network (accepted; the Podman runtime planned in #29 keeps default outbound access and no allow-list proxy is planned).
- **Applier sends private inputs to the selected model provider**. Provider-side retention follows the owner's account terms. The local runner turns off CLI session persistence and prompt history and discards diagnostics, and writes no document to disk (`deploy/tests/test_applier.py`). Chat sessions in `holt-chat.service` run as the same `agent` UID with Bash and network. While a request runs (up to 5 minutes each, up to five for one Prepare) such a session, if prompt-injected, could open the runner's or the CLI's pipes through `/proc/<pid>/fd`, which the kernel allows a process of the same UID, and race the reader for the text. Yama's default `ptrace_scope=1` blocks reading their memory. `holt-chat.service` sets `LimitCORE=0`, a hard limit the same UID cannot raise, so such a session cannot crash the runner or the CLI to get their memory written out as a core dump (`deploy/systemd/holt-chat.service`, `deploy/verify-boundary.sh`). Only a separate UID for document runs closes this (`docs/decisions/app-boundary-gaps.md`).
- **A flaw in the kernel is not covered by the LaTeX sandbox**. The compiler shares the machine's kernel. A document that used a flaw in pdfTeX and then one in the kernel, through the system calls the filter leaves open, could get out. The kernel and Python get Ubuntu's security updates. TeX Live is in Ubuntu's `universe`, where fixes come late or not at all, so the sandbox assumes that pdfTeX can be taken over.
- **Transcripts may contain private text**: live terminal output and raw transcripts in `/srv/holt/transcripts/<id>.raw` (mode `0700`, owned by `agent` until archival; not under `/home/agent`, because `holt.service` sets `ProtectHome=yes`) can capture private text or secrets, can be read or altered by later `agent` sessions before cleanup, and archival redaction may miss novel patterns (the audit log is the tamper-evident record). The kept copy is `/var/lib/holt/archive/<yyyy>/<id>.log.gz`, mode `0600`, owned by `holt`.
- **An unsent message stays in the browser**: the text typed on New chat is kept in that browser's local storage, as plain text, until it is sent or emptied. Anyone who can use that browser profile can read it, as they could read the chats themselves while it is signed in. It never holds attachments, and nothing is sent to the server.
- **A paired usage device can write usage numbers**: a stolen laptop token, until `holt-admin revoke`, can add made-up usage rows and Codex readings under its own label, which skews the totals, estimates and limit alerts. It cannot read anything, start anything or overwrite rows the box logged (a repeat is a duplicate; only a Claude message with more output tokens replaces a stored one). Message ids it sends could link a row to a provider session for someone who also has the provider's logs; they are stored only in Holt's database. Logs from another account on the laptop are kept out only by the owner's `exclude_path_globs`.
- **Holt shows GitHub's and the scout's text as written**: Holt removes credentials from its errors, logs, audit rows and kept transcripts, but the titles of workflow runs and the text of scout items are relayed unchanged. Holt never writes its own tokens there; a token someone else put into that text would be shown to the signed-in owner.

## 7. Out-of-scope threats

- Physical or root access to the mini PC.
- A compromised GitHub account.
- A compromised Tailscale control plane.

## 8. Last verified

- **Date:** 2026-12-16
- **Commits:** Holt `20fd92f` (with `/metrics` of #80) with the boundary tests and this document of #27 on top (`pnpm test:boundaries` and `scripts/check-threat-model-links.sh` pass); `oss-scout` `dce9fb7` (`guard/guard.py` run by the guard test, `contract/act-dispatch.json` and `worker/src/index.js` compared by the allowlist test).
- **Not verified here:** the rows that rest on `deploy/verify-boundary.sh` describe an installed box. Run it on the box after every deploy; CI has no `holt`, `agent` or Tailscale to run it against.
