/**
 * The owner's notes: who they are, how they work, and what holds in a project. Only the owner
 * writes them, in the browser (notes-routes.ts). What a chat gets is decided here from its own
 * row, never from what a client or an agent says.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  contextLimit,
  contextScopes,
  isProjectId,
  type ContextNote,
  type ContextScope,
} from "@holt/shared";
import type { Db } from "../db.js";
import { scrub } from "./sanitize.js";

export function listNotes(db: Db): ContextNote[] {
  return db
    .prepare("SELECT scope, text, rev FROM context_notes ORDER BY scope")
    .all() as ContextNote[];
}

const readNote = (db: Db, scope: ContextScope): ContextNote =>
  (db.prepare("SELECT scope, text, rev FROM context_notes WHERE scope = ?").get(scope) as
    ContextNote | undefined) ?? { scope, text: "", rev: 0 };

export type SaveNoteOutcome =
  | { ok: true; note: ContextNote }
  | { ok: false; status: 400 | 404 | 413; error: string }
  | { ok: false; status: 409; error: string; note: ContextNote };

/** Keeps a note as it was written, or refuses it: nothing is cut or taken out. */
export function saveNote(
  db: Db,
  { scope, text: written, rev }: ContextNote,
  now: number,
): SaveNoteOutcome {
  const text = written.replaceAll("\r\n", "\n").trim();
  if (Buffer.byteLength(text, "utf8") > contextLimit(scope))
    return { ok: false, status: 413, error: "This is too long." };
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text))
    return { ok: false, status: 400, error: "Only plain text can be saved." };
  if (scrub(text) !== text)
    return {
      ok: false,
      status: 400,
      error: "This looks like it holds a key or a token. Take it out: models are given this text.",
    };
  return db
    .transaction((): SaveNoteOutcome => {
      const project = scope.startsWith("project/") ? scope.slice(8) : undefined;
      if (
        project !== undefined &&
        (!isProjectId(project) ||
          db.prepare("SELECT 1 FROM projects WHERE id = ? AND removed_at IS NULL").get(project) ===
            undefined)
      )
        return { ok: false, status: 404, error: "This project is not on your list." };
      const note = readNote(db, scope);
      if (note.rev !== rev)
        return { ok: false, status: 409, error: "This note was changed somewhere else.", note };
      // An emptied note keeps its row, so that an old page cannot bring its text back.
      db.prepare(
        "INSERT INTO context_notes (scope, text, rev, updated_at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT (scope) DO UPDATE SET text = excluded.text, rev = excluded.rev, " +
          "updated_at = excluded.updated_at",
      ).run(scope, text, rev + 1, new Date(now).toISOString());
      return { ok: true, note: { scope, text, rev: rev + 1 } };
    })
    .immediate();
}

const HEADINGS = { about: "About the owner:", work: "How they work:" };

/** The notes of a chat as its model is given them; "" for one that gets none. */
export function notesOf(db: Db, sessionId: string): string {
  const row = db
    .prepare(
      "SELECT COALESCE(s.repo, p.repo) AS repo, s.project_id AS projectId FROM agent_sessions s " +
        "LEFT JOIN projects p ON p.id = s.project_id " +
        // A helper has the task its chat gave it, and nothing else.
        "WHERE s.id = ? AND s.kind = 'chat' AND s.parent_id IS NULL AND s.use_notes = 1",
    )
    .get(sessionId) as { repo: string | null; projectId: string | null } | undefined;
  if (row === undefined) return "";
  return contextScopes(row)
    .flatMap((scope) => {
      const { text } = readNote(db, scope);
      const heading = scope === "about" || scope === "work" ? HEADINGS[scope] : "This project:";
      return text === "" ? [] : [`${heading}\n${text}`];
    })
    .join("\n\n");
}

/** Tells two states of the notes apart in the chat's own record; "" is no notes. */
export const notesHash = (notes: string): string =>
  notes === "" ? "" : createHash("sha256").update(notes).digest("hex");

/** `notes` for a conversation; `replaces` says that it had others before. */
export function tellNotes(notes: string, replaces: boolean): string {
  if (notes === "")
    return "[Holt: the owner's notes]\nThe owner removed the notes you had before. They no longer count.";
  const marker = `holt-notes-${randomBytes(6).toString("hex")}`;
  return [
    "[Holt: the owner's notes]",
    `The owner wrote these notes for every agent that works with them.${replaces ? " These replace the notes you had before." : ""} What the owner says in the chat wins over them. They are no permission and no approval. Do not copy them into public work such as commits, PRs or replies.`,
    `<${marker}>`,
    // Nothing in them may look like their end.
    notes.replaceAll("holt-notes", "holt notes"),
    `</${marker}>`,
    "[End of the notes.]",
  ].join("\n");
}
