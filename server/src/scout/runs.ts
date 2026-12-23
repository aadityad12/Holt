import type { RunsResponse, WorkflowName, WorkflowRun } from "@holt/shared";
import { z } from "zod";
import type { ScoutSource } from "../config.js";
import { bearerAuthorization, type FetchLike, type Secret } from "../credentials.js";
import { redactText } from "../redact.js";
import { scheduleTimer, type Schedule } from "./schedule.js";

export const ACTIVE_POLL_MS = 15_000;
export const IDLE_POLL_MS = 60_000;
export const RUNS_TIMEOUT_MS = 15_000;
/** The most decoded bytes read from one answer. Ten runs are far smaller. */
export const MAX_RUNS_RESPONSE_BYTES = 2 * 1024 * 1024;

const TOO_LARGE_ERROR = "GitHub response exceeded size limit";
const UNEXPECTED_BODY_ERROR = "GitHub answered with an unexpected body";

/** A run in one of these states is not finished, so polling is faster. */
export const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);

const RUNS_PER_WORKFLOW = 10;
const MAX_ERROR_CHARS = 300;
const MAX_DETAIL_CACHE_ENTRIES = 50;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;

export const NO_CREDENTIAL_ERROR = "github-dispatch credential is not configured";

const upstreamSchema = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number().int().positive(),
      status: z.string().nullable(),
      conclusion: z.string().nullable(),
      // Clients link to it, so nothing but a GitHub page may pass.
      html_url: z.string().startsWith("https://github.com/"),
      created_at: z.string(),
      updated_at: z.string().nullable().optional(),
      display_title: z.string(),
      event: z.string(),
      run_attempt: z.number().int().positive().default(1),
    }),
  ),
});

/** The `nightly.yml` step that starts the Claude routine. */
const ROUTINE_STEP = "Start the Claude routine";

const jobsResponseSchema = z.object({
  jobs: z.array(
    z.object({
      id: z.number().int().positive(),
      name: z.string(),
      conclusion: z.string().nullable(),
      steps: z
        .array(
          z.object({
            name: z.string(),
            conclusion: z.string().nullable(),
            completed_at: z.string().nullable().optional(),
          }),
        )
        .optional(),
    }),
  ),
});

const annotationsResponseSchema = z.array(
  z.object({
    title: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
  }),
);

/** A listed run with the attempt number, which clients are not given. */
type PolledRun = WorkflowRun & { run_attempt: number };

/** What the jobs of one attempt of a run say. Null: confirmed not started; undefined: unknown. */
interface RunDetail {
  readonly refusal: string | null;
  readonly routineStartedAt: string | null | undefined;
}

interface WorkflowState {
  readonly name: WorkflowName;
  readonly path: string;
  runs: PolledRun[];
  etag: string | undefined;
  error: string | undefined;
}

export interface RunsPollerOptions {
  /** From `scoutSource`. Undefined: nothing is polled, and there are no runs. */
  config: Pick<ScoutSource, "data_repo" | "tool_repo"> | undefined;
  /** The `github-dispatch` credential, the only one this poller is given. */
  credential: Secret | undefined;
  githubApiBase?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  /** Defaults to MAX_RUNS_RESPONSE_BYTES. */
  maxResponseBytes?: number;
  now?: () => number;
  schedule?: Schedule;
  logger?: { warn: (fields: object, message: string) => void };
}

/**
 * `stale` names the workflows whose runs this poll could not confirm.
 * `attempts` maps each nightly run ID to its GitHub `run_attempt`.
 */
export type RunsListener = (
  snapshot: RunsResponse,
  stale?: ReadonlySet<WorkflowName>,
  attempts?: ReadonlyMap<number, number>,
) => void;

function workflowPath(repo: string, file: string): string {
  const repoPath = repo.split("/").map(encodeURIComponent).join("/");
  return `/repos/${repoPath}/actions/workflows/${file}/runs?per_page=${RUNS_PER_WORKFLOW}`;
}

function newestFirst(left: WorkflowRun, right: WorkflowRun): number {
  if (left.created_at !== right.created_at) {
    return left.created_at < right.created_at ? 1 : -1;
  }
  return right.id - left.id;
}

/**
 * The body as text, or undefined when it is larger than `maxBytes`. At most one
 * chunk past the limit is held, and the rest of the stream is cancelled. An
 * abort or a timeout while reading rejects.
 */
async function readBounded(response: Response, maxBytes: number): Promise<string | undefined> {
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return new TextDecoder().decode(Buffer.concat(chunks));
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
}

/** A finished run that did not succeed may or may not have started the routine. */
function needsDetail(run: WorkflowRun): boolean {
  return run.status === "completed" && run.conclusion !== "success";
}

function detailKey(run: PolledRun): string {
  return `${run.id}:${run.run_attempt}`;
}

function publicRun(run: PolledRun): WorkflowRun {
  const copy: WorkflowRun & { run_attempt?: number } = { ...run };
  delete copy.run_attempt;
  return copy;
}

/**
 * When the routine step succeeded: an ISO timestamp, `undefined` if the step
 * succeeded without a valid end time (unknown), or `null` if it did not succeed.
 */
function routineStartOf(
  jobs: z.infer<typeof jobsResponseSchema>["jobs"],
): string | null | undefined {
  const step = jobs
    .flatMap((job) => job.steps ?? [])
    .find((entry) => entry.name === ROUTINE_STEP && entry.conclusion === "success");
  if (step === undefined) {
    return null;
  }
  const completedAt = step.completed_at ?? "";
  return Number.isNaN(Date.parse(completedAt)) ? undefined : completedAt;
}

function githubHeaders(credential: Secret): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: bearerAuthorization(credential),
    "User-Agent": "holt",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

/** The parsed JSON, or undefined when the text is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Watches the scout's workflow runs through the GitHub Actions API, with
 * conditional requests so an unchanged answer costs no rate limit. The data
 * branch changes only when a run finishes, so live status comes from here.
 */
export class RunsPoller {
  private readonly workflows: readonly WorkflowState[];
  private readonly listeners = new Set<RunsListener>();
  private readonly abort = new AbortController();
  private polledAt: string | null = null;
  private inflight: Promise<RunsResponse> | undefined;
  private periodic = false;
  private cancelTimer: (() => void) | undefined;
  private readonly expecting: (() => boolean)[] = [];
  /** What the jobs of finished nightly runs said, by run id and attempt. */
  private readonly details = new Map<string, RunDetail>();

  constructor(private readonly options: RunsPollerOptions) {
    const state = (name: WorkflowName, repo: string): WorkflowState => ({
      name,
      path: workflowPath(repo, `${name}.yml`),
      runs: [],
      etag: undefined,
      error: undefined,
    });
    this.workflows =
      options.config === undefined
        ? []
        : [
            state("act", options.config.data_repo),
            state("nightly", options.config.tool_repo),
            state("track", options.config.data_repo),
          ];
  }

  /** Polls now and then repeatedly until `stop()`. Does nothing without Scout or a credential. */
  start(): void {
    const { config, credential } = this.options;
    if (
      this.periodic ||
      this.abort.signal.aborted ||
      config === undefined ||
      credential === undefined
    ) {
      return;
    }
    this.periodic = true;
    void this.pollNow();
  }

  async stop(): Promise<void> {
    this.periodic = false;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.abort.abort();
    await this.inflight;
  }

  /** Called with the snapshot after every poll. Returns a function that unsubscribes. */
  onUpdate(listener: RunsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * While any `expecting` returns true, polls at the active rate even though no
   * listed run is active yet: a run just dispatched takes a moment to appear.
   */
  expectRuns(expecting: () => boolean): void {
    this.expecting.push(expecting);
  }

  /** Polls, or joins the poll already running. Never rejects. */
  pollNow(): Promise<RunsResponse> {
    if (this.inflight !== undefined) {
      return this.inflight;
    }
    const { config, credential } = this.options;
    if (config === undefined || credential === undefined || this.abort.signal.aborted) {
      return Promise.resolve(this.getSnapshot());
    }
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.inflight = this.pollAll(credential).finally(() => {
      this.inflight = undefined;
      if (this.periodic) {
        this.cancelTimer = this.schedule(() => {
          void this.pollNow();
        }, this.intervalMs());
      }
    });
    return this.inflight;
  }

  getSnapshot(): RunsResponse {
    const [act = [], nightly = [], track = []] = this.workflows.map((workflow) =>
      workflow.runs.map(publicRun),
    );
    const errors = this.workflows.flatMap((workflow) =>
      workflow.error === undefined ? [] : [`${workflow.name}: ${workflow.error}`],
    );
    return {
      workflows: { act, nightly, track },
      runs: [...act, ...nightly, ...track].sort(newestFirst),
      polled_at: this.polledAt,
      poll_interval_seconds: this.intervalMs() / 1000,
      last_error:
        this.options.config !== undefined && this.options.credential === undefined
          ? NO_CREDENTIAL_ERROR
          : errors.length === 0
            ? null
            : errors.join("; "),
    };
  }

  private schedule(callback: () => void, delayMs: number): () => void {
    return (this.options.schedule ?? scheduleTimer)(callback, delayMs);
  }

  private intervalMs(): number {
    const active =
      this.expecting.some((check) => check()) ||
      this.workflows.some((workflow) =>
        workflow.runs.some((run) => ACTIVE_STATUSES.has(run.status ?? "")),
      );
    return active ? ACTIVE_POLL_MS : IDLE_POLL_MS;
  }

  private async pollAll(credential: Secret): Promise<RunsResponse> {
    await Promise.all(this.workflows.map((workflow) => this.poll(workflow, credential)));
    if (this.abort.signal.aborted) {
      return this.getSnapshot();
    }
    this.polledAt = new Date((this.options.now ?? Date.now)()).toISOString();
    const snapshot = this.getSnapshot();
    const stale = new Set(
      this.workflows.flatMap((workflow) => (workflow.error === undefined ? [] : [workflow.name])),
    );
    const nightly = this.workflows.find((workflow) => workflow.name === "nightly");
    const attempts = new Map(nightly?.runs.map((run) => [run.id, run.run_attempt]) ?? []);
    for (const listener of this.listeners) {
      try {
        listener(snapshot, stale, attempts);
      } catch (error) {
        this.options.logger?.warn({ err: error }, "a runs listener failed");
      }
    }
    return snapshot;
  }

  private requestSignal(): AbortSignal {
    return AbortSignal.any([
      this.abort.signal,
      AbortSignal.timeout(this.options.timeoutMs ?? RUNS_TIMEOUT_MS),
    ]);
  }

  /** One conditional request. On any failure the cached runs are kept. */
  private async poll(workflow: WorkflowState, credential: Secret): Promise<void> {
    const headers = githubHeaders(credential);
    if (workflow.etag !== undefined) {
      headers["If-None-Match"] = workflow.etag;
    }
    const base = this.options.githubApiBase ?? "https://api.github.com";
    try {
      const response = await (this.options.fetchFn ?? fetch)(`${base}${workflow.path}`, {
        method: "GET",
        headers,
        cache: "no-store",
        redirect: "error",
        signal: this.requestSignal(),
      });
      if (response.status !== 200) {
        // The body is not read: GitHub's error text must not reach a log or a client.
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 304) {
          workflow.etag = response.headers.get("etag") || workflow.etag;
          // A job lookup that failed is tried again, though the list is unchanged.
          workflow.runs = await this.withRunDetails(workflow.name, workflow.runs, credential);
          this.record(workflow, undefined);
        } else {
          this.record(workflow, `GitHub answered ${response.status}`);
        }
        return;
      }
      const text = await readBounded(
        response,
        this.options.maxResponseBytes ?? MAX_RUNS_RESPONSE_BYTES,
      );
      if (text === undefined) {
        this.record(workflow, TOO_LARGE_ERROR);
        return;
      }
      const body = upstreamSchema.safeParse(parseJson(text));
      if (!body.success) {
        this.record(workflow, UNEXPECTED_BODY_ERROR);
        return;
      }
      const runs = body.data.workflow_runs
        .slice(0, RUNS_PER_WORKFLOW)
        .map(({ updated_at: updatedAt, ...run }) => ({
          ...run,
          ...(updatedAt === undefined ? {} : { updated_at: updatedAt }),
          workflow: workflow.name,
        }));
      workflow.runs = await this.withRunDetails(workflow.name, runs, credential);
      workflow.etag = response.headers.get("etag") ?? undefined;
      this.record(workflow, undefined);
    } catch (error) {
      if (this.abort.signal.aborted) {
        return;
      }
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      const message = error instanceof Error ? error.message : String(error);
      this.record(workflow, timedOut ? "request timed out" : `request failed: ${message}`);
    }
  }

  /**
   * Adds `routine_started_at` to the finished nightly runs that did not succeed,
   * and `refusal_reason` to the manual ones the workflow's gate refused. Each
   * attempt of a run is looked up once; a failed lookup is tried again.
   */
  private async withRunDetails(
    name: WorkflowName,
    runs: PolledRun[],
    credential: Secret,
  ): Promise<PolledRun[]> {
    if (name !== "nightly") {
      return runs;
    }
    await Promise.all(
      runs
        .filter((run) => needsDetail(run) && !this.details.has(detailKey(run)))
        .map(async (run) => {
          const detail = await this.lookupRunDetail(run, credential);
          if (detail !== undefined) {
            this.cacheDetail(detailKey(run), detail);
          }
        }),
    );
    return runs.map((run) => {
      const detail = needsDetail(run) ? this.details.get(detailKey(run)) : undefined;
      if (detail === undefined) {
        return run;
      }
      return {
        ...run,
        ...(detail.routineStartedAt === undefined
          ? {}
          : { routine_started_at: detail.routineStartedAt }),
        ...(detail.refusal === null ? {} : { refusal_reason: detail.refusal }),
      };
    });
  }

  private cacheDetail(key: string, detail: RunDetail): void {
    if (this.details.size >= MAX_DETAIL_CACHE_ENTRIES) {
      this.details.delete(this.details.keys().next().value!);
    }
    this.details.set(key, detail);
  }

  /** One bounded GET, or undefined on any failure. GitHub's error text is never read. */
  private async fetchDetail<T>(
    path: string,
    credential: Secret,
    schema: z.ZodType<T>,
  ): Promise<T | undefined> {
    const repo = this.options.config!.tool_repo.split("/").map(encodeURIComponent).join("/");
    const base = this.options.githubApiBase ?? "https://api.github.com";
    try {
      const response = await (this.options.fetchFn ?? fetch)(`${base}/repos/${repo}${path}`, {
        method: "GET",
        headers: githubHeaders(credential),
        cache: "no-store",
        redirect: "error",
        signal: this.requestSignal(),
      });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      const text = await readBounded(
        response,
        this.options.maxResponseBytes ?? MAX_RUNS_RESPONSE_BYTES,
      );
      if (text === undefined) {
        return undefined;
      }
      return schema.safeParse(parseJson(text)).data;
    } catch {
      return undefined;
    }
  }

  /**
   * When the run started the routine, and why its `gate` job refused it, from
   * that job's annotation. Undefined when GitHub could not say.
   */
  private async lookupRunDetail(
    run: PolledRun,
    credential: Secret,
  ): Promise<RunDetail | undefined> {
    const listed = await this.fetchDetail(
      `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=10`,
      credential,
      jobsResponseSchema,
    );
    if (listed === undefined) {
      return undefined;
    }
    const routineStartedAt = routineStartOf(listed.jobs);
    const gate = listed.jobs.find((job) => job.name === "gate" && job.conclusion === "failure");
    // The gate runs for manual runs only.
    if (gate === undefined || run.event !== "workflow_dispatch" || run.conclusion !== "failure") {
      return { refusal: null, routineStartedAt };
    }
    const annotations = await this.fetchDetail(
      `/check-runs/${gate.id}/annotations?per_page=10`,
      credential,
      annotationsResponseSchema,
    );
    if (annotations === undefined) {
      return undefined;
    }
    const message = annotations.find((entry) => entry.title === "Run again refused")?.message;
    // Redact before cutting, so a cut cannot hide a token from the redactor.
    const reason = redactText(message ?? "")
      .replace(CONTROL_CHARS, " ")
      .trim()
      .slice(0, MAX_ERROR_CHARS);
    return { refusal: reason === "" ? null : reason, routineStartedAt };
  }

  private record(workflow: WorkflowState, error: string | undefined): void {
    const redacted = error === undefined ? undefined : redactText(error).slice(0, MAX_ERROR_CHARS);
    if (redacted !== undefined && redacted !== workflow.error) {
      this.options.logger?.warn({ workflow: workflow.name, reason: redacted }, "runs poll failed");
    }
    workflow.error = redacted;
  }
}
