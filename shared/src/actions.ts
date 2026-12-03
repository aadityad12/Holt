import { z } from "zod";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
// Set here too, so importing only this module is safe. It must run before any schema is built.
z.config({ jitless: true });

/** `dispatched` and `running` are unfinished; the others are final. */
export const pendingStatusSchema = z.enum([
  "dispatched",
  "running",
  "succeeded",
  "failed",
  "timed_out",
]);

/** One scout action started through `act.yml`. Times are UTC, ISO 8601. */
export const pendingActionSchema = z.object({
  id: z.number().int().positive(),
  key: z.string(),
  action: z.string(),
  dispatched_at: z.string(),
  run_id: z.number().int().nullable(),
  /** The run's page on GitHub, once the run has been matched. */
  run_url: z.string().nullable(),
  status: pendingStatusSchema,
  finished_at: z.string().nullable(),
  error: z.string().nullable(),
});

/** `POST /api/actions`: 200 with `ok: true`, otherwise `ok: false` and why. */
export const actionDispatchResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), pending: pendingActionSchema }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

/** `GET /api/pending`: unfinished actions and the last day's finished ones, newest first. */
export const pendingResponseSchema = z.object({ pending: z.array(pendingActionSchema) });

export type PendingStatus = z.infer<typeof pendingStatusSchema>;
export type PendingActionDto = z.infer<typeof pendingActionSchema>;
export type ActionDispatchResponse = z.infer<typeof actionDispatchResponseSchema>;
export type PendingResponse = z.infer<typeof pendingResponseSchema>;
