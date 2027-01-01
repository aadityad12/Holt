import {
  fileContentSchema,
  fileListSchema,
  issueResponseSchema,
  pullKeyParts,
  saveFileResponseSchema,
  type FileContent,
  type FileList,
  type IssueResponse,
  type SaveFileRequest,
  type SaveFileResponse,
} from "@holt/shared";
import { apiRequest, type FetchStatusOptions } from "../api.js";

const filesUrl = (id: string, what: "files" | "file") =>
  `/api/sessions/${encodeURIComponent(id)}/${what}`;

/** The files of the clone a chat works in. */
export function fetchFiles(id: string, options: FetchStatusOptions = {}): Promise<FileList> {
  return apiRequest(filesUrl(id, "files"), { schema: fileListSchema, ...options });
}

export function fetchFile(
  id: string,
  path: string,
  options: FetchStatusOptions = {},
): Promise<FileContent> {
  return apiRequest(`${filesUrl(id, "file")}?path=${encodeURIComponent(path)}`, {
    schema: fileContentSchema,
    ...options,
  });
}

export function putFile(
  id: string,
  body: SaveFileRequest,
  options: FetchStatusOptions = {},
): Promise<SaveFileResponse> {
  return apiRequest(filesUrl(id, "file"), {
    method: "PUT",
    json: body,
    schema: saveFileResponseSchema,
    ...options,
  });
}

/** An issue as GitHub has it, by `owner/repo#number`. */
export function fetchIssue(key: string, options: FetchStatusOptions = {}): Promise<IssueResponse> {
  const parts = pullKeyParts(key);
  if (parts === undefined) return Promise.reject(new Error("Not an issue."));
  return apiRequest(`/api/scout/issues/${parts.repo}/${parts.number}`, {
    schema: issueResponseSchema,
    ...options,
  });
}
