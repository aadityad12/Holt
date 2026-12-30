import { classifyHref } from "../href.js";

/**
 * Where a link in somebody's GitHub text goes. A relative one means GitHub and never Holt, so
 * nothing that comes out of here can open a screen of this app.
 */
export function githubHref(raw: unknown, repo: string, folder = "blob"): string | undefined {
  if (typeof raw !== "string" || raw.trim().startsWith("#")) return undefined;
  const found = classifyHref(raw);
  if (found.kind === "disallowed") return undefined;
  let href = found.href;
  if (found.kind === "internal") {
    const base = href.startsWith("/") ? "" : `${repo}/${folder}/HEAD/`;
    const resolved = classifyHref(new URL(href, `https://github.com/${base}`).href);
    if (resolved.kind !== "external") return undefined;
    href = resolved.href;
  }
  // Spelling out Holt's own address must not get round the rule.
  return new URL(href).host === globalThis.location?.host ? undefined : href;
}

const IMAGE_HOSTS = new Set(
  ["user-images", "raw", "private-user-images", "camo", "avatars"].map(
    (name) => `${name}.githubusercontent.com`,
  ),
);
const GITHUB_IMAGE_PATH = /^\/(?:user-attachments\/assets\/|[^/]+\/[^/]+\/(?:assets|raw)\/)[^/]/;

/** The address on this host that serves an image of GitHub's, for those the server will fetch. */
export function proxiedImage(src: string): string | undefined {
  const found = classifyHref(src);
  if (found.kind !== "external") return undefined;
  const url = new URL(found.href);
  const allowed =
    url.port === "" &&
    (IMAGE_HOSTS.has(url.hostname) ||
      (url.hostname === "github.com" &&
        GITHUB_IMAGE_PATH.test(url.pathname) &&
        // An encoded slash could climb out of the path that was just checked.
        !/%2f/i.test(url.pathname)));
  return allowed ? `/api/scout/images?url=${encodeURIComponent(url.href)}` : undefined;
}
