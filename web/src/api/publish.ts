import {
  publishPreviewSchema,
  publishResponseSchema,
  publishTextResponseSchema,
  type PublishPreview,
  type PublishResponse,
  type PublishTextResponse,
} from "@holt/shared";
import { apiRequest, type FetchStatusOptions } from "../api.js";

export async function fetchPublishPreview(
  sessionId: string,
  options: FetchStatusOptions = {},
): Promise<PublishPreview> {
  return apiRequest(`/api/publish/preview?session=${encodeURIComponent(sessionId)}`, {
    schema: publishPreviewSchema,
    ...options,
  });
}

export async function checkActionText(
  body: { key?: string; action: string; title?: string; body?: string; disclosure?: string | null },
  options: FetchStatusOptions = {},
): Promise<PublishTextResponse> {
  return apiRequest("/api/actions/check-text", {
    method: "POST",
    json: body,
    schema: publishTextResponseSchema,
    ...options,
  });
}

export async function checkPublishText(
  body: { session_id: string; title: string; body: string },
  options: FetchStatusOptions = {},
): Promise<PublishTextResponse> {
  return apiRequest("/api/publish/check-text", {
    method: "POST",
    json: body,
    schema: publishTextResponseSchema,
    ...options,
  });
}

export async function postPublish(
  body: { session_id: string; title: string; body: string; head: string; attested?: boolean },
  options: FetchStatusOptions = {},
): Promise<PublishResponse> {
  return apiRequest("/api/publish", {
    method: "POST",
    json: body,
    schema: publishResponseSchema,
    ...options,
  });
}
