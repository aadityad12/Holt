import { z } from "zod";
import type { SessionMode } from "./sessions.js";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
// Set here too, so importing only this module is safe. It must run before any schema is built.
z.config({ jitless: true });

/**
 * What the agent of a chat may do without asking, the strictest first. The runner holds it
 * (agent-runner/chat-common.mjs); docs/threat-model.md says what no level may change.
 */
export const CHAT_PERMISSIONS = ["read", "edit", "full"] as const;
export const chatPermissionSchema = z.enum(CHAT_PERMISSIONS);
export type ChatPermission = z.infer<typeof chatPermissionSchema>;

export const CHAT_PERMISSION_NAMES: Readonly<Record<ChatPermission, string>> = {
  read: "Read only",
  edit: "Can edit",
  full: "Full access",
};

/** Whether `a` allows more than `b`. */
export function isLooser(a: ChatPermission, b: ChatPermission): boolean {
  return CHAT_PERMISSIONS.indexOf(a) > CHAT_PERMISSIONS.indexOf(b);
}

/**
 * Why a chat may not have Full access, or undefined. A Scout pick and a project whose rules
 * are `pair` or `own` keep the limits they have: a level only ever tightens those.
 */
export function fullAccessProblem(chat: {
  /** The Scout pick it is about, if any. */
  key?: string | null | undefined;
  mode: SessionMode;
}): string | undefined {
  if (chat.mode === "pair")
    return "Not available: this project works in pair mode, so the agent asks you before each step.";
  if (chat.mode === "own")
    return "Not available: you write the code in this project, so the agent may not change files.";
  if (typeof chat.key === "string")
    return "Not available: chats about a Scout pick keep the limits of the pick.";
  return undefined;
}

/** `level`, or the most this chat may have. */
export function limitPermission(
  level: ChatPermission,
  chat: Parameters<typeof fullAccessProblem>[0],
): ChatPermission {
  return level === "full" && fullAccessProblem(chat) !== undefined ? "edit" : level;
}

/** `PUT /api/sessions/:id/permission`. */
export const setPermissionRequestSchema = z.strictObject({ permission: chatPermissionSchema });
export type SetPermissionRequest = z.infer<typeof setPermissionRequestSchema>;

/** The level of a chat, and whether the agent's current turn still runs with its earlier limits. */
export const chatPermissionStateSchema = z.strictObject({
  permission: chatPermissionSchema,
  next_turn: z.boolean(),
});
export type ChatPermissionState = z.infer<typeof chatPermissionStateSchema>;
