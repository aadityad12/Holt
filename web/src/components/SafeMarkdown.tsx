import { isValidElement, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";

/** One `~` is often "about", so only `~~` strikes text out. */
const GFM: [typeof remarkGfm, { singleTilde: false }] = [remarkGfm, { singleTilde: false }];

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

/** Normalizes valid hrefs (including uppercase `HTTPS://`) and drops disallowed ones before sanitize. */
function normalizeHrefNodes(node: HastNode): void {
  if (
    node.type === "element" &&
    node.tagName === "a" &&
    typeof node.properties?.["href"] === "string"
  ) {
    const classified = classifyHref(node.properties["href"]);
    if (classified.kind === "disallowed") {
      delete node.properties["href"];
    } else {
      node.properties["href"] = classified.href;
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      normalizeHrefNodes(child);
    }
  }
}

function rehypeNormalizeHrefs() {
  return (tree: HastNode): void => {
    normalizeHrefNodes(tree);
  };
}

const STRIPPED_TAGS = new Set(["img", "picture", "source"]);

const SAFE_SANITIZE_SCHEMA = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter((tag) => !STRIPPED_TAGS.has(tag)),
  protocols: {
    cite: ["https"],
    href: ["https"],
    longDesc: ["https"],
    src: ["https"],
  },
};

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

/** The node types whose children are text in a line, not blocks. */
const INLINE_PARENTS = new Set([
  "paragraph",
  "heading",
  "emphasis",
  "strong",
  "delete",
  "link",
  "linkReference",
  "tableCell",
]);

/** Turns every piece of raw HTML in the Markdown into text that shows what was written. */
function htmlToText(node: MdNode): void {
  if (!Array.isArray(node.children)) {
    return;
  }
  node.children = node.children.map((child) => {
    if (child.type !== "html") {
      htmlToText(child);
      return child;
    }
    const text = { type: "text", value: child.value ?? "" };
    return INLINE_PARENTS.has(node.type) ? text : { type: "paragraph", children: [text] };
  });
}

function remarkHtmlAsText() {
  return (tree: MdNode): void => {
    htmlToText(tree);
  };
}

export interface SafeMarkdownProps {
  children: string;
  className?: string;
  /** Shows raw HTML as the text it is, instead of leaving it out. It is never parsed as HTML. */
  showHtml?: boolean;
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

function plainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return plainText(node.props.children);
  return "";
}

function CopyablePre({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const text = plainText(children).replace(/\n$/, "");
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  };
  return (
    <div className="safe-md-code">
      <button
        type="button"
        className="safe-md-copy"
        aria-label={copied ? "Copied code" : "Copy code"}
        onClick={copy}
      >
        {copied ? "Copied" : "Copy"}
      </button>
      <pre>{children}</pre>
    </div>
  );
}

const REMARK_PLAIN = [GFM];
const REMARK_SHOW_HTML = [GFM, remarkHtmlAsText];
const REHYPE_PLUGINS = [
  rehypeStripImages,
  rehypeNormalizeHrefs,
  [rehypeSanitize, SAFE_SANITIZE_SCHEMA] as [typeof rehypeSanitize, typeof SAFE_SANITIZE_SCHEMA],
];
const SAFE_URL_TRANSFORM = (url: string) => {
  const classified = classifyHref(url);
  return classified.kind === "disallowed" ? "" : classified.href;
};
const SAFE_COMPONENTS = {
  a: ({ href, children: linkChildren }: { href?: string | undefined; children?: ReactNode }) => (
    <SafeLink href={href}>{linkChildren}</SafeLink>
  ),
  img: ({ alt }: { alt?: string | undefined }) => (alt ? <span>{alt}</span> : null),
  pre: ({ children: preChildren }: { children?: ReactNode }) => (
    <CopyablePre>{preChildren}</CopyablePre>
  ),
};

export function SafeMarkdown({ children, className, showHtml = false }: SafeMarkdownProps) {
  return (
    <div className={className ? `safe-markdown ${className}` : "safe-markdown"}>
      <Markdown
        // Tables, task lists and strikethrough, which models and GitHub write all the time.
        remarkPlugins={showHtml ? REMARK_SHOW_HTML : REMARK_PLAIN}
        rehypePlugins={REHYPE_PLUGINS}
        urlTransform={SAFE_URL_TRANSFORM}
        components={SAFE_COMPONENTS}
      >
        {children}
      </Markdown>
    </div>
  );
}
