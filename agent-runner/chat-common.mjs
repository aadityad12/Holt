/**
 * What the chat runner's parts share (runner.mjs, chat-claude.mjs, chat-codex.mjs):
 * the allowlists of a model choice and small text helpers. Installed root-owned
 * beside the runner; Node's built-ins only.
 */
export const MODES = ["draft", "pair", "own"];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
// The same pattern as CHAT_MODEL_RE (shared/src/events.ts): never a dash first, one known suffix.
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\[1m\])?$/;
export const RESUME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
/** A provider's name in Holt's config. It is only ever echoed back. */
export const PROVIDER_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

export const CAP = 65536;
export const GRACE_MS = 500;
export const STDERR_KEEP = 1024;

/**
 * Which CLI a command is, or undefined. The command's own name decides, never
 * anything else the config says.
 * @param {unknown} command @returns {"claude" | "codex" | undefined}
 */
export function kindOf(command) {
  if (typeof command !== "string" || command.split("/").includes("..")) return undefined;
  const found = command.match(/^(?:\/[A-Za-z0-9_./-]*\/)?(claude|codex)$/);
  return /** @type {"claude" | "codex" | undefined} */ (found?.[1]);
}

/** @param {any} choice @param {boolean} [requireModel] */
export function validateChoice(choice, requireModel = false) {
  if (typeof choice !== "object" || choice === null) return "choice is not an object";
  if (
    choice.provider !== undefined &&
    (typeof choice.provider !== "string" || !PROVIDER_RE.test(choice.provider))
  ) {
    return "unknown provider";
  }
  if (choice.model === undefined || choice.model === null) {
    if (requireModel) return "invalid model";
  } else if (typeof choice.model !== "string" || !MODEL_RE.test(choice.model)) {
    return "invalid model";
  }
  if (
    choice.effort !== undefined &&
    choice.effort !== null &&
    (typeof choice.effort !== "string" || !EFFORTS.includes(choice.effort))
  ) {
    return "invalid effort";
  }
  return undefined;
}

export const cap = (text) => (text.length > CAP ? `${text.slice(0, CAP)}…` : text);
export const plain = (value) => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

/** One short line of plain text from the stderr tail; a cut start loses its partial first word. */
export const compactTail = (text, cut = false) =>
  (cut ? text.replace(/^\S+/, "") : text)
    .replace(/\s+/g, " ")
    .replace(/[^\x20-\x7e]/g, "?")
    .trim();

/** Keeps the last of a child's stderr, for a failed exit. Holt redacts it before it is kept. */
export function stderrTail(stream) {
  let tail = "";
  let cut = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    const all = tail + chunk;
    cut ||= all.length > STDERR_KEEP;
    tail = all.slice(-STDERR_KEEP);
  });
  return () => compactTail(tail, cut);
}
