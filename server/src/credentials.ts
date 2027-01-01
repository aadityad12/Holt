import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { inspect } from "node:util";
import type { HoltConfig, ScoutSource } from "./config.js";
import { rememberSecret, redactText } from "./redact.js";
export { redact } from "./redact.js";

/**
 * What `String`, `JSON.stringify`, template literals and `util.inspect` show
 * instead of a credential. The log redactor uses "[redacted]" (see redact.ts);
 * this spelling is the one a Secret itself produces.
 */
export const SECRET_PLACEHOLDER = "[redacted]";

const values = new WeakMap<Secret, string>();

/**
 * A credential value that cannot leak through ordinary string conversion.
 * The raw characters are available only from `reveal`, and that is called
 * only while building an Authorization header.
 */
export class Secret {
  constructor(value: string) {
    if (value.length === 0) {
      throw new Error("a credential value is empty");
    }
    values.set(this, value);
    rememberSecret(value);
  }

  /** The raw credential. Call this only to put the value in an Authorization header. */
  reveal(): string {
    const value = values.get(this);
    if (value === undefined) {
      throw new Error("credential value is unavailable");
    }
    return value;
  }

  toString(): string {
    return SECRET_PLACEHOLDER;
  }

  toJSON(): string {
    return SECRET_PLACEHOLDER;
  }

  [Symbol.toPrimitive](): string {
    return SECRET_PLACEHOLDER;
  }

  [inspect.custom](): string {
    return SECRET_PLACEHOLDER;
  }
}

/** `Bearer <token>`. The only place a credential is turned back into text. */
export function bearerAuthorization(secret: Secret): string {
  return `Bearer ${secret.reveal()}`;
}

/** The credentials the service holds. None of them is a string. */
export interface Credentials {
  /** Undefined, like `githubDispatch`, when Scout is not connected: nothing else uses it. */
  githubRead: Secret | undefined;
  githubDispatch: Secret | undefined;
  ntfyToken: Secret;
}

export type CredentialFileName = "github-read" | "github-dispatch" | "ntfy-token";

/** A problem with the credential directory or one of its files. The message names no value. */
export class CredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialsError";
  }
}

function validDirectoryText(dir: string): boolean {
  if (!isAbsolute(dir) || dir.includes("\0")) {
    return false;
  }
  return !dir.split("/").includes("..");
}

function readCredentialFile(dir: string, name: CredentialFileName): string {
  const path = join(dir, name);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new CredentialsError(`credential file ${name} is missing`);
    if (code === "ELOOP") throw new CredentialsError(`credential file ${name} is a symlink`);
    throw new CredentialsError(`credential file ${name} cannot be read (${String(code)})`);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new CredentialsError(`credential file ${name} is not a regular file`);
    if (info.size > 4096) throw new CredentialsError(`credential file ${name} is too large`);
    const text = readFileSync(fd, "utf8");
    const value = text.trim();
    if (value.length === 0) throw new CredentialsError(`credential file ${name} is empty`);
    if (/[\0\r\n]/.test(value))
      throw new CredentialsError(`credential file ${name} is not a single line`);
    return value;
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads `ntfy-token` and, when Scout is connected, `github-read` and
 * `github-dispatch` from `$CREDENTIALS_DIRECTORY`. Refuses when the directory is
 * missing or unusable, or when one of those files is missing or empty. The error
 * names the file, never the value. Each value is trimmed and wrapped in a Secret.
 * Without Scout the GitHub files are not opened, whatever is in them.
 */
export function loadCredentials(env: NodeJS.ProcessEnv, scoutConnected: boolean): Credentials {
  const raw = env["CREDENTIALS_DIRECTORY"];
  if (raw === undefined || raw === "") {
    throw new CredentialsError("CREDENTIALS_DIRECTORY is not set");
  }
  let dir = raw;
  while (dir.length > 1 && dir.endsWith("/")) {
    dir = dir.slice(0, -1);
  }
  if (!validDirectoryText(dir)) {
    throw new CredentialsError("CREDENTIALS_DIRECTORY is not a valid directory");
  }
  let info;
  try {
    info = lstatSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new CredentialsError(`CREDENTIALS_DIRECTORY cannot be read (${String(code)})`);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new CredentialsError("CREDENTIALS_DIRECTORY is not a directory");
  }
  const read = (name: CredentialFileName): Secret => new Secret(readCredentialFile(dir, name));
  return {
    githubRead: scoutConnected ? read("github-read") : undefined,
    githubDispatch: scoutConnected ? read("github-dispatch") : undefined,
    ntfyToken: read("ntfy-token"),
  };
}

/** How many days of remaining life produce a warning. */
export const EXPIRY_WARN_DAYS = 14;

export interface Expiration {
  /** Whole days until the token expires, negative when it already has. Null when unknown. */
  days: number | null;
  /** A warning to show, or undefined when there is nothing to warn about. */
  warning: string | undefined;
}

const EXPIRATION_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?\s*(Z|UTC|[+-]\d{2}:?\d{2})$/i;

interface ParsedExpiration extends Expiration {
  msRemaining: number | null;
}

function parseExpiration(header: string | null, now: Date): ParsedExpiration {
  if (header === null || header.trim() === "")
    return { days: null, warning: undefined, msRemaining: null };
  const match = EXPIRATION_PATTERN.exec(header.trim());
  if (match === null)
    return {
      days: null,
      warning: "expiration header is not a recognizable date",
      msRemaining: null,
    };
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const fraction = match[7] ?? "";
  const zone = match[8]!.toUpperCase();
  let offsetMinutes = 0;
  if (zone !== "Z" && zone !== "UTC") {
    const digits = zone.replace(":", "");
    const hh = Number(digits.slice(1, 3));
    const mm = Number(digits.slice(3, 5));
    if (hh > 23 || mm > 59)
      return {
        days: null,
        warning: "expiration header is not a recognizable date",
        msRemaining: null,
      };
    offsetMinutes = (digits[0] === "+" ? 1 : -1) * (hh * 60 + mm);
  }
  const local = new Date(Date.UTC(year!, month! - 1, day!, hour!, minute!, second!));
  if (
    local.getUTCFullYear() !== year ||
    local.getUTCMonth() !== month! - 1 ||
    local.getUTCDate() !== day ||
    local.getUTCHours() !== hour ||
    local.getUTCMinutes() !== minute ||
    local.getUTCSeconds() !== second
  )
    return {
      days: null,
      warning: "expiration header is not a recognizable date",
      msRemaining: null,
    };
  const ms = local.getTime() - offsetMinutes * 60_000 + Number(`0${fraction}`) * 1000;
  const msRemaining = ms - now.getTime();
  const days = Math.floor(msRemaining / 86_400_000);
  if (msRemaining < 0) return { days, warning: "token is expired", msRemaining };
  if (msRemaining <= EXPIRY_WARN_DAYS * 86_400_000)
    return { days, warning: `expires in ${days} ${days === 1 ? "day" : "days"}`, msRemaining };
  return { days, warning: undefined, msRemaining };
}

export function expirationWarning(header: string | null, now: Date): Expiration {
  const { days, warning } = parseExpiration(header, now);
  return { days, warning };
}

export type ProbeState = "pass" | "fail" | "warn" | "skip";

export interface Probe {
  name: "github-read" | "github-dispatch" | "ntfy" | "ntfy-publish";
  state: ProbeState;
  detail: string;
}

export interface CredentialReport {
  probes: Probe[];
  /** False when any probe failed. A warning does not fail the report. */
  ok: boolean;
}

export interface CredentialSummary {
  state: "pass" | "fail" | "warn" | "unchecked";
  checked_at: string | null;
  detail: string;
  probes: Probe[];
}

/** Shown until a check has finished, and when this process loaded no credentials. */
export const UNCHECKED_CREDENTIALS: CredentialSummary = {
  state: "unchecked",
  checked_at: null,
  detail: "credentials were not loaded",
  probes: [],
};

export function summarizeReport(report: CredentialReport, checkedAt: string): CredentialSummary {
  const githubSkipped = report.probes.some(
    (probe) => probe.name === "github-read" && probe.state === "skip",
  );
  const state = report.probes.some((probe) => probe.state === "fail")
    ? "fail"
    : report.probes.some((probe) => probe.state === "warn")
      ? "warn"
      : githubSkipped
        ? "unchecked"
        : "pass";
  const detail = {
    fail: "a credential check failed",
    warn: "a token expires soon",
    unchecked: "Scout is not set up, so the GitHub tokens were not checked",
    pass: "all credential checks passed",
  }[state];
  return { state, checked_at: checkedAt, detail, probes: report.probes };
}

/** Repos the dispatch token must be able to list workflow runs for, and only that. */
export function dispatchTargets(scout: ScoutSource) {
  return [
    { repo: scout.data_repo, workflow: "act.yml" },
    { repo: scout.tool_repo, workflow: "nightly.yml" },
  ] as const;
}

const GITHUB_API = "https://api.github.com";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

interface HttpResult {
  status: number;
  expiration: string | null;
}

type CallResult = { ok: true; result: HttpResult } | { ok: false; message: string };

function failureText(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return "timed out";
  }
  const message = error instanceof Error ? error.message : String(error);
  return redactText(message);
}

/**
 * One HTTP call. The credential is sent only as an Authorization header, never
 * in the URL. The body is discarded unread: GitHub's error JSON is not useful
 * here and must not reach a log line.
 */
async function request(
  fetchImpl: FetchLike,
  url: string,
  secret: Secret | undefined,
  timeoutMs: number,
): Promise<CallResult> {
  const headers: Record<string, string> =
    secret === undefined
      ? { "User-Agent": "holt" }
      : {
          Accept: "application/vnd.github+json",
          "User-Agent": "holt",
          "X-GitHub-Api-Version": "2022-11-28",
        };
  if (secret !== undefined) {
    headers["Authorization"] = bearerAuthorization(secret);
  }
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: true,
      result: {
        status: response.status,
        expiration: response.headers.get("github-authentication-token-expiration"),
      },
    };
  } catch (error) {
    return { ok: false, message: failureText(error) };
  }
}

function repoPath(repo: string): string {
  const [owner, name] = repo.split("/") as [string, string];
  return `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function contentsUrl(repo: string, branch: string): string {
  return `${repoPath(repo)}/contents/state.json?ref=${encodeURIComponent(branch)}`;
}

function actionsUrl(repo: string, workflow: string): string {
  return `${repoPath(repo)}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=1`;
}

export function ntfyUrl(base: string, path: string): string {
  const url = new URL(base);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  url.pathname = path;
  return url.toString();
}

interface ExpiryNote {
  warning: string | undefined;
  days: number | null;
}

function combineExpiration(headers: (string | null)[], now: Date): ExpiryNote {
  let days: number | null = null;
  let earliestMs: number | null = null;
  let warning: string | undefined;
  let invalid = false;
  for (const header of headers) {
    const parsed = parseExpiration(header, now);
    if (parsed.warning === "expiration header is not a recognizable date") {
      invalid = true;
      continue;
    }
    if (parsed.msRemaining === null || parsed.days === null) {
      continue;
    }
    if (earliestMs === null || parsed.msRemaining < earliestMs) {
      earliestMs = parsed.msRemaining;
      days = parsed.days;
      warning = parsed.warning;
    }
  }
  if (warning === undefined && invalid) {
    warning = "expiration header is not a recognizable date";
  }
  return { warning, days };
}

function withExpiry(detail: string, note: ExpiryNote): string {
  if (note.warning !== undefined) {
    return `${detail}; ${note.warning}`;
  }
  if (note.days !== null) {
    return `${detail}, expires in ${note.days} ${note.days === 1 ? "day" : "days"}`;
  }
  return detail;
}

function probe(name: Probe["name"], state: ProbeState, detail: string): Probe {
  return { name, state, detail: redactText(detail) };
}

async function githubCalls(
  fetchImpl: FetchLike,
  secret: Secret,
  urls: readonly string[],
  timeoutMs: number,
): Promise<CallResult[]> {
  return Promise.all(urls.map((url) => request(fetchImpl, url, secret, timeoutMs)));
}

function failedCall(
  name: Probe["name"],
  calls: readonly CallResult[],
  labels: readonly string[],
): Probe | undefined {
  const problems: string[] = [];
  calls.forEach((call, index) => {
    if (!call.ok) problems.push(`${labels[index]}: request failed: ${call.message}`);
  });
  return problems.length === 0 ? undefined : probe(name, "fail", problems.join("; "));
}

function statusOf(call: CallResult | undefined): HttpResult {
  return (call as { ok: true; result: HttpResult }).result;
}

/**
 * What the read token showed. These are observations from GET requests: the
 * contents read answered 200 and the actions read answered 403. A GET cannot
 * prove the token cannot write; the operator confirms its permissions on GitHub.
 */
function checkGithubRead(repo: string, calls: readonly CallResult[], now: Date): Probe {
  const network = failedCall("github-read", calls, [`${repo} contents`, "actions"]);
  if (network !== undefined) return network;
  const contents = statusOf(calls[0]);
  const actions = statusOf(calls[1]);
  const parts = [
    contents.status === 200
      ? `${repo} contents GET returned 200`
      : `${repo} contents GET returned ${contents.status} (expected 200)`,
    actions.status === 403
      ? "actions GET returned 403"
      : `actions GET returned ${actions.status} (expected 403)`,
  ];
  const note = combineExpiration([contents.expiration, actions.expiration], now);
  const detail = withExpiry(parts.join(", "), note);
  if (contents.status !== 200 || actions.status !== 403)
    return probe("github-read", "fail", detail);
  return probe("github-read", note.warning === undefined ? "pass" : "warn", detail);
}

function checkGithubDispatch(
  scout: ScoutSource,
  actionCalls: readonly CallResult[],
  contents: CallResult,
  now: Date,
): Probe {
  const labels = [...dispatchTargets(scout).map(({ repo }) => `${repo} actions`), "contents"];
  const network = failedCall("github-dispatch", [...actionCalls, contents], labels);
  if (network !== undefined) return network;
  const parts: string[] = [];
  let mismatched = false;
  const headers: (string | null)[] = [];
  actionCalls.forEach((call, index) => {
    const result = statusOf(call);
    headers.push(result.expiration);
    if (result.status !== 200) {
      mismatched = true;
      parts.push(`${labels[index]} ${result.status} (expected 200)`);
    } else {
      parts.push(`${labels[index]} 200`);
    }
  });
  const result = statusOf(contents);
  headers.push(result.expiration);
  if (result.status !== 403) {
    mismatched = true;
    parts.push(`contents ${result.status} (expected 403)`);
  } else {
    parts.push("contents 403");
  }
  const note = combineExpiration(headers, now);
  const detail = withExpiry(parts.join(", "), note);
  if (mismatched) return probe("github-dispatch", "fail", detail);
  return probe("github-dispatch", note.warning === undefined ? "pass" : "warn", detail);
}

export interface CheckCredentialsOptions {
  credentials: Credentials;
  /** From `scoutSource`: what the sync and the dispatches use, or undefined without Scout. */
  scout: ScoutSource | undefined;
  ntfy: HoltConfig["ntfy"];
  /** Publish a message to the ntfy topic. The status page never does this. */
  sendTest?: boolean;
  fetch?: FetchLike;
  now?: () => Date;
  /** Per-request limit. Calls for one probe run together, so this is also the probe limit. */
  timeoutMs?: number;
}

const SCOUT_NOT_SET_UP = "not set up: the config does not say where Scout is";

/**
 * The scope probes of the two GitHub tokens. They ask about the repositories in
 * `scout`, which the sync and the dispatches use too, so a check cannot pass
 * for a repository Holt does not use. Without them nothing is asked, and the
 * answer is "not set up", never a pass.
 */
async function checkGithubTokens(
  fetchImpl: FetchLike,
  { credentials, scout }: Pick<CheckCredentialsOptions, "credentials" | "scout">,
  now: Date,
  timeoutMs: number,
): Promise<Probe[]> {
  if (scout === undefined) {
    return [
      probe("github-read", "skip", SCOUT_NOT_SET_UP),
      probe("github-dispatch", "skip", SCOUT_NOT_SET_UP),
    ];
  }
  const { githubRead, githubDispatch } = credentials;
  if (githubRead === undefined || githubDispatch === undefined) {
    return [
      probe("github-read", "fail", "the GitHub tokens were not loaded"),
      probe("github-dispatch", "fail", "the GitHub tokens were not loaded"),
    ];
  }
  const dataContents = contentsUrl(scout.data_repo, scout.data_branch);
  const dataActions = actionsUrl(scout.data_repo, "act.yml");
  const dispatchActions = dispatchTargets(scout).map((target) =>
    actionsUrl(target.repo, target.workflow),
  );
  const [readCalls, dispatchActionCalls, dispatchContents] = await Promise.all([
    githubCalls(fetchImpl, githubRead, [dataContents, dataActions], timeoutMs),
    githubCalls(fetchImpl, githubDispatch, dispatchActions, timeoutMs),
    request(fetchImpl, dataContents, githubDispatch, timeoutMs),
  ]);
  return [
    checkGithubRead(scout.data_repo, readCalls, now),
    checkGithubDispatch(scout, dispatchActionCalls, dispatchContents, now),
  ];
}

/**
 * Checks the two GitHub tokens against the scopes they are supposed to have,
 * and checks that ntfy answers. Nothing here is written to sqlite, the
 * environment, or a URL. `sendTest` is the only time the ntfy token is sent.
 */
export async function checkCredentials(
  options: CheckCredentialsOptions,
): Promise<CredentialReport> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now?.() ?? new Date();
  const timeoutMs = options.timeoutMs ?? 5_000;
  const { credentials, ntfy } = options;
  const [probes, health] = await Promise.all([
    checkGithubTokens(fetchImpl, options, now, timeoutMs),
    request(fetchImpl, ntfyUrl(ntfy.base_url, "/v1/health"), undefined, timeoutMs),
  ]);

  if (!health.ok) {
    probes.push(probe("ntfy", "fail", `health: request failed: ${health.message}`));
  } else if (health.result.status !== 200) {
    probes.push(probe("ntfy", "fail", `health ${health.result.status} (expected 200)`));
  } else {
    probes.push(probe("ntfy", "pass", "health 200"));
  }

  if (options.sendTest !== true) {
    probes.push(probe("ntfy-publish", "skip", "pass --send-test to publish a message"));
  } else if (ntfy.topic === "") {
    probes.push(probe("ntfy-publish", "fail", "ntfy.topic is empty"));
  } else {
    probes.push(await publishNtfy(fetchImpl, ntfy, credentials.ntfyToken, timeoutMs));
  }

  return { probes, ok: probes.every((item) => item.state !== "fail") };
}

async function publishNtfy(
  fetchImpl: FetchLike,
  ntfy: HoltConfig["ntfy"],
  token: Secret,
  timeoutMs: number,
): Promise<Probe> {
  const url = ntfyUrl(ntfy.base_url, `/${encodeURIComponent(ntfy.topic)}`);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: bearerAuthorization(token),
        "Content-Type": "text/plain",
        "User-Agent": "holt",
      },
      body: "Test alert from Holt. Alerts reach this phone.",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status !== 200) {
      return probe("ntfy-publish", "fail", `publish ${response.status} (expected 200)`);
    }
    return probe("ntfy-publish", "pass", "published");
  } catch (error) {
    return probe("ntfy-publish", "fail", `publish: request failed: ${failureText(error)}`);
  }
}

const STILL_RUNNING: CredentialSummary = {
  state: "unchecked",
  checked_at: null,
  detail: "credential check still running",
  probes: [],
};

export interface CredentialStatusOptions {
  credentials: Credentials | undefined;
  scout: ScoutSource | undefined;
  ntfy: HoltConfig["ntfy"];
  fetch?: FetchLike;
  now?: () => Date;
  /** How long a finished check may be reused so /api/status does not call GitHub every time. */
  cacheMs?: number;
  /** How long /api/status waits for a check before it answers with the previous one. */
  budgetMs?: number;
  log?: { info: (fields: object, message: string) => void };
}

/**
 * A status getter that reuses a recent check and never blocks the request
 * longer than `budgetMs`. The ntfy token is not used: status does not publish.
 */
export function createCredentialStatus(
  options: CredentialStatusOptions,
): () => Promise<CredentialSummary> {
  const cacheMs = options.cacheMs ?? 60_000;
  const budgetMs = options.budgetMs ?? 3_000;
  let cached: CredentialSummary | undefined;
  let cachedAt = 0;
  let inflight: Promise<void> | undefined;

  return async function credentialStatus(): Promise<CredentialSummary> {
    if (options.credentials === undefined) {
      return UNCHECKED_CREDENTIALS;
    }
    const clock = options.now ?? ((): Date => new Date());
    const nowMs = clock().getTime();
    if (cached !== undefined && nowMs - cachedAt < cacheMs) {
      return cached;
    }
    if (inflight === undefined) {
      const credentials = options.credentials;
      inflight = checkCredentials({
        credentials,
        scout: options.scout,
        ntfy: options.ntfy,
        sendTest: false,
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        now: clock,
        timeoutMs: budgetMs,
      })
        .then((report) => {
          cached = summarizeReport(report, clock().toISOString());
          cachedAt = clock().getTime();
          try {
            options.log?.info(
              {
                probes: report.probes.map((item) => ({ name: item.name, state: item.state })),
              },
              "credential check",
            );
          } catch {
            // A logging failure must not change the check the status page shows.
          }
        })
        .catch((error: unknown) => {
          cached = {
            state: "fail",
            checked_at: clock().toISOString(),
            detail: redactText(failureText(error)),
            probes: [],
          };
          cachedAt = clock().getTime();
        })
        .finally(() => {
          inflight = undefined;
        });
    }
    const pending = inflight;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, budgetMs);
      timer.unref();
      void pending.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    return cached ?? STILL_RUNNING;
  };
}
