/**
 * Reads a job posting from its link: Greenhouse, Lever and Ashby through the public job API of
 * the board, any other company's page by loading it. Everything that comes back is untrusted
 * and becomes plain text. What cannot be read is no error: the owner pastes the text instead.
 */
import { APPLIER_CELL_CHARS, APPLIER_DOCUMENT_BYTES, type ApplierLinkProblem } from "@holt/shared";
import { fragmentText, readHtml, tidy } from "./html.js";

/** Loads one public page (server/src/public-fetch.ts). Rejects with a `reason`. */
export type ReadPage = (
  url: string,
  options: { maxBytes: number; signal?: AbortSignal },
) => Promise<{ url: string; type: string; text: string }>;

export interface LinkedPosting {
  company: string;
  role: string;
  location: string;
  posting: string;
}
export type PostingResult =
  | ({ ok: true; from: "greenhouse" | "lever" | "ashby" | "page" } & LinkedPosting)
  | { ok: false; problem: ApplierLinkProblem };

const PAGE_BYTES = 3 * 1024 * 1024;
/** Ashby answers with every job of a company at once. */
const BOARD_BYTES = 16 * 1024 * 1024;
/** A page with fewer characters than this is a sign-in, an error or an empty shell. */
const MIN_POSTING = 200;
const MIN_PAGE = 500;

/** Sites that show postings to people who are signed in. Holt has no login there and asks nothing. */
const SIGN_IN_SITES = /(?:^|\.)(?:linkedin\.com|joinhandshake\.com|lnkd\.in)$/;

class Unreadable extends Error {}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const line = (value: unknown, max: number): string =>
  typeof value === "string" ? tidy(value).replace(/\s+/g, " ").slice(0, max).trim() : "";
const html = (value: unknown): string => (typeof value === "string" ? fragmentText(value) : "");
const plain = (value: unknown): string => (typeof value === "string" ? tidy(value) : "");
/** A board's short name for a company, such as "glass-orchard", as a name to start from. */
const slugName = (slug: string): string => {
  const words = line(slug.replace(/[-_]+/g, " "), 160);
  return words.charAt(0).toUpperCase() + words.slice(1);
};

function posting(
  company: unknown,
  role: unknown,
  location: unknown,
  parts: readonly string[],
): LinkedPosting {
  const names = {
    company: line(company, 160),
    role: line(role, 160),
    location: line(location, APPLIER_CELL_CHARS),
  };
  const body = parts.filter((part) => part !== "").join("\n\n");
  if (body.length < MIN_POSTING) throw new Unreadable();
  const about = [names.company, names.location].filter(Boolean).join(" · ");
  const head = [names.role, about].filter(Boolean).join("\n");
  return { ...names, posting: head === "" ? body : `${head}\n\n${body}` };
}

const ID = "([A-Za-z0-9-]{1,64})";
const BOARD = "([A-Za-z0-9%._-]{1,120})";

interface Board {
  from: "greenhouse" | "lever" | "ashby";
  api: string;
  read: (answer: unknown) => LinkedPosting;
}

/** The job API that has this posting, when the link is to a board Holt knows. */
export function boardOf(url: URL): Board | undefined {
  const { hostname, pathname, searchParams } = url;
  if (/^(?:job-)?boards(?:\.eu)?\.greenhouse\.io$/.test(hostname)) {
    const [, slug, id] =
      new RegExp(`^/${BOARD}/jobs/(\\d{1,20})/?$`).exec(pathname) ??
      // The form a company puts on its own page.
      new RegExp(`^${BOARD} (\\d{1,20})$`).exec(
        pathname.startsWith("/embed/job_app")
          ? `${searchParams.get("for") ?? ""} ${searchParams.get("token") ?? ""}`
          : "",
      ) ??
      [];
    if (slug === undefined || id === undefined) return undefined;
    return {
      from: "greenhouse",
      api: `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${id}`,
      read: (answer) => {
        const job = fields(answer);
        return posting(
          line(job["company_name"], 160) || slugName(slug),
          job["title"],
          fields(job["location"])["name"],
          [html(job["content"])],
        );
      },
    };
  }
  const lever = /^jobs\.(eu\.)?lever\.co$/.exec(hostname);
  if (lever !== null) {
    const [, slug, id] = new RegExp(`^/${BOARD}/${ID}(?:/apply)?/?$`).exec(pathname) ?? [];
    if (slug === undefined || id === undefined) return undefined;
    return {
      from: "lever",
      api: `https://api.${lever[1] ?? ""}lever.co/v0/postings/${slug}/${id}`,
      read: (answer) => {
        const job = fields(answer);
        return posting(slugName(slug), job["text"], fields(job["categories"])["location"], [
          plain(job["descriptionPlain"]),
          ...list(job["lists"]).map((entry) => {
            const { text, content } = fields(entry);
            return [plain(text), html(content)].filter(Boolean).join("\n");
          }),
          plain(job["additionalPlain"]),
        ]);
      },
    };
  }
  if (hostname === "jobs.ashbyhq.com") {
    const [, slug, id] = new RegExp(`^/${BOARD}/${ID}(?:/application)?/?$`).exec(pathname) ?? [];
    if (slug === undefined || id === undefined) return undefined;
    return {
      from: "ashby",
      api: `https://api.ashbyhq.com/posting-api/job-board/${slug}`,
      read: (answer) => {
        const job = list(fields(answer)["jobs"])
          .map(fields)
          .find((entry) => entry["id"] === id);
        if (job === undefined) throw new Unreadable();
        return posting(slugName(decodeSlug(slug)), job["title"], job["location"], [
          plain(job["descriptionPlain"]) || html(job["descriptionHtml"]),
        ]);
      },
    };
  }
  return undefined;
}

function decodeSlug(slug: string): string {
  try {
    return decodeURIComponent(slug);
  } catch {
    return slug;
  }
}

/** What a page says about its job for search engines (schema.org, `JobPosting`). */
function describedJob(blocks: readonly string[]): Fields | undefined {
  for (const block of blocks) {
    let value: unknown;
    try {
      value = JSON.parse(block);
    } catch {
      continue;
    }
    const entries = Array.isArray(value) ? value : [value, ...list(fields(value)["@graph"])];
    const job = entries.map(fields).find((entry) => [entry["@type"]].flat().includes("JobPosting"));
    if (job !== undefined) return job;
  }
  return undefined;
}

function placeOf(job: Fields): string {
  const [first] = [job["jobLocation"]].flat();
  const rawAddress = fields(first)["address"];
  if (typeof rawAddress === "string") return line(rawAddress, 100);
  const address = fields(rawAddress);
  const country = address["addressCountry"];
  const countryName =
    typeof country === "string" ? line(country, 100) : line(fields(country)["name"], 100);
  return [line(address["addressLocality"], 100), line(address["addressRegion"], 100), countryName]
    .filter(Boolean)
    .join(", ");
}

/** Words a posting has and a sign-in, a cookie notice or a list of jobs mostly does not. */
const POSTING_WORDS = [
  /\bresponsibilit|\bwhat you(?:'|’)?ll do\b|\byou will\b/i,
  /\bqualification|\brequirement|\bwhat we(?:'|’)?re looking for\b|\bskills\b/i,
  /\bexperience\b|\bdegree\b/i,
  /\bappl(?:y|icants?|ication)\b/i,
];

export function pagePosting(page: { type: string; text: string }): LinkedPosting {
  if (page.type === "application/json") throw new Unreadable();
  const { title, text, data } =
    page.type === "text/plain"
      ? { title: "", text: tidy(page.text), data: [] }
      : readHtml(page.text);
  const job = describedJob(data);
  if (job !== undefined) {
    const description = html(job["description"]);
    if (description.length >= MIN_POSTING) {
      const company = fields(job["hiringOrganization"])["name"] ?? job["hiringOrganization"];
      return posting(company, job["title"], placeOf(job), [description]);
    }
  }
  const words = POSTING_WORDS.filter((word) => word.test(text)).length;
  if (text.length < MIN_PAGE || words < 3) throw new Unreadable();
  // A page's title mixes the role with other names, so it stays part of the text.
  return posting("", "", "", [text.startsWith(title) ? text : `${title}\n\n${text}`]);
}

const PROBLEMS: Readonly<Record<string, ApplierLinkProblem>> = {
  refused: "refused",
  too_large: "too_large",
};

export async function readPosting(
  link: string,
  readPage: ReadPage,
  signal: AbortSignal,
): Promise<PostingResult> {
  const url = new URL(link);
  if (SIGN_IN_SITES.test(url.hostname)) return { ok: false, problem: "sign_in" };
  // An old link to a site that has moved to https: only ever asked for over https.
  if (url.protocol === "http:") url.protocol = "https:";
  const board = boardOf(url);
  if (board !== undefined) {
    try {
      const { text } = await readPage(board.api, { maxBytes: BOARD_BYTES, signal });
      return fitting(board.from, board.read(JSON.parse(text)));
    } catch {
      // The board's own page may still have it.
      if (signal.aborted) return { ok: false, problem: "unreachable" };
    }
  }
  try {
    const page = await readPage(url.href, { maxBytes: PAGE_BYTES, signal });
    if (SIGN_IN_SITES.test(new URL(page.url).hostname)) return { ok: false, problem: "sign_in" };
    return fitting("page", pagePosting(page));
  } catch (error) {
    if (error instanceof Unreadable) return { ok: false, problem: "no_text" };
    const reason = (error as { reason?: unknown } | null)?.reason;
    return { ok: false, problem: PROBLEMS[String(reason)] ?? "unreachable" };
  }
}

/** A posting is kept whole or not at all. */
function fitting(from: Extract<PostingResult, { ok: true }>["from"], found: LinkedPosting) {
  return found.posting.length > APPLIER_DOCUMENT_BYTES
    ? ({ ok: false, problem: "too_large" } as const)
    : ({ ok: true, from, ...found } as const);
}
