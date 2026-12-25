import { z } from "zod";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
z.config({ jitless: true });

/**
 * Approvals: the owner's answer to an agent that asks before it acts.
 *
 * An approval is Holt's own record of one request (`approvals` table). Its id is
 * made by Holt, never taken from the agent, and it names one request of one
 * session: an id of another session decides nothing.
 */

/** `apr_` and 24 hex digits. */
export const APPROVAL_ID_RE = /^apr_[0-9a-f]{24}$/;
export const isApprovalId = (value: unknown): value is string =>
  typeof value === "string" && APPROVAL_ID_RE.test(value);

/** A deny note is kept to this many characters. */
export const APPROVAL_MESSAGE_MAX_CHARS = 500;
/** The shell command or file path of a request, kept to this many UTF-8 bytes. */
export const APPROVAL_COMMAND_MAX_BYTES = 8 * 1024;
export const APPROVAL_PATH_MAX_BYTES = 1024;
/** What the card tells the owner when the guard will refuse an action even if approved. */
export const APPROVAL_GUARD_NOTE = "the guard will block this";
/** What the card tells the owner when a request is cut. */
export const APPROVAL_TRUNCATED_NOTE =
  "This request was truncated and is not shown in full — inspect in the terminal or deny.";

export const APPROVAL_STATUSES = ["pending", "approved", "denied", "expired"] as const;
export const approvalStatusSchema = z.enum(APPROVAL_STATUSES);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

export const APPROVAL_SOURCES = ["chat", "terminal"] as const;
export const approvalSourceSchema = z.enum(APPROVAL_SOURCES);
export type ApprovalSource = z.infer<typeof approvalSourceSchema>;

/** What the owner's browser knows of one request. Already redacted and cut. */
export const approvalSchema = z.strictObject({
  id: z.string().regex(APPROVAL_ID_RE),
  session_id: z.string(),
  source: approvalSourceSchema,
  tool: z.string().max(200),
  /** The tool's input as short plain text. */
  summary: z.string(),
  /** A shell command, exactly as the agent wants to run it. */
  command: z.string().optional(),
  /** The file a read, write or edit is about. */
  file_path: z.string().optional(),
  /** A unified diff of an edit. */
  diff: z.string().optional(),
  /** The input mentions an action the guard blocks (a GitHub write, `git push`). */
  guard_warning: z.boolean(),
  /**
   * Part of the request was cut and is not shown in full: the card says so and cannot be
   * approved, because the owner would be approving text they cannot read.
   */
  truncated: z.boolean().optional(),
  /** Full access would not ask about this: the card offers "Allow and stop asking". */
  full_runs: z.boolean().optional(),
  status: approvalStatusSchema,
  /** The owner's note of a denial, or why a request expired. */
  decision_message: z.string().nullable(),
  created_at: z.string(),
  expires_at: z.string(),
  decided_at: z.string().nullable(),
});
export type ApprovalDto = z.infer<typeof approvalSchema>;

export const approvalResponseSchema = z.strictObject({ approval: approvalSchema });
export type ApprovalResponse = z.infer<typeof approvalResponseSchema>;

export const approvalsResponseSchema = z.strictObject({ approvals: z.array(approvalSchema) });
export type ApprovalsResponse = z.infer<typeof approvalsResponseSchema>;

/** `POST /api/approvals/:id`. `sessionId`, when sent, must be the session the request belongs to. */
export const decideApprovalRequestSchema = z
  .strictObject({
    decision: z.enum(["approve", "deny"]),
    message: z.string().max(APPROVAL_MESSAGE_MAX_CHARS).optional(),
    sessionId: z.string().optional(),
    /** With an approval: the chat also goes to Full access. */
    stop_asking: z.literal(true).optional(),
  })
  .refine((body) => body.stop_asking === undefined || body.decision === "approve");
export type DecideApprovalRequest = z.infer<typeof decideApprovalRequestSchema>;
