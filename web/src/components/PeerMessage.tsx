/**
 * What the agents of two chats wrote to each other. Neither the owner's words nor this agent's
 * reply: it says whose it is, leads to that chat and is shown as text.
 */
import type { ChatEvent } from "@holt/shared";
import { Link } from "react-router-dom";
import "./peer-message.css";

type Note = Extract<ChatEvent, { type: "note" }>;
export type PeerNote = Note & { session_id: string; message: NonNullable<Note["message"]> };

export const isPeerNote = (event: ChatEvent): event is PeerNote =>
  event.type === "note" && event.message !== undefined && event.session_id !== undefined;

export function PeerMessage({ note }: { note: PeerNote }) {
  const { direction, title } = note.message;
  return (
    <div
      className="peer-message"
      role="group"
      aria-label={direction === "in" ? "Message from another chat" : "Message to another chat"}
    >
      <p className="peer-head">
        {direction === "in" ? "From" : "To"}{" "}
        <Link to={`/work/${note.session_id}/chat`}>{title}</Link>
      </p>
      <p className="peer-text">{note.text}</p>
    </div>
  );
}
