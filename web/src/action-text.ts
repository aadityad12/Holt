/**
 * The same limits `POST /api/actions` enforces, checked in the browser before a
 * tap is sent. The base64 sentence is the Worker's, word for word.
 */
export const TEXT_TOO_LONG = "text is too long to send; shorten it";
export const DISCLOSURE_BLOCK = "The description must keep the highlighted disclosure sentence.";
export const EMPTY_TEXT = "The text can't be empty.";
export const SUMMARY_MAX = 200;
export const TITLE_MAX = 256;
export const BODY_MAX = 60_000;
export const BODY_B64_MAX = 60_000;

const LINE_BREAK = /[\r\n\u2028\u2029]/;

export function utf8Base64Length(text: string): number {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).length;
}

/** Problems the page can see without asking the scout. The first one is shown. */
export function localActionProblems(
  action: string,
  title: string,
  body: string,
  disclosure: string | null,
): string[] {
  if (action === "summary") {
    const problems: string[] = [];
    if (body.length > SUMMARY_MAX) {
      problems.push(`summary must be at most ${SUMMARY_MAX} characters`);
    }
    if (LINE_BREAK.test(body)) {
      problems.push("summary must be a single line");
    }
    return problems;
  }
  if (action !== "submit" && action !== "post" && action !== "followup") {
    return [];
  }
  const problems: string[] = [];
  if (title.length > TITLE_MAX) {
    problems.push(`title must be at most ${TITLE_MAX} characters`);
  }
  if (body.length > BODY_MAX) {
    problems.push(`text must be at most ${BODY_MAX} characters`);
  }
  if (utf8Base64Length(body) > BODY_B64_MAX) {
    problems.push(TEXT_TOO_LONG);
  }
  if (body.trim() === "") {
    problems.push(EMPTY_TEXT);
  }
  if (
    action === "submit" &&
    disclosure !== null &&
    disclosure !== "" &&
    !body.includes(disclosure)
  ) {
    problems.push(DISCLOSURE_BLOCK);
  }
  return problems;
}

function utcDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/**
 * Past the refresh-by date, or after two failed refreshes, the scout turns the
 * item into a laptop briefing. The refresh-by day itself is still fine.
 */
export function refreshNeedsLaptop(
  item: { refresh_attempts?: unknown; failure?: unknown },
  now: Date = new Date(),
): boolean {
  const attempts = item.refresh_attempts;
  if (typeof attempts === "number" && attempts >= 2) {
    return true;
  }
  const failure = item.failure;
  if (typeof failure !== "object" || failure === null) {
    return false;
  }
  const refreshBy = (failure as { refresh_by?: unknown }).refresh_by;
  if (typeof refreshBy !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(refreshBy)) {
    return false;
  }
  const due = Date.parse(`${refreshBy}T00:00:00Z`);
  return Number.isFinite(due) && utcDay(now) > due;
}
