import {
  projectCopiesResponseSchema,
  projectErrorSchema,
  projectOkResponseSchema,
  projectResponseSchema,
  type ProjectCopyDto,
  type ProjectDto,
  type RemoveProjectRequest,
} from "@holt/shared";
import { ApiResponseError, apiRequest, type FetchStatusOptions } from "../api.js";
import { notifyProjectsChanged } from "../use-projects.js";

const projectPath = (id: string): string => `/api/projects/${encodeURIComponent(id)}`;

export async function patchProjectName(id: string, name: string): Promise<ProjectDto> {
  const { project } = await apiRequest(projectPath(id), {
    method: "PATCH",
    json: { name },
    schema: projectResponseSchema,
  });
  notifyProjectsChanged();
  return project;
}

export async function postRemoveProject(id: string, body: RemoveProjectRequest): Promise<void> {
  await apiRequest(`${projectPath(id)}/remove`, {
    method: "POST",
    json: body,
    schema: projectOkResponseSchema,
  });
  notifyProjectsChanged();
}

export async function fetchProjectCopies(
  id: string,
  options: FetchStatusOptions = {},
): Promise<ProjectCopyDto[]> {
  return (
    await apiRequest(`${projectPath(id)}/copies`, {
      schema: projectCopiesResponseSchema,
      ...options,
    })
  ).copies;
}

/** `confirmed` deletes also work that is only in the copy. */
export async function postDeleteCopy(
  id: string,
  copyId: string,
  confirmed: boolean,
): Promise<void> {
  await apiRequest(`${projectPath(id)}/copies/${encodeURIComponent(copyId)}/delete`, {
    method: "POST",
    json: confirmed ? { confirm_unsaved: true } : {},
    schema: projectOkResponseSchema,
  });
}

/** The refusal is about work that would be lost: the owner may confirm it. */
export function isUnsavedRefusal(error: unknown): boolean {
  return (
    error instanceof ApiResponseError &&
    projectErrorSchema.safeParse(error.body).data?.unsaved === true
  );
}
