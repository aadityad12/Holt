export const INBOX_ID_RE = /^inb_[0-9a-f]{24}$/;

export function isInboxId(value: unknown): value is string {
  return typeof value === "string" && INBOX_ID_RE.test(value);
}
