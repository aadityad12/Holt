import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

/**
 * Pairing codes and session secrets. The database stores only the SHA-256 of
 * each (lowercase hex, 64 characters), never the value itself.
 */

/** Crockford base32: digits and letters without I, L, O and U. */
export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Characters in a pairing code: 60 random bits. */
export const PAIRING_CODE_LENGTH = 12;
/** Random bytes in a session secret. */
export const SESSION_SECRET_BYTES = 32;

/** The SHA-256 of `text` (UTF-8) as lowercase hex. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Compares two equal-length hex digests without an early exit. */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A new pairing code: PAIRING_CODE_LENGTH characters from a CSPRNG, without modulo bias. */
export function newPairingCode(): string {
  let code = "";
  for (let index = 0; index < PAIRING_CODE_LENGTH; index += 1) {
    code += CROCKFORD_ALPHABET.charAt(randomInt(CROCKFORD_ALPHABET.length));
  }
  return code;
}

/** A code as it is printed: groups of four joined by dashes, such as 7K3M-Q9XD-4HTA. */
export function formatPairingCode(code: string): string {
  return code.match(/.{1,4}/g)?.join("-") ?? code;
}

const ALIASES: Readonly<Record<string, string>> = { I: "1", L: "1", O: "0" };
const NORMALIZED = new RegExp(`^[${CROCKFORD_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`);

/**
 * What the owner typed, as the code it stands for: upper case, without dashes
 * and spaces, with the Crockford look-alikes I and L read as 1 and O as 0.
 * Undefined when the result cannot be a code (wrong length, or a character
 * outside the alphabet such as U).
 */
export function normalizePairingCode(input: string): string | undefined {
  if (input.length > 64) {
    return undefined;
  }
  const cleaned = input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[ILO]/g, (char) => ALIASES[char] ?? char);
  return NORMALIZED.test(cleaned) ? cleaned : undefined;
}

/** A new session secret: SESSION_SECRET_BYTES random bytes, base64url (43 characters). */
export function newSessionSecret(): string {
  return randomBytes(SESSION_SECRET_BYTES).toString("base64url");
}

const SESSION_SECRET = /^[A-Za-z0-9_-]{43}$/;

/** True when `value` has the shape of a session secret. */
export function isSessionSecretShape(value: string): boolean {
  return SESSION_SECRET.test(value);
}
