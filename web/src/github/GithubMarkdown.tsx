import {
  Component,
  createContext,
  memo,
  useContext,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import Markdown, { type Components, type Options } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { classifyHref } from "../href.js";
import { CodeBlock } from "./CodeBlock.js";
import { proxiedImage } from "./links.js";
import { rehypeGithub, remarkLineBreaks, type TreeNode } from "./plugins.js";
import "./github-markdown.css";

const ALIGNED = ["div", "p", "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "td", "th"];

/** What GitHub keeps of the HTML in a text, without anything that styles, names or runs. */
const SCHEMA = {
  tagNames: [
    ...ALIGNED,
    ..."a b blockquote br code dd del details dl dt em hr i img input ins kbd li ol".split(" "),
    ..."picture pre q rp rt ruby s samp section span strike strong sub summary sup".split(" "),
    ..."tbody tfoot thead tt ul var".split(" "),
  ],
  attributes: {
    ...Object.fromEntries(ALIGNED.map((tag) => [tag, ["align"]])),
    a: ["href", "title"],
    img: ["src", "alt", "title", "width", "height"],
    code: [["className", /^language-./] as [string, RegExp]],
    ul: [["className", "contains-task-list"] as [string, string]],
    ol: ["start", ["className", "contains-task-list"] as [string, string]],
    li: [["className", "task-list-item"] as [string, string]],
    input: [["type", "checkbox"] as [string, string], "disabled", "checked"],
    details: ["open"],
    blockquote: ["dataAlert"],
    section: ["dataFootnotes", ["className", "footnotes"] as [string, string]],
    h2: ["align", ["className", "sr-only"] as [string, string]],
    td: ["align", "colSpan", "rowSpan"],
    th: ["align", "colSpan", "rowSpan"],
  },
  required: { input: { disabled: true, type: "checkbox" } },
  protocols: { href: ["https"], src: ["https"] },
  // These go with what is inside them. Of other unknown tags the text stays.
  strip: ["script", "style", "svg", "math", "iframe"],
};

/** The width up to which an image counts as an icon. */
const ICON_PX = 32;

const InLink = createContext(false);

function Link({ href, title, children }: ComponentProps<"a">) {
  const found = classifyHref(href);
  if (found.kind !== "external") return <span>{children}</span>;
  return (
    <a href={found.href} title={title} target="_blank" rel="noopener noreferrer nofollow">
      <InLink.Provider value>{children}</InLink.Provider>
    </a>
  );
}

/** An image through this host, or a way to the original where this host will not fetch it. */
function Image({ src, alt, title, width, height }: ComponentProps<"img">) {
  const linked = useContext(InLink);
  const [failed, setFailed] = useState<string>();
  const address = typeof src === "string" ? src : "";
  const through = proxiedImage(address);
  const size = (value: unknown) => (/^\d+$/.test(String(value)) ? Number(value) : undefined);
  if (through !== undefined && failed !== through) {
    return (
      <img
        src={through}
        alt={alt ?? ""}
        title={title}
        width={size(width)}
        height={size(height)}
        loading="lazy"
        onError={() => setFailed(through)}
      />
    );
  }
  // A small icon without words is only there for its looks.
  if (alt === "" && (size(width) ?? Infinity) <= ICON_PX) return null;
  const label = alt || "Image";
  // A link cannot hold another link.
  return linked ? <span>{label}</span> : <Link href={address}>{label}</Link>;
}

function textOf(node: TreeNode): string {
  return node.value ?? node.children?.map(textOf).join("") ?? "";
}

const COMPONENTS: Components = {
  a: Link,
  img: Image,
  pre: ({ node, children }) => {
    const pre = node as unknown as TreeNode;
    const [only, more] = pre.children ?? [];
    const classes = only?.tagName === "code" && !more ? only.properties?.["className"] : undefined;
    const language = Array.isArray(classes)
      ? String(classes[0]).slice("language-".length).toLowerCase()
      : undefined;
    return (
      <CodeBlock code={textOf(pre)} {...(language ? { language } : {})}>
        {children}
      </CodeBlock>
    );
  },
  table: ({ children }) => (
    <div className="gh-md-table" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
  input: ({ checked }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      disabled
      readOnly
      aria-label={checked ? "Completed task" : "Incomplete task"}
    />
  ),
  blockquote: ({ node, children }) => {
    const kind = (node as unknown as TreeNode).properties?.["dataAlert"];
    if (typeof kind !== "string") return <blockquote>{children}</blockquote>;
    return (
      <blockquote data-alert={kind}>
        <p className="gh-md-alert-title">{kind[0]!.toUpperCase() + kind.slice(1)}</p>
        {children}
      </blockquote>
    );
  },
};

const REMARK: Options["remarkPlugins"] = [[remarkGfm, { singleTilde: false }], remarkLineBreaks];
// Links back from a footnote would go to a place in this page, which nothing here links to.
const REHYPE_OPTIONS = { footnoteBackContent: () => [] };

/** Quotes this deep are nobody's words, and reading thousands of them would hold up the page. */
const TOO_DEEP = /^(?:[ \t]{0,3}>){100}/m;

const Raw = ({ text }: { text: string }) => <p className="gh-md-raw">{text}</p>;

/** Shows the text as it is where it cannot be laid out, such as elements thousands deep. */
class Fallback extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? <Raw text={this.props.text} /> : this.props.children;
  }
}

export interface GithubMarkdownProps {
  /** `owner/name` of the repository the text is in. */
  repo: string;
  children: string;
}

/** The text of an issue, pull request or comment, as github.com shows it. */
export const GithubMarkdown = memo(function GithubMarkdown({
  repo,
  children,
}: GithubMarkdownProps) {
  const rehype = useMemo<Options["rehypePlugins"]>(
    // Sanitising stays last: what comes before it works on somebody's raw HTML.
    () => [rehypeRaw, [rehypeGithub, { repo }], [rehypeSanitize, SCHEMA]],
    [repo],
  );
  if (TOO_DEEP.test(children))
    return (
      <div className="gh-md">
        <Raw text={children} />
      </div>
    );
  return (
    <div className="gh-md">
      <Fallback key={children} text={children}>
        <Markdown
          remarkPlugins={REMARK}
          remarkRehypeOptions={REHYPE_OPTIONS}
          rehypePlugins={rehype}
          components={COMPONENTS}
        >
          {children}
        </Markdown>
      </Fallback>
    </div>
  );
});
