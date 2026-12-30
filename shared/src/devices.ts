import { z } from "zod";
import { isSessionId } from "./sessions.js";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
z.config({ jitless: true });

/** What a signed-in device may do: `full` is a browser, `usage:push` only uploads usage counts. */
export const deviceScopeSchema = z.enum(["full", "usage:push"]);
export type DeviceScope = z.infer<typeof deviceScopeSchema>;

/** One signed-in device. Never its cookie, nor a digest of it. */
export const deviceSessionSchema = z.strictObject({
  id: z.number().int().positive(),
  device_label: z.string(),
  scope: deviceScopeSchema,
  created_at: z.string(),
  last_seen_at: z.string(),
  /** When the box vouched for this sign-in. Not renewed by pairing from a browser. */
  verified_at: z.string(),
  /** The device whose browser added this one, or null when it was paired on the box. */
  added_by: z.number().int().positive().nullable(),
  /** The device that asked. */
  current: z.boolean(),
});
export type DeviceSessionDto = z.infer<typeof deviceSessionSchema>;

/** `GET /api/devices`. */
export const devicesResponseSchema = z.strictObject({
  devices: z.array(deviceSessionSchema),
  public_origin: z.string(),
  tailscale_login: z.string(),
  /** False for a browser that was itself added by a browser: it cannot add another one. */
  can_pair_browsers: z.boolean(),
});
export type DevicesResponseDto = z.infer<typeof devicesResponseSchema>;

/**
 * `POST /api/devices/pairing-codes`. A `usage:push` code needs the label of the
 * device; a browser names itself when it pairs, so `full` takes none.
 */
export const createPairingCodeRequestSchema = z
  .strictObject({
    scope: deviceScopeSchema.optional(),
    label: z.string().max(40).optional(),
  })
  .refine((value) => (value.scope === "usage:push") === (value.label !== undefined), {
    path: ["label"],
    error: "is required for usage:push, and only for it",
  });
export type CreatePairingCodeRequestDto = z.infer<typeof createPairingCodeRequestSchema>;

/** A new code. It is shown this once; Holt keeps only its digest. */
export const createdPairingCodeSchema = z.strictObject({
  id: z.number().int().positive(),
  /** Grouped as the owner types it: 7K3M-Q9XD-4HTA. */
  code: z.string(),
  /** The page to type the code into. */
  url: z.string(),
  /** The same page with the code in the fragment, which a browser never sends. For the QR code. */
  qr_url: z.string(),
  expires_at: z.string(),
  scope: deviceScopeSchema,
});
export type CreatedPairingCodeDto = z.infer<typeof createdPairingCodeSchema>;

/** Only the browser that created the code can ask how it ended. */
export const PAIRING_CODE_STATUSES = ["pending", "redeemed", "expired", "cancelled"] as const;
export const pairingCodeStatusSchema = z.strictObject({
  id: z.number().int().positive(),
  status: z.enum(PAIRING_CODE_STATUSES),
  device_label: z.string().optional(),
  session_id: z.number().int().positive().optional(),
});
export type PairingCodeStatusDto = z.infer<typeof pairingCodeStatusSchema>;

/** `GET /api/setup`, and the answer to `PUT /api/setup`. */
export const setupStatusSchema = z.strictObject({
  dismissed: z.boolean(),
  /** Two or more browsers are signed in now. */
  has_paired_second_device: z.boolean(),
  /** An agent has finished a turn in some chat. */
  has_completed_chat: z.boolean(),
  first_task_session_id: z.string().nullable(),
  optional: z.strictObject({
    ntfy_configured: z.boolean(),
    latex_enabled: z.boolean(),
    scout_connected: z.boolean(),
  }),
  public_origin: z.string(),
});
export type SetupStatusDto = z.infer<typeof setupStatusSchema>;

/** `PUT /api/setup`. What is left out stays as it is. */
export const updateSetupRequestSchema = z
  .strictObject({
    dismissed: z.boolean().optional(),
    first_task_session_id: z
      .string()
      .refine(isSessionId, { error: "must be a valid session id" })
      .nullable()
      .optional(),
  })
  .refine((value) => value.dismissed !== undefined || value.first_task_session_id !== undefined, {
    error: "at least one field is required",
  });
export type UpdateSetupRequestDto = z.infer<typeof updateSetupRequestSchema>;
