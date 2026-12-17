/**
 * The pre-send text check for scout actions. Length and base64 limits match
 * `validateAction` (and the Worker). When the oss-scout checkout is a real
 * root-owned directory, the scout's own `check-text` runs too, so Holt shows
 * the same problem the workflow would. A checkout that is missing is not
 * configured. One that exists but is not root's, or is writable by others, or
 * is a symlink, refuses the text: nothing is sent.
 */
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { PublishTextResponse } from "@holt/shared";
import { checkPublishText } from "../publish/text-check.js";
import { ACT_CONTRACT } from "./contract.js";
import { TEXT_TOO_LONG } from "./validate.js";

/** Actions whose title or text the scout checks before `act.yml` runs. */
export const TEXT_ACTIONS = ["submit", "post", "followup", "summary"] as const;

/** What `scout check-text` says when a required disclosure sentence was removed. */
export const DISCLOSURE_PROBLEM =
  "the text must keep the AI-disclosure sentence this project requires";

/** What `scout check-text` says when the text is empty or past the character cap. */
export const TEXT_LENGTH_PROBLEM = `the text must be 1-${ACT_CONTRACT.limits.max_body} characters`;

const LINE_BREAK = /[\r\n\u2028\u2029]/;
const CHECKER_ERROR = "the text checker could not be run";

export type ScoutTrust = "ok" | "missing" | "refused";

export interface ActionTextInput {
  action: string;
  key?: string;
  title?: string;
  body?: string;
  /** The sentence the description must keep, when the client already has it. */
  disclosure?: string | null;
}

const TEXT_REQUEST_KEYS = new Set(["action", "key", "title", "body", "disclosure"]);

/** The JSON body of `POST /api/actions/check-text`. Undefined when it is not that shape. */
export function parseActionTextInput(body: unknown): ActionTextInput | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return undefined;
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((key) => !TEXT_REQUEST_KEYS.has(key))) {
    return undefined;
  }
  if (typeof record["action"] !== "string" || record["action"] === "") {
    return undefined;
  }
  if (record["key"] !== undefined && typeof record["key"] !== "string") {
    return undefined;
  }
  if (record["title"] !== undefined && typeof record["title"] !== "string") {
    return undefined;
  }
  if (record["body"] !== undefined && typeof record["body"] !== "string") {
    return undefined;
  }
  const disclosure = record["disclosure"];
  if (disclosure !== undefined && disclosure !== null && typeof disclosure !== "string") {
    return undefined;
  }
  return {
    action: record["action"],
    ...(typeof record["key"] === "string" ? { key: record["key"] } : {}),
    ...(typeof record["title"] === "string" ? { title: record["title"] } : {}),
    ...(typeof record["body"] === "string" ? { body: record["body"] } : {}),
    ...(disclosure === null || typeof disclosure === "string" ? { disclosure } : {}),
  };
}

export interface TextCheckOptions {
  /** `publish.oss_scout_dir`. Empty means the checker is not configured. */
  directory: string;
  /** The synced item's disclosure, when the request does not name one. */
  disclosureOf?: (key: string) => string | null | Promise<string | null>;
  check?: typeof checkPublishText;
  trust?: (directory: string) => Promise<ScoutTrust>;
}

export type TextInspection =
  { ok: true; problems: [] } | { ok: false; problems: string[]; error?: string };

/** A directory stat the scout checkout must have: root's, a real folder, not writable by others. */
export function trustFromStat(info: {
  uid: number;
  mode: number;
  isDirectory: () => boolean;
  isSymbolicLink: () => boolean;
}): boolean {
  return (
    info.isDirectory() && !info.isSymbolicLink() && info.uid === 0 && (info.mode & 0o022) === 0
  );
}

async function classify(path: string): Promise<ScoutTrust> {
  try {
    const info = await lstat(path);
    return trustFromStat(info) ? "ok" : "refused";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "refused";
  }
}

async function classifyFile(path: string): Promise<ScoutTrust> {
  try {
    const info = await lstat(path);
    const trusted =
      info.isFile() && !info.isSymbolicLink() && info.uid === 0 && (info.mode & 0o022) === 0;
    return trusted ? "ok" : "refused";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "refused";
  }
}

/** Every directory from `directory`'s parent up to `/` is root's and not writable by others. */
async function ancestorsAreTrusted(directory: string): Promise<boolean> {
  let current = dirname(directory);
  while (current !== directory) {
    if ((await classify(current)) !== "ok") {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) {
      return true;
    }
    current = parent;
  }
  return true;
}

/**
 * `directory`, `directory/scout`, and `scout/__main__.py` must be root's, and so
 * must every ancestor up to `/`. None of them may be a symlink or writable by
 * the group or the world. A missing directory is not configured. A path that
 * is not already canonical is refused, so `..` cannot point the check elsewhere.
 */
export async function scoutDirectoryTrust(directory: string): Promise<ScoutTrust> {
  if (directory === "") {
    return "missing";
  }
  if (!isAbsolute(directory) || directory.includes("\0") || resolve(directory) !== directory) {
    return "refused";
  }
  const top = await classify(directory);
  if (top !== "ok") {
    return top;
  }
  const nested = await classify(join(directory, "scout"));
  if (nested !== "ok") {
    return nested === "missing" ? "refused" : nested;
  }
  if ((await classifyFile(join(directory, "scout", "__main__.py"))) !== "ok") {
    return "refused";
  }
  return (await ancestorsAreTrusted(directory)) ? "ok" : "refused";
}

async function disclosureOf(
  input: ActionTextInput,
  options: TextCheckOptions,
): Promise<string | null> {
  if (typeof input.disclosure === "string" && input.disclosure !== "") {
    return input.disclosure;
  }
  if (input.key === undefined || options.disclosureOf === undefined) {
    return null;
  }
  const found = await options.disclosureOf(input.key);
  return typeof found === "string" && found !== "" ? found : null;
}

/**
 * Title passed to `check-text`. `post` and `summary` never have one. An empty
 * title is omitted: `submit` then uses `pr.json`, and `followup` uses its
 * default commit message. `--title=` would reject both.
 */
function titleForChecker(action: string, title: string): string | null {
  if (action === "post" || action === "summary" || title === "") {
    return null;
  }
  return title;
}

/**
 * Contract limits, in the words `validateAction` and the Worker use, plus the
 * disclosure sentence and an empty body for the actions that send text.
 */
export function contractTextProblems(
  action: string,
  title: string,
  body: string,
  disclosure: string | null,
): string[] {
  const { limits } = ACT_CONTRACT;
  if (action === "summary") {
    const problems: string[] = [];
    if (body.length > limits.max_summary) {
      problems.push(`summary must be at most ${limits.max_summary} characters`);
    }
    if (LINE_BREAK.test(body)) {
      problems.push("summary must be a single line");
    }
    return problems;
  }
  if (!(TEXT_ACTIONS as readonly string[]).includes(action)) {
    return [];
  }
  const problems: string[] = [];
  if (title.length > limits.max_title) {
    problems.push(`title must be at most ${limits.max_title} characters`);
  }
  if (body.length > limits.max_body) {
    problems.push(`text must be at most ${limits.max_body} characters`);
  }
  if (Buffer.from(body, "utf8").toString("base64").length > limits.max_dispatch_body_b64) {
    problems.push(TEXT_TOO_LONG);
  }
  if (action !== "summary" && body.trim() === "") {
    problems.push(TEXT_LENGTH_PROBLEM);
  }
  if (action === "submit" && disclosure !== null && !body.includes(disclosure)) {
    problems.push(DISCLOSURE_PROBLEM);
  }
  return problems;
}

function refused(problems: string[], error?: string): TextInspection {
  return error === undefined ? { ok: false, problems } : { ok: false, problems, error };
}

/**
 * Local limits first, then the scout checker when the checkout can be trusted.
 * Never throws. `error` is set when the checker itself could not be used.
 */
export async function inspectActionText(
  options: TextCheckOptions,
  input: ActionTextInput,
): Promise<TextInspection> {
  const action = input.action;
  const title = input.title ?? "";
  const body = input.body ?? "";
  const disclosure = action === "submit" ? await disclosureOf(input, options) : null;
  const local = contractTextProblems(action, title, body, disclosure);
  if (local.length > 0) {
    return refused(local);
  }
  if (!(TEXT_ACTIONS as readonly string[]).includes(action)) {
    return { ok: true, problems: [] };
  }
  // An empty impact line removes it. The scout allows that, and there is nothing to scan.
  if (action === "summary" && body === "") {
    return { ok: true, problems: [] };
  }
  const trust = await (options.trust ?? scoutDirectoryTrust)(options.directory);
  if (trust === "missing") {
    return { ok: true, problems: [] };
  }
  if (trust !== "ok") {
    return refused([], CHECKER_ERROR);
  }
  try {
    const checked = await (options.check ?? checkPublishText)(
      options.directory,
      titleForChecker(action, title),
      body,
      action === "submit" ? disclosure : null,
    );
    return checked.ok ? { ok: true, problems: [] } : refused(checked.problems);
  } catch {
    return refused([], CHECKER_ERROR);
  }
}

/** The first problem, for `POST /api/actions`, which has one `error` string. */
export function inspectionError(result: TextInspection): string | undefined {
  if (result.ok) {
    return undefined;
  }
  return result.problems[0] ?? result.error ?? CHECKER_ERROR;
}

/** The JSON body of `POST /api/actions/check-text` when the checker answered. */
export function inspectionBody(result: TextInspection): PublishTextResponse {
  return { ok: result.ok, problems: result.problems };
}
