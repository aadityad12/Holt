/**
 * What Holt put before a message for the agent: one quiet line that opens to exactly that text.
 * Nobody in the chat said it, and the line says so.
 */
import type { ChatEvent } from "@holt/shared";
import { ChevronRightIcon } from "./icons.js";
import "./given-note.css";

type Note = Extract<ChatEvent, { type: "note" }>;
type GivenEvent = Note & { given: NonNullable<Note["given"]> };

export const isGivenNote = (event: ChatEvent): event is GivenEvent =>
  event.type === "note" && event.given !== undefined;

/** Whether `note` says again what `earlier` said of a switch, and more. */
export const saysMore = (note: GivenEvent, earlier: ChatEvent | undefined): boolean =>
  earlier?.type === "note" && note.text.startsWith(`${earlier.text}. `);

export function GivenNote({ note }: { note: GivenEvent }) {
  const { text, left_out: left } = note.given;
  return (
    <details className="given-note">
      <summary>
        <span>
          {note.text}
          <ChevronRightIcon />
        </span>
      </summary>
      <p>
        Holt put this before your message.
        {left === 0
          ? null
          : ` ${String(left)} older ${left === 1 ? "message or step" : "messages and steps"} did not fit. The text says where.`}
      </p>
      <pre className="chat-pre">{text}</pre>
    </details>
  );
}
