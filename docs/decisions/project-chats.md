# Chats of one project see and write to each other

Status: built, for 0.2.x (issue #125). It replaces the larger draft in #170.

## What it is

The agent of a chat in a project has a tool, `project_chats`:

- Without arguments it lists the owner's other chats in the project: title, what the owner asked
  last, and whether it works, waits, is idle or rests. At most 12, those at work first.
- With `chat` it reads one: the newest messages of the owner and the agent, up to 12 KB, and the
  files changed in its folder.
- With `chat` and `text` it writes to the agent of that chat.

This is not a [helper](helpers.md). A helper belongs to one chat and has one task. Two chats of the
owner are equals, and neither commands the other.

## When a message arrives

| The other chat           | Its agent is given the message                                          |
| ------------------------ | ----------------------------------------------------------------------- |
| works                    | with its next answer from a tool of Holt's, or in a turn after this one |
| is idle or rests         | with the next message of the owner                                      |
| is idle, and it asked    | at once, in a turn of its own, when this answers what it wrote          |
| was stopped by the owner | with the next message of the owner                                      |

So an agent cannot put a quiet chat to work. It seldom needs to, because it can read that chat.

## What holds it

- **The same project only.** A chat of another project, one that is cleaned up and one that never
  was get the same answer.
- **Never to a chat that may do more.** A Read only chat cannot write to one at Can edit, nor a
  `pair` chat to a `draft` one. The other way is open.
- **Limits.** Five messages for each message of the owner, 4000 bytes each, ten waiting for one
  chat. Two chats that answer each other therefore stop by themselves.
- **Information, not orders.** What another chat said comes between random markers and is named as
  no instruction and no approval. Nothing in it answers a request for approval or changes a level.
- **The owner sees every message**, in both chats, with a link to the other.
- **Helpers take no part**: they have no such tool and are not in the list.

`project_chats = false` under `[sessions]` turns it off.

## What was left out of #170, and why

- **A board on the project page, and one given to each agent at its start.** The page lists the chats
  already, and an agent that needs to know can look. A board in every first message costs tokens in
  every chat.
- **Handing a message over in the middle of a step.** It needed changes to both runners. Now the
  runner needs none, because this is one more tool on the lines that helpers use.
- **Refusing messages that sound like the owner.** A list of phrases is easy to get around and
  refuses honest sentences. The markers and the rules above do not depend on the wording.
- **Counting overlaps.** It read every folder of a project after each turn.

## What it does not do well

- A Codex conversation from before the upgrade does not get the tool. A new chat does.
- Gemini chats can be read and written to, and have no tool of their own to answer with.
- An answer to a chat that rests by then waits there for the owner.
