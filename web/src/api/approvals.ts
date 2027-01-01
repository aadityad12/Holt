import {
  approvalResponseSchema,
  approvalsResponseSchema,
  type ApprovalResponse,
  type ApprovalsResponse,
  type DecideApprovalRequest,
} from "@holt/shared";
import { apiRequest, type FetchStatusOptions } from "../api.js";

/** The requests for approval of a session, and where each stands. */
export async function fetchApprovals(
  sessionId: string,
  options: FetchStatusOptions = {},
): Promise<ApprovalsResponse> {
  return apiRequest(`/api/sessions/${sessionId}/approvals`, {
    schema: approvalsResponseSchema,
    ...options,
  });
}

/** Answers one request. A 409 (already answered) or 410 (expired) is an `ApiResponseError`. */
export async function postApproval(
  id: string,
  body: DecideApprovalRequest,
  options: FetchStatusOptions = {},
): Promise<ApprovalResponse> {
  return apiRequest(`/api/approvals/${id}`, {
    method: "POST",
    json: body,
    schema: approvalResponseSchema,
    ...options,
  });
}
