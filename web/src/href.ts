const DUMMY_BASE = "https://holt.invalid/base/";
// eslint-disable-next-line no-control-regex
const RAW_CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
const ENCODED_CONTROL_CHAR = /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i;
const ENCODED_BACKSLASH = /%5c/i;

function hasControlChars(value: string): boolean {
  return RAW_CONTROL_CHAR.test(value) || ENCODED_CONTROL_CHAR.test(value);
}

export type HrefClassification =
  { kind: "internal"; href: string } | { kind: "external"; href: string } | { kind: "disallowed" };

/**
 * Allows only `https://` external URLs and same-origin relative in-app destinations
 * (e.g. `picks`, `?filter=open`, `/picks`, `./x`, `../x`, `#section`).
 * Rejects protocol-relative `//`, `/\`, backslashes, raw/encoded control characters,
 * credentials in an `https:` URL (including an empty `@`),
 * `https:foo`, `https:///foo`, `javascript:`, `data:`, `http:`, `vbscript:`, etc.
 */
export function classifyHref(rawHref: string | undefined): HrefClassification {
  if (typeof rawHref !== "string" || hasControlChars(rawHref)) {
    return { kind: "disallowed" };
  }
  const trimmed = rawHref.trim();
  if (
    trimmed === "" ||
    trimmed.includes("\\") ||
    ENCODED_BACKSLASH.test(trimmed) ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\")
  ) {
    return { kind: "disallowed" };
  }

  if (/^https:/i.test(trimmed)) {
    if (!/^https:\/\/[^/\\]/i.test(trimmed)) {
      return { kind: "disallowed" };
    }
    // The parser drops an empty userinfo (`https://@host`), so look at the raw authority too.
    const authority = trimmed.slice("https://".length).split(/[/?#]/, 1)[0] ?? "";
    if (authority.includes("@")) {
      return { kind: "disallowed" };
    }
    try {
      const url = new URL(trimmed);
      if (
        url.protocol === "https:" &&
        url.hostname !== "" &&
        url.username === "" &&
        url.password === ""
      ) {
        return { kind: "external", href: url.href };
      }
    } catch {
      return { kind: "disallowed" };
    }
    return { kind: "disallowed" };
  }

  try {
    const resolved = new URL(trimmed, DUMMY_BASE);
    if (
      resolved.origin === "https://holt.invalid" &&
      resolved.protocol === "https:" &&
      resolved.hostname === "holt.invalid"
    ) {
      return { kind: "internal", href: trimmed };
    }
  } catch {
    return { kind: "disallowed" };
  }

  return { kind: "disallowed" };
}
