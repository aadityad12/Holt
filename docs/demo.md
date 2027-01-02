# The demo

## Interactive walkthrough

Choose **Try the demo** on the published site. The walkthrough runs entirely
in your browser. You can also save the page as a single HTML file for offline use.

Read the sample issue, edit `src/map.json` in Scout and choose **Run checks**.
Open **Changes** to review your own diff. On a phone, switch between **Issue**,
**Code** and **Chat** with the bottom bar. Hints are scripted. Nothing is sent
to GitHub or a model. Resetting or reloading clears your edits.

To build the same standalone file from a checkout with Node 22 and pnpm, run
`pnpm install --frozen-lockfile`, `pnpm --filter @holt/shared build` and
`pnpm --filter @holt/web build:scout`. Open `docs/site/demo.html` directly.

## Local app

Run the full interface with made-up data on your own computer. It needs no
provider login, Tailscale or `sudo`.

## Run it

```bash
pnpm install
pnpm demo
```

It builds the web app, starts Holt and prints a private sign-in link. Open it
in a browser on the same computer. Anyone on that computer with the link can
sign in while the demo is running.

Press Ctrl+C to stop the demo and delete its data.
pnpm may print `ELIFECYCLE Command failed` after Ctrl+C. That is pnpm's note
about the signal; the demo stopped cleanly.

`pnpm demo --port 4800` picks the port. The default is any free one.

The demo refuses to start as `root`, `holt` or `agent`. Run it as your own user,
in a clone of Holt.

### Troubleshooting

- **Wrong Node.js or pnpm version?** In the Holt folder, run `node --version`
  and `pnpm --version`. The [README](../README.md#try-it-locally) requires
  Node.js 22.12 or newer in the 22.x line. Switch to that version, then run
  `corepack enable` to use the pnpm version pinned in
  [package.json](../package.json) under `packageManager`. Check both versions
  again, then rerun `pnpm install` and `pnpm demo`.
- **Port already in use (`EADDRINUSE`)?** Run `pnpm demo` without `--port`
  to let Holt pick a free port, or choose another with `pnpm demo --port 4801`.
- **Switching browser profiles?** Open the link from the running demo's
  terminal in the new profile. The address in the browser after sign-in
  won't sign in another profile. If you lost the link or need a fresh one,
  press Ctrl+C and run `pnpm demo` again. This resets the demo data and
  invalidates the old link. Open the newly printed link in the profile you want.

## What it is

The real server and the real web app. `demo/src/demo.ts` calls the same
`startServer` an install runs, on a fresh SQLite file in a new temporary
folder, with all migrations. The data is put in through Holt's own routes and
services wherever they exist: projects, chats and pick sessions, Applier roles
and their Prepare runs, Inbox items and their summaries, usage pushes, limits,
plans and Arena setups. What happened earlier in the week is then dated back.
The rest (chats that ended, History, the Arena matches, usage counts) is
written as rows of the same tables.

What would leave the computer or start a process is replaced, in
`demo/src/fakes.ts`:

| In a real Holt                    | In the demo                                                                 |
| --------------------------------- | --------------------------------------------------------------------------- |
| Claude Code and Codex in chats    | A scripted runner (`demo/src/chat-runner.ts`), through the real chat events |
| Commands a chat left running      | Scripted entries from `demo/seed/chats.toml`; Stop ends them in memory only |
| Applier and Inbox model runs      | Scripted answers from `demo/seed/documents.toml`, checked as real ones are  |
| `sudo agentctl`, tmux, the clones | Answers from the seed; terminal sessions do not start                       |
| Changes (`agentctl changes`)      | The diffs in `demo/seed/chats.toml`                                         |
| The editor (`agentctl file-*`)    | The files in `demo/seed/files.toml`; edits are kept in memory only          |
| Publish (`ownerctl publish`)      | The real screens, then "Demo: nothing was sent"                             |
| GitHub, Scout sync, ntfy          | Refused; Scout's data is `demo/seed/picks.toml`                             |
| The followed pull requests        | Answers from `demo/seed/pulls.toml`                                         |
| Tailscale sign-in                 | A private sign-in link valid for the current demo run                       |
| Agents in the Arena               | Runs that take a few seconds and say that they are made up                  |
| The LaTeX compiler                | A plain PDF of the document's text                                          |
| Reading a job link in the Applier | Not opened; the role is added and waits for the posting's text              |

A small "Demo" label is always at the top of the page. Every scripted chat
answer says that it is scripted.

### What it keeps of Holt's protections

- It listens on `127.0.0.1` only, never on a socket or address of an install.
- A request whose `Host` is not exactly the printed `127.0.0.1:<port>` is
  refused, so another name that points here (DNS rebinding) gets nothing.
- Holt's own rules then run on every request: a request that changes something,
  and every WebSocket, must come from the printed origin, and everything but
  the sign-in link needs the session cookie it set.
- It never reads `/etc/holt`, `/srv`, `/run/holt`, a provider login or a real
  database, and sends nothing out of the computer.
- Nothing of it is part of a release, and no setting, variable or flag of an
  install turns any of it on (`demo/tests/release.test.ts`).

## Change the data

Everything shown is in `demo/seed`, as TOML files to read and edit:

| File                  | What it holds                                                    |
| --------------------- | ---------------------------------------------------------------- |
| `holt.toml`           | The made-up owner, their Scout repositories, notes and providers |
| `projects.toml`       | Projects and their notes                                         |
| `chats.toml`          | Chats, what was said in them, their Changes, and visitor replies |
| `files.toml`          | The files in a chat's editor                                     |
| `picks.toml`          | Scout's dashboard: picks, briefings and pull requests            |
| `pulls.toml`          | The followed pull requests, as GitHub would have them            |
| `applier.toml`        | My profile and the roles in the tracker                          |
| `documents.toml`      | What the scripted model answers to the Applier and the Inbox     |
| `inbox.toml`          | Inbox items                                                      |
| `usage.toml`          | Four weeks of token counts, two subscriptions and their limits   |
| `arena.toml`          | Four setups, a task and six matches between them                 |
| `arena-evidence.toml` | What some of those runs left behind                              |
| `history.toml`        | Sessions that were cleaned up                                    |

Times are relative to when the demo starts (`"2d 3h"` is two days and three
hours ago, `"in 4h"` four hours from now), so the demo never looks old. A
mistake in a file stops the demo with the file and the field.

Every name in these files is invented: the person, the employers, the
repositories, the issues and the devices. Keep it that way.

## Screenshots

```bash
pnpm demo:screenshots ~/holt-shots
```

Starts its own demo and takes the README's screenshots at 1440×900, in light
and dark: a chat with a working agent, a command left running after a turn,
Picks, Changes, Usage, Applier and Inbox. Then it stops the demo again.

## Video shot list

About 100 seconds. Start `pnpm demo`, open the link in a browser window of
1440×900, dark theme, and start on New chat.

| #   | Screen                             | Action                                                            | What to say                                                                                               | Seconds |
| --- | ---------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------- |
| 1   | New chat                           | Hold still on the page.                                           | "Holt runs Claude Code and Codex on your own server, and you drive them from any browser or your phone."  | 8       |
| 2   | Chat "Keep hot tiles in the cache" | Click it in the side bar. Scroll slowly through the tool calls.   | "Here an agent is fixing a cache in a project. You see every file it reads and every command it runs."    | 12      |
| 3   | Changes of that chat               | Click Changes, open `src/cache/tile-cache.ts`.                    | "Changes shows what it changed, file by file, without leaving the chat."                                  | 10      |
| 4   | Chat "Retry 503s with backoff"     | Open it. Point at the approval card, click Approve once.          | "When it wants to run something you have not allowed, it asks. You approve from here or from your phone." | 12      |
| 5   | Picks                              | Open Picks, click "Tiles at the antimeridian render with a seam". | "Scout finds open-source issues that fit you, with a briefing and a plan."                                | 12      |
| 6   | Chat on otterpoint/tidecal#84      | Open it, click Publish…, Review and publish, Publish now.         | "When the work is done you review the pull request and publish it yourself. This demo sends nothing."     | 14      |
| 7   | Usage, then Limits                 | Open Usage, then the Limits tab.                                  | "Usage shows what your subscriptions would cost at API prices, and how close you are to their limits."    | 10      |
| 8   | Applier                            | Open Applier, then the Harbourline role.                          | "Applier tracks job applications, scores how well you fit, and drafts a resume from your own facts."      | 12      |
| 9   | Inbox                              | Open Inbox.                                                       | "Save a link or a thought from your phone; Holt sorts it for later."                                      | 6       |
| 10  | Any chat                           | Type "What next?" in the Spring planting plan chat and send it.   | "It all runs on a small box you own. Everything here is made up; pnpm demo runs it on your computer."     | 6       |
