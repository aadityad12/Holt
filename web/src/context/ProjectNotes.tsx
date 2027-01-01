/** The notes of one project, on its page. */
import { LoadError } from "../components/LoadError.js";
import { NoteEditor } from "./NoteEditor.js";
import { noteOf, useNotes } from "./use-notes.js";

export function ProjectNotes({
  projectId,
  onUnauthorized,
}: {
  projectId: string;
  onUnauthorized: () => void;
}) {
  const { notes, failed, put, retry } = useNotes(onUnauthorized);
  if (notes === null)
    return failed ? <LoadError message="Unable to load the notes." onRetry={retry} /> : null;
  return (
    <NoteEditor
      note={noteOf(notes, `project/${projectId}`)}
      title="Notes"
      audience="Holt gives these to the model of each chat in this project."
      onSaved={put}
      onUnauthorized={onUnauthorized}
    />
  );
}
