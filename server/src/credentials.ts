import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { inspect } from "node:util";
import type { HoltConfig } from "./config.js";
import { rememberSecret, redactText } from "./redact.js";

/**
 * What `String`, `JSON.stringify`, template literals and `util.inspect` show
 * instead of a credential. The log redactor uses "[Redacted]" (see redact.ts);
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

/** The three credentials the service holds. None of them is a string. */
export interface Credentials {
  githubRead: Secret;
  githubDispatch: Secret;
  ntfyToken: Secret;
}

const CREDENTIAL_FILES = ["github-read", "github-dispatch", "ntfy-token"] as const;
export type CredentialFileName = (typeof CREDENTIAL_FILES)[number];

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
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new CredentialsError(`credential file ${name} is missing`);
    }
    throw new CredentialsError(
      `credential file ${name} cannot be read (${code ?? "unknown error"})`,
    );
  }
  if (info.isSymbolicLink()) {
    throw new CredentialsError(`credential file ${name} is a symlink`);
  }
  if (!info.isFile()) {
    throw new CredentialsError(`credential file ${name} is not a regular file`);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    throw new CredentialsError(`credential file ${name} cannot be read (${code})`);
  }
  const value = text.trim();
  if (value.length === 0) {
    throw new CredentialsError(`credential file ${name} is empty`);
  }
  if (/[\0\r\n]/.test(value)) {
    throw new CredentialsError(`credential file ${name} is not a single line`);
  }
  return value;
}

/**
 * Reads `github-read`, `github-dispatch` and `ntfy-token` from
 * `$CREDENTIALS_DIRECTORY`. Refuses when the directory is missing or unusable,
 * or when any file is missing or empty. The error names the file, never the
 * value. Each value is trimmed and wrapped in a Secret.
 */
export function loadCredentials(env: NodeJS.ProcessEnv = process.env): Credentials {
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
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    throw new CredentialsError(`CREDENTIALS_DIRECTORY cannot be read (${code})`);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new CredentialsError("CREDENTIALS_DIRECTORY is not a directory");
  }
  const [githubRead, githubDispatch, ntfyToken] = CREDENTIAL_FILES.map((name) =>
    readCredentialFile(dir, name),
  );
  if (githubRead === undefined || githubDispatch === undefined || ntfyToken === undefined) {
    throw new CredentialsError("credential file github-read is missing");
  }
  return {
    githubRead: new Secret(githubRead),
    githubDispatch: new Secret(githubDispatch),
    ntfyToken: new Secret(ntfyToken),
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
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z| UTC| \+0000| \+00:00)$/;

/**
 * Reads GitHub's `github-authentication-token-expiration` header.
 * Warns at 14 days or fewer, and when the header is present but not a date.
 * A missing header is not a warning: the scope checks still stand on their own.
 */
export function expirationWarning(header: string | null, now: Date): Expiration {
  if (header === null || header.trim() === "") {
    return { days: null, warning: undefined };
  }
  const match = EXPIRATION_PATTERN.exec(header.trim());
  if (match === null) {
    return { days: null, warning: "expiration header is not a recognizable date" };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return { days: null, warning: "expiration header is not a recognizable date" };
  }
  const days = Math.floor((date.getTime() - now.getTime()) / 86_400_000);
  if (days < 0) {
    return { days, warning: "token is expired" };
  }
  if (days <= EXPIRY_WARN_DAYS) {
    return { days, warning: `expires in ${days} ${days === 1 ? "day" : "days"}` };
  }
  return { days, warning: undefined };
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
  const state = report.probes.some((probe) => probe.state === "fail")
    ? "fail"
    : report.probes.some((probe) => probe.state === "warn")
      ? "warn"
      : "pass";
  const detail =
    state === "fail"
      ? "a credential check failed"
      : state === "warn"
        ? "a token expires soon"
        : "all credential checks passed";
  return { state, checked_at: checkedAt, detail, probes: report.probes };
}

/** Repos the dispatch token must be able to list workflow runs for, and only that. */
export const DISPATCH_REPOS = [
  { repo: "aadityad12/oss-scout-data", workflow: "act.yml" },
  { repo: "aadityad12/oss-scout", workflow: "nightly.yml" },
] as const;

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
  const headers: Record<string, string> = {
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

function repoParts(repo: string): { owner: string; name: string } {
  const [owner, name] = repo.split("/");
  if (owner === undefined || name === undefined) {
    throw new CredentialsError("github.data_repo is not owner/repo");
  }
  return { owner, name };
}

function contentsUrl(repo: string, branch: string): string {
  const { owner, name } = repoParts(repo);
  return (
    `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}` +
    `/contents/state.json?ref=${encodeURIComponent(branch)}`
  );
}

function actionsUrl(repo: string, workflow: string): string {
  const { owner, name } = repoParts(repo);
  return (
    `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}` +
    `/actions/workflows/${encodeURIComponent(workflow)}/runs`
  );
}

function ntfyUrl(base: string, path: string): string {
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
  let warning: string | undefined;
  let invalid = false;
  for (const header of headers) {
    const parsed = expirationWarning(header, now);
    if (parsed.warning === "expiration header is not a recognizable date") {
      invalid = true;
      continue;
    }
    if (parsed.days === null) {
      continue;
    }
    if (days === null || parsed.days < days) {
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
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index];
    const label = labels[index] ?? "request";
    if (call !== undefined && !call.ok) {
      problems.push(`${label}: request failed: ${call.message}`);
    }
  }
  if (problems.length === 0) {
    return undefined;
  }
  return probe(name, "fail", problems.join("; "));
}

function checkGithubRead(calls: readonly CallResult[], now: Date): Probe {
  const network = failedCall("github-read", calls, ["contents", "actions"]);
  if (network !== undefined) {
    return network;
  }
  const contents = calls[0];
  const actions = calls[1];
  if (contents === undefined || actions === undefined || !contents.ok || !actions.ok) {
    return probe("github-read", "fail", "request failed: no response");
  }
  const problems: string[] = [];
  if (contents.result.status !== 200) {
    problems.push(`contents ${contents.result.status} (expected 200)`);
  } else {
    problems.push("contents 200");
  }
  if (actions.result.status !== 403) {
    problems.push(`actions ${actions.result.status} (expected 403)`);
  } else {
    problems.push("actions 403");
  }
  const mismatched = contents.result.status !== 200 || actions.result.status !== 403;
  const detail = withExpiry(
    problems.join(", "),
    combineExpiration([contents.result.expiration, actions.result.expiration], now),
  );
  if (mismatched) {
    return probe("github-read", "fail", detail);
  }
  const note = combineExpiration([contents.result.expiration, actions.result.expiration], now);
  if (note.warning !== undefined) {
    return probe("github-read", "warn", withExpiry("contents 200, actions 403", note));
  }
  return probe("github-read", "pass", withExpiry("contents 200, actions 403", note));
}

function checkGithubDispatch(
  actionCalls: readonly CallResult[],
  contents: CallResult | undefined,
  now: Date,
): Probe {
  const labels = [
    `${DISPATCH_REPOS[0].repo} actions`,
    `${DISPATCH_REPOS[1].repo} actions`,
    "contents",
  ];
  const calls = [...actionCalls, ...(contents === undefined ? [] : [contents])];
  const network = failedCall("github-dispatch", calls, labels);
  if (network !== undefined) {
    return network;
  }
  const parts: string[] = [];
  let mismatched = false;
  const headers: (string | null)[] = [];
  for (let index = 0; index < DISPATCH_REPOS.length; index += 1) {
    const call = actionCalls[index];
    const target = DISPATCH_REPOS[index];
    if (call === undefined || !call.ok || target === undefined) {
      return probe("github-dispatch", "fail", "request failed: no response");
    }
    headers.push(call.result.expiration);
    const label = `${target.repo} actions`;
    if (call.result.status !== 200) {
      mismatched = true;
      parts.push(`${label} ${call.result.status} (expected 200)`);
    } else {
      parts.push(`${label} 200`);
    }
  }
  if (contents === undefined || !contents.ok) {
    return probe("github-dispatch", "fail", "request failed: no response");
  }
  headers.push(contents.result.expiration);
  if (contents.result.status !== 403) {
    mismatched = true;
    parts.push(`contents ${contents.result.status} (expected 403)`);
  } else {
    parts.push("contents 403");
  }
  const note = combineExpiration(headers, now);
  const detail = withExpiry(parts.join(", "), note);
  if (mismatched) {
    return probe("github-dispatch", "fail", detail);
  }
  if (note.warning !== undefined) {
    return probe("github-dispatch", "warn", detail);
  }
  return probe("github-dispatch", "pass", detail);
}

export interface CheckCredentialsOptions {
  credentials: Credentials;
  github: HoltConfig["github"];
  ntfy: HoltConfig["ntfy"];
  /** Publish a message to the ntfy topic. The status page never does this. */
  sendTest?: boolean;
  fetch?: FetchLike;
  now?: () => Date;
  /** Per-request limit. Calls for one probe run together, so this is also the probe limit. */
  timeoutMs?: number;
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
  const { credentials, github, ntfy } = options;
  const dataContents = contentsUrl(github.data_repo, github.data_branch);
  const dataActions = actionsUrl(github.data_repo, "act.yml");
  const dispatchActions = DISPATCH_REPOS.map((target) => actionsUrl(target.repo, target.workflow));

  const [readCalls, dispatchActionCalls, dispatchContents, health] = await Promise.all([
    githubCalls(fetchImpl, credentials.githubRead, [dataContents, dataActions], timeoutMs),
    githubCalls(fetchImpl, credentials.githubDispatch, dispatchActions, timeoutMs),
    request(fetchImpl, dataContents, credentials.githubDispatch, timeoutMs),
    request(fetchImpl, ntfyUrl(ntfy.base_url, "/v1/health"), undefined, timeoutMs),
  ]);

  const probes: Probe[] = [
    checkGithubRead(readCalls, now),
    checkGithubDispatch(dispatchActionCalls, dispatchContents, now),
  ];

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
    const publish = await publishNtfy(fetchImpl, ntfy, credentials.ntfyToken, timeoutMs);
    probes.push(publish);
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
      body: "holt credentials check",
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
  github: HoltConfig["github"];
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
        github: options.github,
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
    const outcome = await new Promise<"done" | "timeout">((resolve) => {
      const timer = setTimeout(() => {
        resolve("timeout");
      }, budgetMs);
      timer.unref?.();
      pending.then(
        () => {
          clearTimeout(timer);
          resolve("done");
        },
        () => {
          clearTimeout(timer);
          resolve("done");
        },
      );
    });
    if (outcome === "done" && cached !== undefined) {
      return cached;
    }
    return cached ?? STILL_RUNNING;
  };
}
