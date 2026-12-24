/**
 * What Publish reads from the briefing Holt exported for a session: the scout's
 * `pr.json` (for a `draft`) and the facts and policy of `briefing.json`. The
 * folder is Holt's own copy, which `agent` can read and cannot write.
 */
import { join } from "node:path";
import { isSafeBranchName } from "../config.js";
import { readBoundedFile } from "../scout/dashboard-file.js";

const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_FACTS = 50;
const MAX_FACT_CHARS = 1000;
const MAX_NOTE_CHARS = 2000;
const MAX_TITLE_CHARS = 256;
const MAX_BODY_CHARS = 60_000;
const MAX_DISCLOSURE_CHARS = 4000;

export interface PublishBriefing {
  /** Prefilled text, from `pr.json`. Empty when there is none. */
  title: string;
  body: string;
  /** The `base` of `pr.json`, if it names one. */
  base: string | null;
  /** The sentence the text must keep: `pr.json`'s `disclosure`. */
  disclosure: string | null;
  /** `ai_disclosure`: what the policy asks for. It is not matched against the text. */
  disclosureNote: string | null;
  /** `pr_facts`, for a session of a project the owner writes the text for. */
  prFacts: string[];
}

async function readObject(dir: string, name: string): Promise<Record<string, unknown>> {
  const read = await readBoundedFile(join(dir, name), MAX_FILE_BYTES, name);
  if (read.state !== "ok") return {};
  try {
    const value: unknown = JSON.parse(read.text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max && !value.includes("\0") ? value : null;
}

export function safePublishBranch(value: string | null): string | null {
  return value !== null && BRANCH_PATTERN.test(value) && isSafeBranchName(value) ? value : null;
}

/** The comparison base a draft pick explicitly names, if any. */
export async function readPublishBase(briefingDir: string): Promise<string | null> {
  const pr = await readObject(briefingDir, "pr.json");
  return safePublishBranch(text(pr["base"], 200));
}

export async function readPublishBriefing(
  briefingDir: string,
  mode: "draft" | "pair" | "own",
): Promise<PublishBriefing> {
  const briefing = await readObject(briefingDir, "briefing.json");
  const pr = mode === "draft" ? await readObject(briefingDir, "pr.json") : {};
  const title = text(pr["title"], MAX_TITLE_CHARS);
  const facts = briefing["pr_facts"];
  return {
    title: title !== null && !/[\r\n]/.test(title) ? title : "",
    body: text(pr["body"], MAX_BODY_CHARS) ?? "",
    base: text(pr["base"], 200),
    disclosure: text(pr["disclosure"], MAX_DISCLOSURE_CHARS) || null,
    disclosureNote: text(briefing["ai_disclosure"], MAX_NOTE_CHARS) || null,
    prFacts:
      mode !== "draft" && Array.isArray(facts)
        ? facts
            .filter((fact): fact is string => typeof fact === "string")
            .map((fact) => fact.slice(0, MAX_FACT_CHARS))
            .slice(0, MAX_FACTS)
        : [],
  };
}
