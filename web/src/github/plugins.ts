import { githubHref } from "./links.js";

/** Just enough of the Markdown and HTML trees for the steps below. */
export interface TreeNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: TreeNode[] | undefined;
}

const EMOJI: Record<string, string> = Object.fromEntries(
  (
    "+1:👍 -1:👎 smile:😄 laughing:😆 joy:😂 wink:😉 blush:😊 thinking:🤔 confused:😕 cry:😢 " +
    "sob:😭 scream:😱 sunglasses:😎 heart:❤️ broken_heart:💔 tada:🎉 rocket:🚀 eyes:👀 fire:🔥 " +
    "sparkles:✨ star:⭐ zap:⚡ boom:💥 bug:🐛 wrench:🔧 hammer:🔨 construction:🚧 warning:⚠️ " +
    "x:❌ white_check_mark:✅ heavy_check_mark:✔️ question:❓ exclamation:❗ bulb:💡 memo:📝 " +
    "book:📖 lock:🔒 package:📦 art:🎨 recycle:♻️ pray:🙏 clap:👏 wave:👋 muscle:💪 100:💯 " +
    "ok_hand:👌 raised_hands:🙌 ship:🚢 shipit:🚢 checkered_flag:🏁 hourglass:⌛"
  )
    .split(" ")
    .map((pair) => pair.split(":")),
);

/** A comment on GitHub keeps its line breaks, unlike a Markdown file. */
export function remarkLineBreaks() {
  const visit = (node: TreeNode): void => {
    node.children = node.children?.flatMap((child) => {
      if (child.type !== "text" || !child.value?.includes("\n")) {
        visit(child);
        return [child];
      }
      return child.value
        .split("\n")
        .flatMap((value, index) =>
          index === 0 ? [{ type: "text", value }] : [{ type: "break" }, { type: "text", value }],
        );
    });
  };
  return visit;
}

// Every repeat is bounded, so that no text can make the search slow.
const REFERENCE = new RegExp(
  [
    String.raw`(?<![\p{L}\p{N}_@/.+\x60-])@(?<user>[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38})(?![\p{L}\p{N}_/-]|\.\w)`,
    String.raw`(?<![\p{L}\p{N}_/.#@-])(?<repo>[a-z\d][a-z\d-]{0,38}\/[\w.-]{1,100})#(?<other>[1-9]\d{0,9})(?![\p{L}\p{N}_])`,
    String.raw`(?<![\p{L}\p{N}_/#&@.-])#(?<number>[1-9]\d{0,9})(?![\p{L}\p{N}_])`,
    String.raw`(?<![\p{L}\p{N}_/#@-])(?<sha>[\da-f]{40})(?![\p{L}\p{N}_-])`,
    `:(?<emoji>${Object.keys(EMOJI).join("|").replace("+", "\\+")}):`,
  ].join("|"),
  "giu",
);

const link = (href: string, value: string): TreeNode => ({
  type: "element",
  tagName: "a",
  properties: { href },
  children: [{ type: "text", value }],
});

function references(text: string, repo: string): TreeNode[] {
  const parts: TreeNode[] = [];
  let done = 0;
  for (const match of text.matchAll(REFERENCE)) {
    const { user, repo: other, other: theirs, number, sha, emoji } = match.groups!;
    parts.push({ type: "text", value: text.slice(done, match.index) });
    done = match.index + match[0].length;
    if (emoji) parts.push({ type: "text", value: EMOJI[emoji.toLowerCase()] ?? match[0] });
    else if (user) parts.push(link(`https://github.com/${user}`, match[0]));
    else if (sha) {
      parts.push(link(`https://github.com/${repo}/commit/${sha}`, sha.slice(0, 7)));
    } else {
      // GitHub sends an issue address on to the pull request where the number is one.
      const href = `https://github.com/${other ?? repo}/issues/${theirs ?? number}`;
      parts.push(link(href, match[0]));
    }
  }
  if (done === 0) return [{ type: "text", value: text }];
  parts.push({ type: "text", value: text.slice(done) });
  return parts;
}

const ISSUE_URL =
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(#issuecomment-\d+)?$/;

/** A bare issue or pull request address reads as `#12`, as GitHub shortens it. */
function shorten(node: TreeNode, repo: string): void {
  const only = node.children?.length === 1 ? node.children[0] : undefined;
  if (only?.type !== "text" || only.value !== node.properties?.["href"]) return;
  const found = ISSUE_URL.exec(only.value ?? "");
  if (found === null) return;
  const [, where = "", number, comment] = found;
  const prefix = where.toLowerCase() === repo.toLowerCase() ? "" : where;
  only.value = `${prefix}#${number}${comment ? " (comment)" : ""}`;
}

/** Turns a quote that starts with `[!NOTE]` and the like into an alert. */
function markAlert(quote: TreeNode): void {
  const elements = (node: TreeNode) =>
    node.children?.filter((child) => child.type === "element" || child.value?.trim()) ?? [];
  const [first] = elements(quote);
  if (first?.tagName !== "p") return;
  const [marker, next] = first.children ?? [];
  const found = /^\[!(note|tip|important|warning|caution)\]\s*$/i.exec(marker?.value ?? "");
  if (found === null || (next !== undefined && next.tagName !== "br")) return;
  first.children = first.children!.slice(2);
  if (elements(first).length === 0) quote.children!.splice(quote.children!.indexOf(first), 1);
  quote.properties = { ...quote.properties, dataAlert: found[1]!.toLowerCase() };
}

/** Links, image addresses, alerts and references, on the tree that is about to be sanitised. */
export function rehypeGithub({ repo }: { repo: string }) {
  const visit = (node: TreeNode, plain: boolean): void => {
    const properties = node.properties ?? {};
    if (node.tagName === "a") {
      shorten(node, repo);
      properties["href"] = githubHref(properties["href"], repo);
    } else if (node.tagName === "img") {
      properties["src"] = githubHref(properties["src"], repo, "raw");
    } else if (node.tagName === "blockquote") {
      // Only the step here says what is an alert, not an attribute somebody typed.
      delete properties["dataAlert"];
      markAlert(node);
    }
    const literal = plain || node.tagName === "a" || node.tagName === "code";
    const keep = literal || node.tagName === "pre";
    node.children = node.children?.flatMap((child) => {
      if (child.type === "text" && !keep) return references(child.value ?? "", repo);
      visit(child, keep);
      return [child];
    });
  };
  return (tree: TreeNode): void => visit(tree, false);
}
