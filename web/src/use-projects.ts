import type { ProjectDto } from "@holt/shared";
import { useCallback, useEffect, useState } from "react";
import { fetchProjects, UnauthorizedError } from "./api.js";

const projectListeners = new Set<() => void>();

/** Tells mounted project lists that a project was added, renamed or removed. */
export function notifyProjectsChanged(): void {
  for (const listener of projectListeners) listener();
}

export function subscribeProjectsChanged(listener: () => void): () => void {
  projectListeners.add(listener);
  return () => {
    projectListeners.delete(listener);
  };
}

export interface ProjectsState {
  /** null until they are loaded; kept as they were when a refresh fails. */
  projects: readonly ProjectDto[] | null;
  failed: boolean;
  /** Shows a project just added or changed, before the next load. */
  put: (project: ProjectDto) => void;
  /** Loads them again after a failure. */
  retry: () => void;
}

/** The owner's projects, by name. Uses `external` when the shell already holds them. */
export function useProjects(onUnauthorized: () => void, external?: ProjectsState): ProjectsState {
  const [projects, setProjects] = useState<readonly ProjectDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (external !== undefined) return undefined;
    const abort = new AbortController();
    void fetchProjects({ signal: abort.signal }).then(
      (loaded) => {
        if (!abort.signal.aborted) setProjects(loaded);
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        if (error instanceof UnauthorizedError) onUnauthorized();
        else setFailed(true);
      },
    );
    return () => abort.abort();
  }, [external, onUnauthorized, attempt]);
  const put = useCallback((project: ProjectDto) => {
    setProjects((current) =>
      [...(current ?? []).filter(({ id }) => id !== project.id), project].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    );
  }, []);
  const retry = useCallback(() => {
    setFailed(false);
    setAttempt((value) => value + 1);
  }, []);
  if (external !== undefined) return external;
  return { projects, failed, put, retry };
}

export function projectPagePath(id: string): string {
  return `/projects/${encodeURIComponent(id)}`;
}
