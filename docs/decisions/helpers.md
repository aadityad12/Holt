# Helpers: an agent hands a task to another model

Status: in progress for 0.2.x. The engine comes first and the interface after it.

## What it is

The agent of a chat can start **helpers**. A helper is another agent, on any model of any
provider set up in Holt, that gets one task, does it and answers. An Opus chat can have GPT
review its change, or have a small model search the repository.

Claude Code has subagents of its own, but only on Claude models, and Codex's are turned off in
Holt. A helper works the same from every provider, and Holt sees what it does.

## A helper is a chat

A helper is a normal chat session with a `parent_id`. That gives it, with no second
implementation: every provider, the permission levels and the guard, approvals on the phone, the
transcript, the usage count, the session limit and Stop.

What differs from a chat the owner starts:

- It works in the folder of its parent, and only while its parent waits for it.
- It ends when its task is done. It is not continued.
- It cannot start helpers.
- It is not in the lists of chats. Its parent leads to it.

## How the agent asks

One tool, `delegate`:

- Without arguments it lists the providers and models that can be used.
- With `tasks`, one to three of them, it starts a helper for each, waits for all, and returns what
  each one answered. Each task has `task`, and optionally `title`, `provider`, `model`, `effort`
  and `can_edit`. Without a provider and model a helper runs what its parent runs.

The call waits. Nothing has to wake the parent later, Stop ends the helpers too, and a restart
leaves no helper without a parent. Claude Code 2.1.358 was seen to hold a call open for 150
seconds and go on normally.

## How it reaches Holt

Over the pipe the runner of a chat already has. Holt knows whose chat asks from the pipe, never
from what the agent says. No listener, route or credential is added for `agent`.

The tools are Holt's to define, so a new one needs no new runner:

| Line | Direction | Fields |
| --- | --- | --- |
| startup config | to the runner | `tools`: list of `{name, description, inputSchema}`, optional |
| `holt_tool` | from the runner | `id`, `name`, `input` |
| `holt_tool_result` | to the runner | `id`, `text`, `ok` |

Claude Code gets them as an MCP server named `holt` that the runner answers itself, Codex as
dynamic tools of its thread. A runner that is older ignores `tools`, and its chats work as before.

## What holds it

- **Never more than its parent.** A helper is Read only unless `can_edit` is set, and then it has
  the level of its parent. It has its parent's mode. In `pair` and `own` work it is always Read only.
- **One helper edits at a time.** They share a folder, so two that edit would overwrite each other.
  Any others in the same call must be Read only.
- **Limits.** Three at once, and eight for each message of the owner. Each counts as a session for
  `max_sessions`.
- **Its answer is information.** It is given to the parent as another agent's words: never the
  owner's, and never an approval. A request for approval goes to the owner, from the helper's chat.
- **It ends with the call.** When the parent's turn ends, is stopped or its runner is gone, its
  helpers are stopped. One that is paused (quota, time or an unanswered approval) is stopped too,
  and the parent is told why.

## Not in this step

- **Gemini as the parent.** Gemini can be a helper. Its tool needs an MCP server as a separate
  process, which has to be checked against Gemini's permission requests first.
- **Separate copies.** Two helpers that edit at once need a copy each and a way to bring the work
  together.
- **Asking the same helper again.**

## Chats that talk to each other

This is another question from helpers, with other answers. A helper belongs to one chat and has
one task. Two chats of the owner are equals, and neither may command the other. That work exists
as a draft (#170): the chats of one project see a board of what each does and can write to each
other. Its `project_chats` tool can move onto the same three lines above, which removes its own
changes to the runner.

Its scope stays as decided there: the same project only, and never a chat that may do more.
