import {
  limitMutationResponseSchema,
  limitsResponseSchema,
  quotaResponseSchema,
  usageByKeyResponseSchema,
  usageDevicesResponseSchema,
  usageResponseSchema,
  usageSessionResponseSchema,
  type LimitAlertRequest,
  type LimitPlanRequest,
  type LimitsResponse,
  type ManualLimitRequest,
  type QuotaResponse,
  type QuotaRule,
  type QuotaSettings,
  type UnattendedSettings,
  type UsageByKeyResponse,
  type UsageDevicesResponse,
  type UsageResponse,
  type UsageSessionResponse,
} from "@holt/shared";
import { apiRequest, type FetchStatusOptions } from "../api.js";

export interface UsageFilterParams {
  from?: string;
  to?: string;
}

export function usageCsvUrl(params: UsageFilterParams & { group?: string } = {}): string {
  const qs = new URLSearchParams();
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.group) qs.set("group", params.group);
  const query = qs.toString();
  return query ? `/api/usage.csv?${query}` : "/api/usage.csv";
}

export async function fetchUsage(
  params: UsageFilterParams = {},
  options: FetchStatusOptions = {},
): Promise<UsageResponse> {
  const qs = new URLSearchParams();
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  const query = qs.toString();
  return apiRequest(query ? `/api/usage?${query}` : "/api/usage", {
    schema: usageResponseSchema,
    ...options,
  });
}

export async function fetchSessionUsage(
  sessionId: string,
  options: FetchStatusOptions = {},
): Promise<UsageSessionResponse> {
  return apiRequest(`/api/usage/session/${encodeURIComponent(sessionId)}`, {
    schema: usageSessionResponseSchema,
    ...options,
  });
}

export async function fetchUsageByKey(
  options: FetchStatusOptions = {},
): Promise<UsageByKeyResponse> {
  return apiRequest("/api/usage/by-key", {
    schema: usageByKeyResponseSchema,
    ...options,
  });
}

export async function fetchUsageDevices(
  options: FetchStatusOptions = {},
): Promise<UsageDevicesResponse> {
  return apiRequest("/api/usage/devices", { schema: usageDevicesResponseSchema, ...options });
}

export async function fetchLimits(options: FetchStatusOptions = {}): Promise<LimitsResponse> {
  return apiRequest("/api/usage/limits", { schema: limitsResponseSchema, ...options });
}

export type LimitChange =
  | { path: "snapshots"; input: ManualLimitRequest }
  | { path: "plan"; input: LimitPlanRequest }
  | { path: "alerts"; input: LimitAlertRequest }
  | { path: "unattended"; input: UnattendedSettings };

export async function saveLimit(
  change: LimitChange,
  options: FetchStatusOptions = {},
): Promise<{ saved: boolean }> {
  return apiRequest(`/api/usage/limits/${change.path}`, {
    ...options,
    method: change.path === "snapshots" ? "POST" : "PUT",
    json: change.input,
    schema: limitMutationResponseSchema,
  });
}

export function fetchQuota(options: FetchStatusOptions = {}): Promise<QuotaResponse> {
  return apiRequest("/api/usage/quota", { schema: quotaResponseSchema, ...options });
}

export function saveQuota(
  change: QuotaSettings | QuotaRule,
  options: FetchStatusOptions = {},
): Promise<QuotaResponse> {
  return apiRequest(`/api/usage/quota${"app" in change ? "/apps" : ""}`, {
    ...options,
    method: "PUT",
    json: change,
    schema: quotaResponseSchema,
  });
}
