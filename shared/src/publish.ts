import { z } from "zod";
import { sessionModeSchema } from "./sessions.js";
import { auditFindingSchema } from "./workspaces.js";

z.config({ jitless: true });

export const publishPreviewSchema = z.strictObject({
  session_id: z.string(),
  key: z.string(),
  repo: z.string(),
  mode: sessionModeSchema,
  branch: z.string().nullable(),
  base_branch: z.string().nullable(),
  /** The commit the preview is of. A publish names it, so only what was reviewed is sent. */
  head: z.string().nullable(),
  clone_path: z.string(),
  ready: z.boolean(),
  blockers: z.array(z.string()),
  commits: z.array(z.string()),
  /** Who wrote the commits, as `Name <email>`. */
  authors: z.array(z.string()),
  diff_stat: z.string(),
  diff: z.string(),
  diff_truncated: z.boolean(),
  title: z.string(),
  body: z.string(),
  base: z.string().nullable(),
  pr_facts: z.array(z.string()),
  requires_attestation: z.boolean(),
  /** The sentence the text must keep. Only a briefing's `pr.json` names one. */
  disclosure: z.string().nullable(),
  /** What the project's policy asks for, as the scout wrote it. Not a sentence to match. */
  disclosure_note: z.string().nullable(),
  commands: z.array(z.string()),
  /** Set when the branch has an open pull request: the commits go to it, with no new text. */
  pull: z
    .strictObject({
      number: z.number().int().positive(),
      url: z.string().startsWith("https://github.com/"),
      title: z.string(),
    })
    .optional(),
});

/** Line and control characters: a title is one plain line. */
// eslint-disable-next-line no-control-regex
const TITLE_CONTROL = /[\x00-\x1f\x7f\u0085\u2028\u2029]/;
const title = z
  .string()
  .max(256)
  .refine((value) => !TITLE_CONTROL.test(value));
const body = z
  .string()
  .max(60_000)
  .refine((value) => !value.includes("\0"));
export const publishTextRequestSchema = z.strictObject({
  session_id: z.string(),
  title,
  body,
});
export const publishTextResponseSchema = z.strictObject({
  ok: z.boolean(),
  problems: z.array(z.string()),
});
export const publishRequestSchema = publishTextRequestSchema.extend({
  /** The commit of the preview that was reviewed. */
  head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  attested: z.boolean().optional(),
});
export const publishResponseSchema = z.strictObject({
  ok: z.literal(true),
  pr_url: z.url().refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" && url.hostname === "github.com" && !url.username && !url.password
    );
  }),
  branch: z.string(),
  base: z.string(),
  key: z.string(),
});
export const publishErrorSchema = z.strictObject({
  ok: z.literal(false),
  reason: z.string(),
  problems: z.array(z.string()).optional(),
  findings: z.array(auditFindingSchema).optional(),
});

export type PublishPreview = z.infer<typeof publishPreviewSchema>;
export type PublishTextRequest = z.infer<typeof publishTextRequestSchema>;
export type PublishTextResponse = z.infer<typeof publishTextResponseSchema>;
export type PublishRequest = z.infer<typeof publishRequestSchema>;
export type PublishResponse = z.infer<typeof publishResponseSchema>;
export type PublishError = z.infer<typeof publishErrorSchema>;
