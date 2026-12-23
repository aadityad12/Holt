import { EVALUATION_NAME_RE, isSessionId, testsResultSchema } from "@holt/shared";
import { z } from "zod";
import { isActKey } from "../dispatch/contract.js";
import { redactText } from "../redact.js";

// Reject reserved credential prefixes even when truncated or when every
// character would otherwise be valid in a name or repository key.
const CREDENTIAL_PREFIX = /github_pat_|gh[pousr]_|(?:^|[/.])(?:sk-|tk_|hst_|xox[baprs]-)/i;
const safeIdentifier = (value: string) =>
  !CREDENTIAL_PREFIX.test(value) && redactText(value) === value;

export const evaluationName = z.string().regex(EVALUATION_NAME_RE).refine(safeIdentifier);
export const evaluationKey = z.string().refine((value) => isActKey(value) && safeIdentifier(value));
export const evaluationTime = z.iso.datetime({ offset: true });

const bit = z.literal([0, 1]).nullable();
const count = z.number().int().nonnegative().nullable();
const measure = z.number().nonnegative().nullable();

export const prStatus = z.enum(["open", "merged", "closed", "unknown"]);
export type PrStatus = z.infer<typeof prStatus>;

export const prObservation = z.strictObject({
  pr_key: evaluationKey,
  observed_at: evaluationTime,
  waiting_on_you: bit,
  changes_requested: bit,
});
export type PrObservation = z.infer<typeof prObservation>;

export const sessionOutcome = z.strictObject({
  session_id: z.string().refine((value) => isSessionId(value) && safeIdentifier(value)),
  key: evaluationKey,
  mode: z.enum(["draft", "pair", "own"]),
  provider: evaluationName.nullable(),
  model: evaluationName.nullable(),
  model_mixed: bit,
  task_kind: evaluationName.nullable(),
  context_mode: z.literal("off"),
  tests_result: testsResultSchema,
  input_tokens: count,
  output_tokens: count,
  cache_read_tokens: count,
  cache_write_tokens: count,
  cost_usd: measure,
  duration_seconds: measure,
  waiting_minutes: measure,
  approvals: count,
  denials: count,
  pr_key: evaluationKey.nullable(),
  pr_opened: z.enum(["yes", "no", "unknown"]),
  pr_status: prStatus,
  days_to_merge: measure,
  changes_requested: bit,
  review_rounds: count,
});
export type SessionOutcome = z.infer<typeof sessionOutcome>;
