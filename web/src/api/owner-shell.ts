import {
  ownerShellRefusalSchema,
  ownerShellResponseSchema,
  type OwnerShellRefusal,
  type OwnerShellResponse,
} from "@holt/shared";
import { redirectToPair, UnauthorizedError, type FetchStatusOptions } from "../api.js";

export type OwnerShellPreflight =
  | { ok: true; shell: OwnerShellResponse }
  | { ok: false; status: number; refusal: OwnerShellRefusal | undefined };

/**
 * Asks whether the owner shell may be opened for a session. A refusal is an
 * answer, not an error: it says why, which `apiRequest` would throw away.
 */
export async function fetchOwnerShell(
  sessionId: string,
  options: FetchStatusOptions = {},
): Promise<OwnerShellPreflight> {
  const response = await (options.fetchFn ?? fetch)(
    `/api/owner-shell?sessionId=${encodeURIComponent(sessionId)}`,
    {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  if (response.status === 401) {
    (options.onUnauthorized ?? redirectToPair)();
    throw new UnauthorizedError();
  }
  if (response.ok) {
    return { ok: true, shell: ownerShellResponseSchema.parse(await response.json()) };
  }
  const body: unknown = await response.json().catch(() => undefined);
  const refusal = ownerShellRefusalSchema.safeParse(body);
  return { ok: false, status: response.status, refusal: refusal.data };
}
