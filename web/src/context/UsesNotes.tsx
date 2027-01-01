/** Under a new message: which of the owner's notes go with it, and the way to leave them out. */
import { contextScopes, type ProjectDto } from "@holt/shared";
import { Link } from "react-router-dom";
import { noteOf, useNotes } from "./use-notes.js";
import "./context.css";

export function UsesNotes({
  project,
  leftOut,
  disabled,
  onLeaveOut,
  onOpen,
  onUnauthorized,
}: {
  project: ProjectDto | undefined;
  leftOut: boolean;
  disabled: boolean;
  onLeaveOut: (leftOut: boolean) => void;
  /** The owner goes to read them, before the message is sent. */
  onOpen: () => void;
  onUnauthorized: () => void;
}) {
  const { notes } = useNotes(onUnauthorized);
  const names = contextScopes({ repo: project?.repo ?? null, projectId: project?.id ?? null })
    .filter((scope) => notes !== null && noteOf(notes, scope).text !== "")
    .map((scope) =>
      scope === "about" ? "About me" : scope === "work" ? "How I work" : project!.name,
    );
  if (names.length === 0) return null;
  return (
    <p className="uses-notes">
      <span>
        {leftOut ? "Without your notes" : "Uses your notes: "}
        {leftOut ? null : (
          <Link to="/context" onClick={onOpen}>
            {names.join(", ")}
          </Link>
        )}
      </span>
      <button
        type="button"
        className="btn-quiet"
        disabled={disabled}
        onClick={() => onLeaveOut(!leftOut)}
      >
        {leftOut ? "Use them" : "Leave out"}
      </button>
    </p>
  );
}
