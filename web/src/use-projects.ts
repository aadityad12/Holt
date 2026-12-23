import type { ProjectDto } from "@holt/shared";
import { useCallback, useEffect, useState } from "react";
import { fetchProjects, UnauthorizedError } from "./api.js";

export interface ProjectsState {
  /** null until they are loaded; kept as they were when a refresh fails. */
  projects: readonly ProjectDto[] | null;
  failed: boolean;
  /** Shows a project just added or changed, before the next load. */
  put: (project: ProjectDto) => void;
}

/** The owner's projects, by name. */
export function useProjects(onUnauthorized: () => void): ProjectsState {
  const [projects, setProjects] = useState<readonly ProjectDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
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
  }, [onUnauthorized]);
  const put = useCallback((project: ProjectDto) => {
    setProjects((current) =>
      [...(current ?? []).filter(({ id }) => id !== project.id), project].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    );
  }, []);
  return { projects, failed, put };
}

export function projectPagePath(id: string): string {
  return `/projects/${encodeURIComponent(id)}`;
}
