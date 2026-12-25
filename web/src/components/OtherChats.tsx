/**
 * What a chat shows of the other chats of its project: a message between two of them, and the
 * agent's use of the tool that reads the board and writes. All of it is plain text of an agent.
 */
import type { ChatEvent } from "@holt/shared";
import { Link } from "react-router-dom";
import { sessionWorkPath } from "../pick-helpers.js";
import "./other-chats.css";

/** The tool as Claude and Codex name it (agent-runner/chat-common.mjs). */
const TOOLS: ReadonlySet<string> = new Set(["project_chats", "mcp__holt__project_chats"]);

/** The name and the line of a step that used the tool; undefined for any other step. */
export function otherChatsStep(
  tool: string | undefined,
  input: Record<string, unknown> | undefined,
): { name: string; summary: string } | undefined {
  if (tool === undefined || !TOOLS.has(tool)) return undefined;
  return {
    name: "Other chats",
    summary: input?.["text"] === undefined ? "Looked at what they do" : "Wrote a message",
  };
}

/** Neither the owner's words nor this agent's: it says whose, and links to that chat. */
export function ChatMessage({ event }: { event: Extract<ChatEvent, { type: "chat_message" }> }) {
  const from = event.direction === "in";
  return (
    <div className="other-chat" data-direction={event.direction}>
      <p className="other-chat-head">
        {from ? "Message from another chat: " : "Sent to another chat: "}
        <Link to={sessionWorkPath({ id: event.session_id, kind: "chat" })}>{event.title}</Link>
      </p>
      <p className="other-chat-text">{event.text}</p>
    </div>
  );
}
