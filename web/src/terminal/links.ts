/**
 * Links in the terminal. What the agent prints is not trusted: a link is
 * opened only when it is `https://`, only after the owner said yes, and
 * without giving the new page a handle on this one.
 */

export interface LinkEnvironment {
  /** Asks the owner. Receives the exact address that would open. */
  confirm: (message: string) => boolean;
  open: (url: string, target: string, features: string) => unknown;
}

const MAX_LINK_CHARS = 2048;

function hasControlOrSpace(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** The address to open, or undefined when the text is not a plain `https://` link. */
export function safeHttpsLink(text: string): string | undefined {
  if (text.length > MAX_LINK_CHARS || hasControlOrSpace(text)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  // `protocol` is lowercase and without a scheme trick: `javascript:`, `http:`,
  // `data:`, `file:` and the rest all fail here.
  if (url.protocol !== "https:" || url.hostname === "") {
    return undefined;
  }
  if (url.username !== "" || url.password !== "") {
    return undefined;
  }
  return url.href;
}

const browserEnvironment: LinkEnvironment = {
  confirm: (message) => window.confirm(message),
  open: (url, target, features) => window.open(url, target, features),
};

/** Opens an `https://` link in a new tab after the owner confirmed. Returns whether it opened. */
export function activateLink(text: string, env: LinkEnvironment = browserEnvironment): boolean {
  const href = safeHttpsLink(text);
  if (href === undefined) {
    return false;
  }
  if (!env.confirm(`Open this link in a new tab?\n\n${href}\n\nIt came from the terminal.`)) {
    return false;
  }
  env.open(href, "_blank", "noopener,noreferrer");
  return true;
}

/** Matches only `https://` addresses: the link provider underlines nothing else. */
export const HTTPS_LINK_REGEX =
  /https:\/\/[^\s"'<>\u007f-\u009f]{0,1999}[^\s"'<>\u007f-\u009f.,;:)\]]/;
