import type { ReactNode } from "react";
import Markdown from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export type HrefClassification =
  { kind: "internal"; href: string } | { kind: "external"; href: string } | { kind: "disallowed" };

/**
 * Allows only `https:` external URLs and relative in-app paths (`/`, `./`, `../`, `#`).
 * Rejects protocol-relative `//` references, `javascript:`, `data:`, `http:`, `vbscript:`, etc.
 */
export function classifyHref(rawHref: string | undefined): HrefClassification {
  if (typeof rawHref !== "string" || hasControlChars(rawHref)) {
    return { kind: "disallowed" };
  }
  const trimmed = rawHref.trim();
  if (trimmed === "") {
    return { kind: "disallowed" };
  }

  if (
    trimmed === "/" ||
    (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/\\")) ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("#")
  ) {
    return { kind: "internal", href: trimmed };
  }

  if (/^https:/i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.protocol === "https:" && url.hostname !== "") {
        return { kind: "external", href: url.href };
      }
    } catch {
      return { kind: "disallowed" };
    }
  }

  return { kind: "disallowed" };
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** Replaces every `<img>` element node with plain text of its `alt` attribute. */
function stripImageNodes(node: HastNode): void {
  if (!Array.isArray(node.children)) {
    return;
  }
  node.children = node.children.map((child) => {
    if (child.type === "element" && child.tagName === "img") {
      const alt = typeof child.properties?.["alt"] === "string" ? child.properties["alt"] : "";
      return { type: "text", value: alt };
    }
    stripImageNodes(child);
    return child;
  });
}

function rehypeStripImages() {
  return (tree: HastNode): void => {
    stripImageNodes(tree);
  };
}

const SAFE_SANITIZE_SCHEMA = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter((tag) => tag !== "img"),
  protocols: {
    ...defaultSchema.protocols,
    href: ["https"],
  },
};

export interface SafeMarkdownProps {
  children: string;
  className?: string;
}

function SafeLink({ href, children }: { href?: string | undefined; children?: ReactNode }) {
  const classified = classifyHref(href);
  if (classified.kind === "external") {
    return (
      <a href={classified.href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    );
  }
  if (classified.kind === "internal") {
    return <a href={classified.href}>{children}</a>;
  }
  return <span>{children}</span>;
}

export function SafeMarkdown({ children, className }: SafeMarkdownProps) {
  return (
    <div className={className ? `safe-markdown ${className}` : "safe-markdown"}>
      <Markdown
        rehypePlugins={[rehypeStripImages, [rehypeSanitize, SAFE_SANITIZE_SCHEMA]]}
        urlTransform={(url) => {
          const classified = classifyHref(url);
          return classified.kind === "disallowed" ? "" : classified.href;
        }}
        components={{
          a: ({ href, children: linkChildren }) => <SafeLink href={href}>{linkChildren}</SafeLink>,
          img: ({ alt }) => (alt ? <span>{alt}</span> : null),
        }}
      >
        {children}
      </Markdown>
    </div>
  );
}
