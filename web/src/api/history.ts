import {
  historyResponseSchema,
  transcriptResponseSchema,
  type HistoryResponse,
  type TranscriptResponse,
} from "@holt/shared";
import { apiRequest, type FetchStatusOptions } from "../api.js";

export async function fetchHistory(options: FetchStatusOptions = {}): Promise<HistoryResponse> {
  return apiRequest("/api/history", {
    schema: historyResponseSchema,
    ...options,
  });
}

export async function fetchTranscript(
  id: number,
  options: FetchStatusOptions = {},
): Promise<TranscriptResponse> {
  return apiRequest(`/api/history/${id}/transcript`, {
    schema: transcriptResponseSchema,
    ...options,
  });
}
