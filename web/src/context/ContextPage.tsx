/** What the owner wants every model they chat with to know, in one place. */
import type { ProjectDto } from "@holt/shared";
import { useState } from "react";
import { Link } from "react-router-dom";
import { LoadError } from "../components/LoadError.js";
import { projectPagePath, useProjects } from "../use-projects.js";
import { NoteEditor } from "./NoteEditor.js";
import { noteOf, useNotes } from "./use-notes.js";

export function ContextPage({
  applier,
  onUnauthorized,
}: {
  /** The Applier app is on. */
  applier: boolean;
  onUnauthorized: () => void;
}) {
  const { notes, failed, put, retry } = useNotes(onUnauthorized);
  const { projects, failed: projectsFailed, retry: retryProjects } = useProjects(onUnauthorized);
  /** Projects opened here to write their first note, in that order. */
  const [added, setAdded] = useState<readonly string[]>([]);
  const has = ({ id }: ProjectDto) => notes !== null && noteOf(notes, `project/${id}`).text !== "";
  const shown = [
    ...(projects ?? []).filter((project) => has(project) && !added.includes(project.id)),
    ...added.flatMap((id) => projects?.find((project) => project.id === id) ?? []),
  ];
  const others = (projects ?? []).filter((project) => !shown.includes(project));
  const each = { onSaved: put, onUnauthorized };

  return (
    <section className="context-page" aria-labelledby="context-heading">
      <h1 id="context-heading" className="page-title">
        Context
      </h1>
      <p className="page-lead">Holt gives these notes to the model you chat with.</p>
      {notes === null ? (
        failed ? (
          <LoadError message="Unable to load your notes." onRetry={retry} />
        ) : (
          <p role="status">Loading your notes…</p>
        )
      ) : (
        <>
          <NoteEditor
            {...each}
            note={noteOf(notes, "about")}
            title="About me"
            audience="Chats outside repositories"
          />
          <NoteEditor
            {...each}
            note={noteOf(notes, "work")}
            title="How I work"
            audience="Every chat"
          />
          {shown.map((project) => (
            <NoteEditor
              key={project.id}
              {...each}
              note={noteOf(notes, `project/${project.id}`)}
              title={<Link to={projectPagePath(project.id)}>{project.name}</Link>}
              audience="Chats in this project"
              autoFocus={added.includes(project.id)}
            />
          ))}
          {projectsFailed ? (
            <LoadError message="Unable to load your projects." onRetry={retryProjects} />
          ) : others.length === 0 ? null : (
            <select
              className="text-field note-add"
              aria-label="Add notes for a project"
              value=""
              onChange={(event) => setAdded([...added, event.target.value])}
            >
              <option value="">Add notes for a project…</option>
              {others.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </>
      )}
      {applier ? <p className="field-hint">Your job application details stay in Applier.</p> : null}
    </section>
  );
}
