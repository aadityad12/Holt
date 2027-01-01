import {
  inboxDeleteResponseSchema,
  inboxEntryResponseSchema,
  inboxListResponseSchema,
  type InboxCreateRequest,
  type InboxDeleteResponse,
  type InboxEntryResponse,
  type InboxEntryStatus,
  type InboxListResponse,
  type InboxUpdateRequest,
} from "@holt/shared";
import { apiRequest, type FetchStatusOptions } from "../api.js";

export function fetchInbox(
  status?: InboxEntryStatus,
  options: FetchStatusOptions = {},
): Promise<InboxListResponse> {
  const query = status === undefined ? "" : `?${new URLSearchParams({ status }).toString()}`;
  return apiRequest(`/api/inbox${query}`, {
    schema: inboxListResponseSchema,
    ...options,
  });
}

export function postInboxItem(
  body: InboxCreateRequest,
  options: FetchStatusOptions = {},
): Promise<InboxEntryResponse> {
  return apiRequest("/api/inbox", {
    method: "POST",
    json: body,
    schema: inboxEntryResponseSchema,
    ...options,
  });
}

export function patchInboxItem(
  id: string,
  body: InboxUpdateRequest,
  options: FetchStatusOptions = {},
): Promise<InboxEntryResponse> {
  return apiRequest(`/api/inbox/${encodeURIComponent(id)}`, {
    method: "PATCH",
    json: body,
    schema: inboxEntryResponseSchema,
    ...options,
  });
}

export function deleteInboxItem(
  id: string,
  options: FetchStatusOptions = {},
): Promise<InboxDeleteResponse> {
  return apiRequest(`/api/inbox/${encodeURIComponent(id)}`, {
    method: "DELETE",
    json: {},
    schema: inboxDeleteResponseSchema,
    ...options,
  });
}

export function postInboxSummarize(
  id: string,
  options: FetchStatusOptions = {},
): Promise<InboxEntryResponse> {
  return apiRequest(`/api/inbox/${encodeURIComponent(id)}/summarize`, {
    method: "POST",
    json: {},
    schema: inboxEntryResponseSchema,
    ...options,
  });
}
