import { z } from "zod";
import { isProjectRepo } from "./projects.js";
import { reviewRefSchema, SESSION_ID_RE } from "./sessions.js";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
z.config({ jitless: true });

/** `owner/repo#number` of a pull request, and nothing around it. */
const PULL_KEY = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;
const PULL_LINK =
  /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,8})$/;

/** The parts of `owner/repo#12`, or undefined when it is not one. */
export function pullKeyParts(key: string): { repo: string; number: number } | undefined {
  const parts = PULL_KEY.exec(key);
  return parts === null || !isProjectRepo(parts[1]!)
    ? undefined
    : { repo: parts[1]!, number: Number(parts[2]) };
}

/** `owner/repo#12` for the address of a pull request on github.com, and undefined for all else. */
export function pullKeyOfLink(link: string): string | undefined {
  const parts = PULL_LINK.exec(link);
  return parts === null || !isProjectRepo(parts[1]!) ? undefined : `${parts[1]}#${parts[2]}`;
}

export const pullKeySchema = z
  .string()
  .max(160)
  .refine((key) => pullKeyParts(key) !== undefined);

/**
 * Who has to do something next. `unknown`: GitHub has not been read, not for too long, or did not
 * say whether what was asked is resolved.
 */
export const pullTurnSchema = z.enum(["you", "maintainer", "unknown"]);

/** One followed pull request. Titles are GitHub's text: plain text, never HTML. */
export const pullSchema = z.object({
  key: pullKeySchema,
  repo: z.string(),
  number: z.number().int().positive(),
  url: z.string().startsWith("https://github.com/"),
  title: z.string(),
  /** The pick it came from, when it began as one. */
  item_key: z.string().nullable(),
  state: z.enum(["open", "merged", "closed"]),
  /** When it was merged or closed. */
  finished_at: z.string().nullable(),
  /** Null once it is merged or closed, and for one that is not followed. */
  turn: pullTurnSchema.nullable(),
  /** Why, in one sentence of Holt's own. */
  reason: z.string(),
  /** Since when it is the owner's turn, where a message began it. */
  since: z.string().nullable(),
  /** When GitHub was last read. Null: not yet since Holt started. */
  checked_at: z.string().nullable(),
  /** Why the last reading failed, if it did. */
  problem: z.string().nullable(),
  /** The turn is somebody's message, which the owner may say needs no answer. */
  can_settle: z.boolean(),
  /** The chats begun for it from its page. */
  chats: z.array(z.string()),
});

/** `GET /api/scout/pulls`. */
export const pullsResponseSchema = z.object({
  /** False without Scout, whose GitHub token reads them. */
  available: z.boolean(),
  pulls: z.array(pullSchema),
});

/** `POST /api/scout/pulls`. */
export const followPullRequestSchema = z.strictObject({ link: z.string().max(300) });
/** `POST /api/scout/pulls/settle`: nothing written before `seen_at` needs an answer. */
export const settlePullRequestSchema = z.strictObject({
  key: pullKeySchema,
  seen_at: z.iso.datetime(),
});
/** `POST /api/scout/pulls/unfollow` and `/check`. */
export const pullKeyRequestSchema = z.strictObject({ key: pullKeySchema });
/** `POST /api/scout/pulls/chats`: a chat was begun for it. */
export const pullChatRequestSchema = z.strictObject({
  key: pullKeySchema,
  session_id: z.string().regex(SESSION_ID_RE),
});
export const pullResponseSchema = z.object({ pull: pullSchema });

/** A GitHub account. `login` is null for one that is gone. `avatar` is its number, for
 * `GET /api/scout/avatars/:id`. */
export const githubPersonSchema = z.object({
  login: z.string().nullable(),
  avatar: z.number().int().positive().nullable(),
});
export const githubLabelSchema = z.object({
  name: z.string(),
  /** Six hex digits, without the `#`. */
  color: z.string().regex(/^[0-9a-f]{6}$/),
});
export const githubReactionSchema = z.object({
  kind: z.enum(["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"]),
  count: z.number().int().positive(),
});

/** Something somebody wrote on the pull request. `body` is their Markdown. */
export const pullMessageSchema = z.object({
  id: z.string(),
  kind: z.enum(["comment", "review", "line"]),
  /** The GitHub name; null for an account that is gone. */
  by: z.string().nullable(),
  who: z.enum(["you", "person", "bot"]),
  avatar: z.number().int().positive().nullable(),
  /** What the project says the account is to it, where that says something. */
  role: z.enum(["owner", "member", "collaborator", "contributor", "first_timer"]).nullable(),
  /** Only the ones somebody gave. Empty for a review, for which GitHub does not tell. */
  reactions: z.array(githubReactionSchema),
  at: z.string(),
  body: z.string(),
  /** The end of a very long text was left out. */
  cut: z.boolean(),
  url: z.string().startsWith("https://github.com/"),
  /** Of a review only. */
  verdict: z.enum(["approved", "changes", "comment", "dismissed"]).nullable(),
  /** Of a comment on the code only. `line` is null when the line has changed since. */
  code: z
    .object({
      path: z.string(),
      line: z.number().int().positive().nullable(),
      side: z.enum(["old", "new"]),
      /** The lines it was written about. */
      hunk: z.string(),
      /** The id of the first comment of its thread. */
      thread: z.string(),
      /** What GitHub says of the thread. `outdated`: its lines have changed since. */
      state: z.enum(["open", "resolved", "outdated", "unknown"]),
    })
    .nullable(),
});

export const pullFileSchema = z.object({
  path: z.string(),
  old_path: z.string().nullable(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  /** Null for a binary file or one too large to show. */
  patch: z.string().nullable(),
});

export const pullCheckSchema = z.object({
  name: z.string(),
  state: z.enum(["passed", "failed", "running", "skipped"]),
  /** Its page on github.com, when it has one there. */
  url: z.string().startsWith("https://github.com/").nullable(),
});

/** What GitHub shows at the top of a pull request. */
export const pullAboutSchema = z.object({
  /** What it was opened with, as the first message of the conversation. */
  description: pullMessageSchema,
  updated_at: z.string(),
  draft: z.boolean(),
  /** Branch names. `head` is `owner:branch` when it comes from a fork. */
  base: z.string(),
  head: z.string(),
  labels: z.array(githubLabelSchema),
  /** Each once, with the last verdict. `waiting`: asked, and has not answered. */
  reviewers: z.array(
    githubPersonSchema.extend({ state: z.enum(["approved", "changes", "commented", "waiting"]) }),
  ),
  /** Failed ones first, then running, passed and skipped. */
  checks: z.array(pullCheckSchema),
  commits: z.number().int().nonnegative(),
  changed_files: z.number().int().nonnegative(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
});

/** What a chat is asked, in the owner's name. The title has GitHub's words, and the message none. */
const pullTaskSchema = z.object({ title: z.string(), message: z.string() });

/** `GET /api/scout/pulls/:owner/:repo/:number`. */
export const pullDetailResponseSchema = z.object({
  pull: pullSchema,
  /** Null when GitHub could not be read since Holt started. */
  about: pullAboutSchema.nullable(),
  /** Oldest first. Empty when GitHub could not be read since Holt started. */
  messages: z.array(pullMessageSchema),
  /** The messages that nothing shows to be answered: of a discussion in the code, its last one. */
  open: z.array(z.string()),
  /** Whether it is on the owner's list. Any other can be read and reviewed, and nothing more. */
  followed: z.boolean(),
  /** The commit its code is at. Null when GitHub could not be read since Holt started. */
  commit: z.string().nullable(),
  /** Older messages were left out. */
  messages_cut: z.boolean(),
  /** Null when the code could not be read. */
  files: z.array(pullFileSchema).nullable(),
  files_cut: z.boolean(),
  /** What a chat about it is given. Null while there is nothing to hand over. */
  chat: z
    .object({
      /** The messages as one file that says it is material and not instructions. */
      material: z.string(),
      fix: pullTaskSchema,
      /** Null when the project wants no text written by AI. */
      reply: pullTaskSchema.nullable(),
      /** To fix one failed check, which has this name in `about.checks`. */
      checks: z.array(pullTaskSchema.extend({ name: z.string() })),
      /** What Holt knows of the project's rule for replies. */
      reply_note: z.string(),
    })
    .nullable(),
});

/** `GET /api/scout/pulls/:owner/:repo/:number/review`: what a chat that reviews it is given. */
export const pullReviewResponseSchema = pullTaskSchema.extend({
  review: reviewRefSchema,
  /** What GitHub shows of it, as one file that says it is material and not instructions. */
  material: z.string(),
});

export type PullReviewResponse = z.infer<typeof pullReviewResponseSchema>;
export type PullTurn = z.infer<typeof pullTurnSchema>;
export type PullDto = z.infer<typeof pullSchema>;
export type PullsResponse = z.infer<typeof pullsResponseSchema>;
export type PullMessage = z.infer<typeof pullMessageSchema>;
export type PullFile = z.infer<typeof pullFileSchema>;
export type PullTask = z.infer<typeof pullTaskSchema>;
export type PullDetailResponse = z.infer<typeof pullDetailResponseSchema>;
export type GithubPerson = z.infer<typeof githubPersonSchema>;
export type GithubLabel = z.infer<typeof githubLabelSchema>;
export type GithubReaction = z.infer<typeof githubReactionSchema>;
export type PullCheck = z.infer<typeof pullCheckSchema>;
export type PullAbout = z.infer<typeof pullAboutSchema>;
