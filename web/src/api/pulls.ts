import {
  pullDetailResponseSchema,
  pullKeyParts,
  pullReviewResponseSchema,
  type PullDetailResponse,
  type PullReviewResponse,
} from "@holt/shared";
import { z } from "zod";
import { apiRequest, type FetchStatusOptions } from "../api.js";

export function fetchPull(
  key: string,
  options: FetchStatusOptions = {},
): Promise<PullDetailResponse> {
  const parts = pullKeyParts(key);
  if (parts === undefined) return Promise.reject(new Error("Not a pull request."));
  return apiRequest(`/api/scout/pulls/${parts.repo}/${parts.number}`, {
    schema: pullDetailResponseSchema,
    ...options,
  });
}

/** What a chat that reviews it is given. */
export function fetchPullReview(key: string): Promise<PullReviewResponse> {
  const parts = pullKeyParts(key);
  if (parts === undefined) return Promise.reject(new Error("Not a pull request."));
  return apiRequest(`/api/scout/pulls/${parts.repo}/${parts.number}/review`, {
    schema: pullReviewResponseSchema,
  });
}

export async function postPullUnfollow(
  key: string,
  options: FetchStatusOptions = {},
): Promise<void> {
  await apiRequest("/api/scout/pulls/unfollow", {
    method: "POST",
    json: { key },
    schema: z.object({ ok: z.literal(true) }),
    ...options,
  });
}
