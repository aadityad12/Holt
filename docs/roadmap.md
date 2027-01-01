# Roadmap

## Next release

### v0.3 · Easier setup

**Goal** — A first-time user can explore Holt, set up a host and complete a real task from two devices without help from a maintainer.

- [ ] Let visitors explore a sample workflow before installing anything or signing in.
- [ ] Simplify installation. Check prerequisites and explain firewall changes before modifying the host.
- [ ] Guide a new owner through first launch and a [read-only task](getting-started.md#3-run-a-first-read-only-task).
- [ ] Make it easy to connect one provider and confirm that it works.
- [ ] Guide the owner through [pairing a phone](getting-started.md#4-pick-it-up-on-another-device) and reopening the same task.
- [ ] Explain what failed and how to resume safely after an interrupted setup.

The setup scripts and screens for these steps are built, but are not in a release yet (0.2.3 does not have them). Nothing is checked off until someone new has done it as below.

Rehearsed on clean virtual machines, with a stand-in for Tailscale: a guided install on Ubuntu 24.04 over SSH, stopping it at the Tailscale sign-in and going on, the firewall trial with its automatic undo, every boundary check, pairing a browser and then a phone from that browser, a test alert, and an upgrade from 0.2.3. Still to do: the same with a real Tailscale account, a provider sign-in with the read-only task, and a real phone.

**How we'll verify it** — Ask someone new to start on a clean, supported Ubuntu host using only the public instructions. Watch where they get stuck, including how they recover from a missed prerequisite. Check off each step once verified.

<!-- Keep the "Next release" heading stable for incoming links. When a release ships, record shipped changes in CHANGELOG.md, review unfinished items and replace the version, goal, checklist and verification plan here. -->

## What Holt is

Holt brings all your AI subscriptions into one place on an always-on Ubuntu mini PC, and hosts **apps** on top of them. Each app does one kind of work and has its own panel in the web app. Your laptop and phone are only screens: you start work, close the lid, and it keeps going. You can watch, answer and approve from any of your devices. The full picture is in [vision.md](vision.md).

Holt opens into a plain chat with any model you have. Around it are apps with screens of their own: OSS Scout (open source contributions), Applier (job applications), Usage (usage, cost and limits) and Arena (agent setups side by side on the same task).

Safety comes before features. The server and every secret belong to one Unix user, `holt`. The agents run as a second user, `agent`, which has no GitHub write login. A guard hook blocks GitHub writes and pushes from agent sessions. Every action is written to an append-only audit log. The server listens only on a local Unix socket, and Tailscale sits in front of it. Holt is open source under the MIT license.

## Current status

See the [changelog](../CHANGELOG.md) for shipped features. Version 0.2.0 includes Gemini, unattended work, Applier link reading and Scout pull request tracking. Separate containers for each session and a format for custom apps remain planned.

## Original release plan

We build for the owner's own weekly use first, then for someone who wants to understand Holt in two minutes, then for other people who install it. Only the first release has a date. After that, the order matters and dates would be guesses.

### v0.1, the first public release: Sunday 2026-12-27

An early version. Someone can understand it in two minutes, and a determined developer can install it.

1. **Try what is merged on a real box:** general chat, attachments, projects, permission levels, Inbox and Arena. Fix what breaks.
2. **Applier:** the role tracker, Prepare, the fit score and My profile ([#120](https://github.com/aadityad12/Holt/issues/120)), and LaTeX resumes with a compiler, a PDF view and a download ([#121](https://github.com/aadityad12/Holt/issues/121)).
3. **Install:** no values specific to one owner in the code, and an installer tested on a clean Ubuntu machine ([#31](https://github.com/aadityad12/Holt/issues/31)). If it is not solid in time, v0.1 still ships and calls installing experimental.
4. **Demo:** Holt running on made-up data ([#122](https://github.com/aadityad12/Holt/issues/122)), a short video ([#40](https://github.com/aadityad12/Holt/issues/40)) and a README that states the limits ([#25](https://github.com/aadityad12/Holt/issues/25)).

No other feature goes into v0.1. The owner publishes it.

**Known limits of v0.1.** Agent sessions share one locked-down Unix user and do not each have a container ([#29](https://github.com/aadityad12/Holt/issues/29)). Chats use Claude Code and Codex only. OSS Scout needs a data repository of your own, so it is optional.

### 0.1.x updates

[0.1.1](../CHANGELOG.md) focuses on the interface and setup. Keep subsequent usability fixes on the 0.1.x line so they can ship independently of new provider support.

### 0.2

Add Gemini subscriptions alongside Claude Code and Codex ([#126](https://github.com/aadityad12/Holt/issues/126)). Gemini is not included in 0.1.1.

### Work tracked across releases

1. **Unattended work** that runs until it is done, blocked or over budget ([#124](https://github.com/aadityad12/Holt/issues/124)), then jobs that go to the subscription with room and use quota before it resets ([#70](https://github.com/aadityad12/Holt/issues/70)): both built, for the version after v0.1. Applier and Inbox can move to another subscription once their documents run on more than Claude Code.
2. **Applier:** discussing a highlighted line, reading links, and Save to Holt from the laptop ([#123](https://github.com/aadityad12/Holt/issues/123)): built, for the version after v0.1.
3. **Scout follows a pull request until it is merged** ([#127](https://github.com/aadityad12/Holt/issues/127)): built, for the version after v0.1.
4. **A container per session** ([#29](https://github.com/aadityad12/Holt/issues/29)).
5. **Agents in the same project coordinate** ([#125](https://github.com/aadityad12/Holt/issues/125)).
6. **The app format,** so owners can add their own apps ([#67](https://github.com/aadityad12/Holt/issues/67)).

A number beside Scout, on every page, counts the pull requests and chats that wait for you there.

### Later, no order

- **Studio:** a place to write posts from your own work, for a blog first and then other sites.
- **Paper Reader:** a paper beside its explanation, with notes pinned to passages.
- Arena's tuning step ([#68](https://github.com/aadityad12/Holt/issues/68)), the model gateway ([#37](https://github.com/aadityad12/Holt/issues/37)), context management with Accordion ([#38](https://github.com/aadityad12/Holt/issues/38)) and project memory ([#39](https://github.com/aadityad12/Holt/issues/39)).
- The Arena exchange ([#71](https://github.com/aadityad12/Holt/issues/71)), our own private network ([#33](https://github.com/aadityad12/Holt/issues/33)), retiring the old phone dashboard once Holt has proven it can replace it, and a C++ terminal core only if measurements ask for it ([#41](https://github.com/aadityad12/Holt/issues/41)).

## Ideas we are not doing now, and why

Each entry says what the idea is, why we are not doing it now, and what would change that.

### Kubernetes
- **What it is:** software that schedules and runs programs across many machines.
- **Why not now:** Holt runs on one machine for one owner. Kubernetes would add a cluster to install, update and secure, to solve a scheduling problem we do not have. systemd already starts and restarts Holt's services.
- **What would change it:** Holt having to run across several machines, and systemd units on each no longer being enough to manage them.

### Building our own private network now
- **What it is:** replacing Tailscale, the private network that links the owner's devices, with a network we run ourselves.
- **Why not now:** a private network is a product by itself. It needs key distribution (devices learning and trusting each other's keys), a way through home routers so two devices can reach each other directly, and relay servers for when a direct path fails. That is a large project that would push out the apps. The server listens only locally, so the swap later replaces what sits in front of it and not the server. The design is logged as Holt #33 and it stays a design until then.
- **What would change it:** the items under Next being done and the design in Holt #33 showing an option that fits in a fixed time box, or Tailscale becoming unavailable or unacceptable for Holt's use.

### A native Android app before the web app falls short
- **What it is:** a separate Android app, written in Kotlin, instead of the installable web app.
- **Why not now:** the web app has every feature on every device and needs no extra tools. A native app needs the Android SDK, app signing and a second code base. Whether the web app actually falls short on a phone is not known yet. This is Holt #32.
- **What would change it:** at least four weeks of daily use with dated notes showing a problem a wrapper would fix, such as the soft keyboard dropping characters in the web terminal more than once a day or the connection being lost every time the screen locks.

### Wrapping the apps in Tauri first
- **What it is:** Tauri is a toolkit that packages a web app as a desktop or Android app.
- **Why not now:** the installable web app already gets its own Dock icon on the Mac and a home screen icon on Android. Tauri adds a Rust toolchain and signing, and its Android side was judged costly for the gain. It would come after the same evidence as above (Holt #32), not before it.
- **What would change it:** the evidence rule above showing that a desktop shell fixes something the web app cannot.

### Firebase or UnifiedPush push notifications
- **What it is:** two ways for a server to push alerts to an Android app. Firebase is Google's service. UnifiedPush is an open standard that needs a separate distributor app.
- **Why not now:** Holt uses ntfy, a small notification service we host ourselves, and the stock ntfy Android app. It needs no Google project and no custom app. Its known limit is that alerts can be late when Tailscale is off or the phone saves battery, and we document that.
- **What would change it:** measured late or missed alerts that setting the app to unrestricted battery use does not fix, or a native app existing for other reasons.

### Embedding Tailscale inside the server (tsnet)
- **What it is:** tsnet is a library that lets a program join the Tailscale network as its own device.
- **Why not now:** it would make the server itself a network node and tie it to Tailscale's code, which makes replacing Tailscale harder. Today `tailscale serve` and a local identity lookup do the same job from outside the server, and only one small file in Holt knows about Tailscale.
- **What would change it:** `tailscale serve` losing a feature Holt needs, with no other way to get HTTPS and the caller's identity.

### Generated API clients (OpenAPI codegen)
- **What it is:** writing the server's API as a specification file and generating client code from it.
- **Why not now:** there is one server and one client in the same repository. A small hand-written typed client that shares its schemas with the server is less to maintain than a specification and a generator.
- **What would change it:** a second client in another language, or other people building against the API.

### An app format designed before the apps, or an app store
- **What it is:** two related ideas. The first is writing down the app format (the manifest, the services an app may use, the panel) before real apps need it. The second is a store or one-click install of apps other people wrote.
- **Why not now:** Holt will have an app format, so an owner can add apps in their own folder without changing Holt's code (see [vision.md](vision.md)). A format designed in the abstract gets its boundaries wrong, and every later change to it breaks the owner's own apps. So OSS Scout and Usage are built first, behind a clean module boundary inside Holt. Applier is built second, and because it is not coding work it will show what that boundary got wrong. A store is a different matter: it would load code the owner did not write or read, with access to their subscriptions and tokens, which is the main risk the [threat model](threat-model.md) exists to keep out. Narrow extension points inside the core, such as providers and the context transform the gateway calls, are chosen by name from a fixed list in config and are not apps.
- **What would change it:** for the format, two in-tree apps needing the same service through the same boundary, which is planned under Next. For a store, nothing on a date. It would need per-app sandboxing that the per-session containers prove can hold, and outside owners asking for it after launch.

### The Arena exchange before launch
- **What it is:** a public repository where owners can choose to share an Arena setup, its skills and its results for a task, so others can compare, reproduce and copy what works (see [vision.md](vision.md)).
- **Why not now:** it needs other people running Holt, and it needs Arena's tasks, checks and numbers to be stable first. A shared result is only worth something if the same task gives comparable numbers on another person's box. Shared skills and task check code also have to be read before they run, and that flow should be proven on the owner's own setups first.
- **What would change it:** Arena results on the owner's own Holt that repeat within their stated ranges, the public launch, and at least one other owner running Arena tasks.

### Chasing a user-count target
- **What it is:** setting a goal for installs, stars or users.
- **Why not now:** the product has to be solid first. Holt has no telemetry, so it could not count users honestly anyway, and a number to chase pushes features ahead of security and reliability.
- **What would change it:** nothing on a date. We revisit it only after another person has installed Holt from the docs on a fresh machine, the README is accurate, and the launch is done.

### Writing the server in Go
- **What it is:** building the server in Go instead of TypeScript on Node.
- **Why not now:** the owner reviews TypeScript, Python, C++ and Kotlin well and does not yet review Go. The one special reason for Go, embedding Tailscale, is gone. Node has the standard PTY library, and the Claude Agent SDK ships for TypeScript.
- **What would change it:** a measured speed problem that cheaper TypeScript fixes cannot close, in which case the planned answer is a small C++ process for that one path, or the owner becoming fluent in Go and a concrete benefit showing up.

### Moving the nightly scan onto the mini PC
- **What it is:** running the scout's nightly scan on the mini PC instead of in GitHub Actions.
- **Why not now:** Holt holds only two narrow GitHub tokens, and the posting token stays in the data repository's Actions secrets so that the agent box cannot post. The scan writes the data branch, so running it on the mini PC would put a write token on the box. The scan also keeps running when the home internet or power is down.
- **What would change it:** GitHub Actions limits or terms making the scan unreliable. Even then it would run as its own unprivileged user with its own token, never with Holt's.

### Retiring the existing phone dashboard before Holt has proven parity
- **What it is:** turning off the current dashboard page and its tap-to-act routes at me.aadityad.dev.
- **Why not now:** it works today, including on a phone. Holt has to do the same job first. The gate is written down in oss-scout #16: a completed parity checklist, 28 days in a row of daily use with no need for the old page, matching explanations for failed sends, and a tested way to roll back. The emails and the public page stay either way.
- **What would change it:** all four parts of that gate passing.

### The rule "no feature we cannot measure"
- **What it is:** a principle, not a project. A feature that claims to save money, time or effort is kept only if we also build the measurement that shows it does. Examples are the speed numbers, the usage and cost meter, and the evaluations of agent setups.
- **Why we hold it:** it keeps claims honest and stops features from staying because they feel useful. It also gives the project numbers it can show.
- **What would change it:** it applies to claims about benefit. Security controls are not measured but tested, with tests that prove a blocked action stays blocked, so they are outside this rule. We would drop the rule for a feature only if measuring it cost more than the feature.

### A separate app that asks several models for a second opinion
- **What it is:** a screen that sends one question to several models and compares their answers.
- **Why not now:** it works about as well as a skill in a normal chat, so it does not need an app (see "What makes something an app" in [vision.md](vision.md)). Checking belongs inside the apps where a mistake costs something, such as Applier checking a resume against the profile.
- **What would change it:** using such a skill every week and missing a history of the answers and how they turned out.

### Submitting job applications automatically
- **What it is:** Applier filling in and sending applications by itself.
- **Why not now:** a mistake goes out under the owner's name, and many job sites forbid automated applications. Applier prepares and the owner sends.
- **What would change it:** nothing we expect.
