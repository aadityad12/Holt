# Vision

This document explores a possible design for Holt. For what works today, see the [user guides](README.md) and [changelog](../CHANGELOG.md).

## The idea

Holt is a self-hosted workspace for building and running personal applications powered by the AI subscriptions you already have. Today, Holt ships with built-in tools. A way to install independently developed apps is still an open design question.

The goal is to keep the work useful when you switch models or devices. Holt stores chat history on your host. When you change providers, the incoming agent gets [a limited record of recent activity](operations.md#chat-sessions). Long conversations can lose earlier details. We want people to have more control over what carries across chats and what stays private to a project.

## Who it is for

Our starting point is developers who want to follow a task across devices, especially open-source contributors. The same setup can serve other kinds of work. Applier, for example, keeps a profile and tracks individual applications.

## How it fits together

Think of a phone. The operating system handles the shared, hard parts: the network, notifications, permissions, the camera. Apps use them and do one job each. In Holt, the **core** is the operating system and the **apps** are the apps.

```
  laptop / phone  (only screens)
          |
     Tailscale
          |
  +---------------------- your always-on box -------------------------+
  |                                                                    |
  |   Apps     Chat   OSS Scout   Usage   Arena   Applier   Accordion  |
  |            ----------------------------------------------------    |
  |   Core     providers . sessions . scheduler . approvals . audit    |
  |            secrets . workspaces . notifications . usage records    |
  |                                                                    |
  |   Agents run as the locked-down `agent` user                       |
  +--------------------------------------------------------------------+
```

### What the core provides

- **Providers.** Connections to each AI subscription or API key through the official tools: Claude Code, Codex and Gemini through the Antigravity CLI. Each owner signs in with their own accounts.
- **Sessions.** Starting, watching and stopping an agent, in a terminal or a chat view, from any device.
- **Scheduler.** Run a job at a time ("every night at 9pm") or when something happens.
- **Approvals.** Anything that leaves the box, such as posting, pushing or submitting, waits for your tap. An app can ask for approval. It cannot skip it.
- **Audit log.** Every action is recorded, append-only.
- **Secrets.** Tokens are held by Holt's own user, never by the agents.
- **Workspaces.** Isolated folders, one per piece of work.
- **Notifications.** Phone alerts when an agent or an app needs you.
- **Usage records.** How many tokens each session used, the dollar value of that at API prices, and how close each subscription is to its limits.

### What an app is

One proposed format is a folder with three parts:

1. A **manifest**: its name, what it does, and the permissions it needs. For example: "may start agents in workspaces it creates", "may ask for approval to post to GitHub", "may read the folder `~/career-docs`".
2. **Server logic**: its jobs, schedules and data.
3. A **panel**: its page in the web app.

In this design, Holt would check every app against its manifest. This is not because the owner is distrusted. Agents write a lot of app code, and a permission list is cheap insurance against an app doing something nobody meant it to.

We say **app** for the things you use and write. Two smaller extension points exist inside the core, and each is named for what it does: **providers** (connections to model services) and **context transforms** (code that shortens a conversation before it is sent, see [#38](https://github.com/aadityad12/Holt/issues/38)). We avoid the word "plugin", because it suggests installing strangers' code, which Holt does not do.

### What makes something an app

A saved prompt works well for a repeatable instruction such as “review this patch for missing tests.” A contributor following six pull requests also needs to know which ones have new comments, which checks failed and which changes are waiting for review. That ongoing record and the ability to act on it are good reasons to give OSS Scout its own screen.

So the general chat stays plain and is not filled with buttons that only wrap a prompt. Some things are not apps either: the Inbox is a way in that hands items to the right place, and using up spare quota belongs to the core.

## The apps

| App              | What it does                                                                                  | Status                                                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Chat**         | Talk to any model you have, through its official tool, for anything.                          | Built, being tried on a real box                                                                                                                                         |
| **OSS Scout**    | Finds and prepares open source contributions each night. You tap to send.                     | Built. It follows what you send until it is merged                                                                                                                       |
| **Usage**        | Shows usage, cost and limits across all your subscriptions, and helps you plan around them.   | Built                                                                                                                                                                    |
| **Arena**        | Runs the same task on several agent setups and compares results, usage and cost.              | Matches built, being tried on a real box ([#66](https://github.com/aadityad12/Holt/issues/66)). Rankings, blind votes and own tasks are built. Tuning later              |     |
| **Applier**      | Tracks the roles you apply to and prepares a fit score, a resume and a cover letter for each. | Drafting built. The tracker and LaTeX resumes are in v0.1 ([#120](https://github.com/aadityad12/Holt/issues/120), [#121](https://github.com/aadityad12/Holt/issues/121)) |
| **Accordion**    | Shows what an agent holds in context and folds old parts to keep sessions lean.               | Later ([#38](https://github.com/aadityad12/Holt/issues/38))                                                                                                              |
| **Studio**       | Helps you write posts from your own work.                                                     | Later                                                                                                                                                                    |
| **Paper Reader** | Shows a paper beside its explanation, with your notes.                                        | Later                                                                                                                                                                    |

### Chat

What Holt opens into. Pick a provider and a model and talk, with history kept on your box. There is one kind of chat, with three settings:

- **Place:** a project folder, or an empty folder of its own.
- **Started by:** you, or an app such as OSS Scout.
- **Permission:** Read only, Can edit or Full access, switched beside the message box. Pushing, posting and publishing stay behind your tap at every level.

A project can hold many chats. When one chat is already editing, the next one works in its own copy, and Holt never merges copies by itself. Chat runs through the official tools like everything else. It never reads a login token to call a model directly.

### OSS Scout

The scout ([oss-scout](https://github.com/aadityad12/oss-scout)) finds issues worth working on and prepares a draft each night. In Holt, a pick goes from "found" to "working on it" with one tap, and nothing is posted without your approval.

### Usage

Subscriptions do not send a bill per session, so it is hard to know what you are spending or when you will run out. The core collects usage from each session's logs and limit readings from each provider (see #34 to #36). The Usage app turns those into a dashboard:

- usage and API-equivalent cost by session, model, project, app and day
- how full each limit window is (for example a 5-hour window and a weekly one) and when it resets
- **runway**: "at this week's rate, the Claude weekly limit runs out Thursday afternoon"
- **value**: what your use would have cost at API prices, compared with what you pay for the plan
- phone alerts at limits you choose

The same records let the scheduler **route by quota**. When one subscription is near its cap and another has room, tonight's scheduled jobs go to the one with room. A window that is about to reset with quota left over is a good time to run Arena matches, because that quota would otherwise be lost.

### Arena

**The question:** for a given kind and size of task, which way of working gives the best result, which uses the least of your quota, and what is the trade-off between the two?

Public model arenas rank bare models on short prompts. Arena ranks **your whole setup on your own kind of work**, which is where skills, helper agents and orchestration make their difference. It grew out of [Temper](https://github.com/aadityad12/Temper), which compared one harness against the bare model on generated questions. Arena compares any setup with any other, on real end-to-end work, and counts usage as well as quality.

#### Setups, tasks and matches

A **setup** is everything that shapes how an agent works: the tool (Claude Code, Codex, pi, ...), the model and its effort level, the prompt or skill, and any helper agents with their own models. A setup is a small **recipe file**, so it can be saved, copied and changed. For example, setup A could be "a large model acting as orchestrator and reviewer, handing the coding to smaller helper agents, defined in a skill", and setup B "one strong model doing all the work directly".

A **task** is a fixed starting point, instructions, a way to check the result, a time limit, and a **size tier**:

| Tier | Example                                               | Typical use                         |
| ---- | ----------------------------------------------------- | ----------------------------------- |
| S    | Fix one bug, review a short diff                      | Cheap screening, many repeats       |
| M    | Add a feature to a small app                          | Everyday comparisons                |
| L    | Build and run a small app from a spec                 | Confirming a winner on real work    |
| XL   | A multi-part build that needs planning and delegation | When you need to know for big tasks |

Big tasks cost real usage, but sometimes only a big task answers the question. Orchestration, for example, is likely pure overhead on a small task and only pays off on a large one. So every tier is available, every result is reported for its own tier, and Arena shows the estimated cost of a run before it starts (from earlier runs of the same task when there are any). A good habit, which Arena suggests but does not force: screen setups on small tasks, then confirm the survivors on a large one.

Starter task kinds, each with its own way of checking:

| Kind                        | How the result is checked                                                |
| --------------------------- | ------------------------------------------------------------------------ |
| Bulk implementation (first) | Hidden tests, the app builds and runs, a penalty for needless complexity |
| Debugging                   | A planted bug and a failing test that must pass, with no others broken   |
| Refactor or migration       | Behavior unchanged (the existing tests still pass), the target reached   |
| Test writing                | Planted faults that the new tests must catch                             |
| PR review                   | Planted bugs found, false alarms counted                                 |
| Security review             | Planted vulnerabilities found, false alarms counted                      |
| Front end from a design     | Screenshot of the result next to the design, blind vote                  |
| Resume or writing review    | A rubric, plus a blind vote                                              |
| Ideation                    | Blind vote only                                                          |
| 3D or visual work           | A rendered image, blind vote                                             |

You can write your own tasks of any kind, and turn a piece of your own past work (the prompt and the starting commit) into a task, so the tests match what you really do.

A **match** runs two or more setups on the same task, each in its own copy of the starting point, with the same permissions, network access and time limit. Runs are unattended: if an agent asks a question, every setup gets the same scripted answer or none, so the match compares the setups and not your patience.

#### What a match reports

Arena records everything it can, and you choose the lens. Sometimes you only care about usage, sometimes only about quality, and often about both.

- **Result.** Automatic checks first. Where no automatic check fits, you vote **blind**: you see output A and output B without knowing which setup made which. A model can be asked to judge as well, from a different provider than the contenders where possible, but its score is labelled as a model's opinion and never decides on its own.
- **Usage, in every currency.** Tokens (input, output and cache), API-equivalent dollars, and **percent of your own plan's limits**. Percent is what matters to you and dollars compare fairly across providers, so both are shown. Percent can be pinned to a run only when nothing else uses that account at the same time. Setups on different accounts run side by side, and setups that share an account run one after the other.
- **Time and attention.** Wall-clock time, and how often a run stopped or needed help.
- **The trade-off view.** Every setup plotted by result against usage. The useful answer is often "C is 90 percent as good for a third of the quota", which picking one winner would hide.

Over many matches, Arena keeps a **ranking per task kind and tier**, so results add up instead of standing alone. Those rankings can feed the quota router as defaults: "bulk implementation goes to setup B".

**Honesty rules.** One match is an anecdote, because models give different answers to the same prompt. Arena can repeat a match and shows how many runs back each number, using the same rules as the evaluations in [#30](https://github.com/aadityad12/Holt/issues/30) ("too few to compare" until the sample is large enough). Model versions are recorded with every run, because a result from an older model version may not hold.

#### Tuning, an optional step

After a match, you can ask Arena to **tune** the losing setup. It is always your choice, never automatic, because tuning spends usage too. Arena shows the estimated cost first, and offers two levels:

1. **Suggest.** A model reads the evidence (failed checks, the diff, the run's own log, the scores) and proposes a change to the skill, prompt or settings. You read it and decide. This is cheap.
2. **Suggest and re-run.** The same, then the changed setup runs the match again.

**Which model tunes?** The tuner is itself a setup, chosen by you. The default is the strongest model you have, because tuning is rare and reads a short report, so it costs little next to the match itself. The tuner does not need to be trusted: **the tuner proposes, and the re-run decides**. A change counts as an improvement only if the same checks that judged the match say so, never because a model says it is better.

To stop a setup from being tuned to pass five particular tasks and nothing else, every task kind keeps some **held-out tasks** that are never used for tuning, and a tuned setup is confirmed on those.

#### The exchange: learning from other people

Arena runs for each owner on their own Holt, and results are private by default. Later, owners can choose to **share**: for a given task, a person can submit their setup recipe, its skills and their results, so others can compare and copy what works. You could see that someone's setup scores higher than yours on L-tier bulk implementation for half the quota, read their skill, and run it yourself.

- **Nothing is shared automatically.** Every submission is one explicit action with a preview. The preview flags anything personal or secret-shaped (names, paths, tokens) before it leaves.
- **The exchange is a public repository, not a service Holt runs.** A submission is a file: the task's exact version, the recipe, the skills, the numbers, the model versions and the plan type. Checks in the repository validate every file. Anyone can read it, and a static site can show rankings from it.
- **Reproduce instead of trust.** Shared numbers can be faked, and nothing on another person's machine can prove them. The real check is a **reproduce** button: copy the setup and run it on the same task on your own Holt. The exchange shows how many people reproduced a result and how close they came, and ranks reproduced results above unconfirmed ones.
- **Copied setups are read first.** A skill is text that will steer your agents, and a task can include check code that runs on your box. Copying shows the full text before it is used, and everything runs inside the normal agent boundary. The exchange shares recipes, tasks and results. It does not share apps.

#### Arena and the field data

Arena and #30 answer the same question from two sides. Arena is the **lab test**: fixed tasks, the same starting point, a controlled comparison. #30 is the **field data**: what happens to real work over weeks. A setup that wins in the Arena but loses in real work is worth knowing about.

### Applier

A tracker lists every role you want to apply to, with the columns you choose. Pick a model once at the top, then tap **Prepare** on a role.

- **Dealbreakers first.** If the posting clearly rules you out on work authorization or degree, Holt stops there and spends nothing more.
- **Fit score.** The role's requirements are checked against your profile one by one, with proof, and a fixed formula makes the score. It tells a good fit from a long shot. It does not predict your chance, and a low score never stops you.
- **Resume and cover letter.** Built in LaTeX on your own template, from facts in your profile only. Read the PDF, edit the source, talk about the choices, and download the result.

When you mark a role as applied, the tracker keeps the exact version you sent. Nothing is submitted anywhere. Applier prepares and you send. Your profile, template and documents stay in Holt's private data folder.

Applier is also a test of the core. It is not coding work, so if it fits as an app without special cases, the app format is general.

### Accordion

[Accordion](https://github.com/a-Fig/accordion) shows the whole context window of an agent session as blocks and folds the low-value ones instead of compacting everything at once. In Holt it has two parts: a panel that shows the context map, and a context transform that does the folding. The transform runs inside Holt's model gateway ([#37](https://github.com/aadityad12/Holt/issues/37)), which only sees sessions that use pay-per-use API keys. It extends to subscription sessions only if a provider confirms in writing that this is allowed.

## Writing your own app

- Your apps live in their own folder, outside Holt's code. Updating Holt does not change them.
- An app is written against the app format: the manifest, the core's services, and a panel. Holt checks the manifest at startup and refuses an app that asks for something the core does not offer.
- Holt loads only apps that the owner put in that folder. There is no app store and no one-click install of other people's apps. To use someone else's app, you copy it into your folder and read it first, like any other code you run.
- The built-in apps follow the same format, so they double as examples.

The app format does not exist yet. We will not design it in the abstract. OSS Scout and Usage are built first inside Holt, behind a clean boundary. Applier is built second, and because it is a different kind of work it will show what that boundary got wrong. The format is written down only after two apps need the same thing, which comes after v0.1. See the [roadmap](roadmap.md).

## Principles

1. **One owner, one always-on box.** Each Holt belongs to one person. Laptops and phones are screens.
2. **Official tools, your own logins.** Every model call goes through the provider's own tool or API with the owner's own account. Holt never extracts a login token, never shares a subscription between people, and never routes a subscription login through its gateway without the provider's written permission.
3. **Nothing leaves without your tap.** Apps prepare work. Posting, pushing and submitting always wait for approval.
4. **The core is solid, apps can be rough.** Security, approvals, secrets and the audit log get tests for every branch. An app you wrote for yourself on a Sunday may be quick and rough, and the core keeps it inside its permissions.
5. **No feature we cannot measure.** A feature that claims to save time, money or effort ships with the measurement that shows it does (see the roadmap).
6. **Apps first, format second.** Build real apps, then write down what they share.

## Room to grow

Holt is meant to be a long-running project. Each field has a natural place in it to go deep when it is time, while the rest stays at a working level:

- **Security:** app permissions, per-session containers, the agent user boundary, secret redaction.
- **Networking:** replacing Tailscale with Holt's own private network (Holt #33).
- **DevOps and infrastructure:** provisioning, install by other people, upgrades, monitoring.
- **AI and ML:** Arena's methods, quota routing and forecasting, context management with Accordion.
- **Product and UI:** app panels, the phone experience, Chat.

## What Holt is not

- Not a hosted service. It runs on hardware you own. The Arena exchange is a public repository of files, not a server.
- Not a way to share or pool subscriptions between people.
- Not an app store. You run apps you wrote or chose to copy in.
- Not a replacement for the providers' own tools. It runs them.
