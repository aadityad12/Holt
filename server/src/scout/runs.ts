import type { RunsResponse, WorkflowName, WorkflowRun } from "@holt/shared";
import { z } from "zod";
import type { HoltConfig } from "../config.js";
import { bearerAuthorization, type FetchLike, type Secret } from "../credentials.js";
import { redactText } from "../redact.js";
import { scheduleTimer, type Schedule } from "./schedule.js";

export const ACTIVE_POLL_MS = 15_000;
export const IDLE_POLL_MS = 60_000;
export const RUNS_TIMEOUT_MS = 15_000;

/** A run in one of these states is not finished, so polling is faster. */
const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);

const RUNS_PER_WORKFLOW = 10;
const MAX_ERROR_CHARS = 300;

export const NO_CREDENTIAL_ERROR = "github-dispatch credential is not configured";

const upstreamSchema = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number().int(),
      status: z.string().nullable(),
      conclusion: z.string().nullable(),
      html_url: z.string(),
      created_at: z.string(),
      display_title: z.string(),
      event: z.string(),
    }),
  ),
});

interface WorkflowState {
  readonly name: WorkflowName;
  readonly path: string;
  runs: WorkflowRun[];
  etag: string | undefined;
  error: string | undefined;
}

export interface RunsPollerOptions {
  config: Pick<HoltConfig["scout"], "data_repo" | "tool_repo">;
  /** The `github-dispatch` credential, the only one this poller is given. */
  credential: Secret | undefined;
  githubApiBase?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  schedule?: Schedule;
  logger?: { warn: (fields: object, message: string) => void };
}

export type RunsListener = (snapshot: RunsResponse) => void;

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

  constructor(private readonly options: RunsPollerOptions) {
    const { data_repo: data, tool_repo: tool } = options.config;
    const state = (name: WorkflowName, repo: string): WorkflowState => ({
      name,
      path: workflowPath(repo, `${name}.yml`),
      runs: [],
      etag: undefined,
      error: undefined,
    });
    this.workflows = [state("act", data), state("nightly", tool), state("track", data)];
  }

  /** Polls now and then repeatedly until `stop()`. Does nothing without a credential. */
  start(): void {
    if (this.periodic || this.abort.signal.aborted || this.options.credential === undefined) {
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

  /** Polls, or joins the poll already running. Never rejects. */
  pollNow(): Promise<RunsResponse> {
    if (this.inflight !== undefined) {
      return this.inflight;
    }
    const credential = this.options.credential;
    if (credential === undefined || this.abort.signal.aborted) {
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
    const [act, nightly, track] = this.workflows.map((workflow) => [...workflow.runs]) as [
      WorkflowRun[],
      WorkflowRun[],
      WorkflowRun[],
    ];
    const errors = this.workflows.flatMap((workflow) =>
      workflow.error === undefined ? [] : [`${workflow.name}: ${workflow.error}`],
    );
    return {
      workflows: { act, nightly, track },
      runs: [...act, ...nightly, ...track].sort(newestFirst),
      polled_at: this.polledAt,
      poll_interval_seconds: this.intervalMs() / 1000,
      last_error:
        this.options.credential === undefined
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
    const active = this.workflows.some((workflow) =>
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
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        this.options.logger?.warn({ err: error }, "a runs listener failed");
      }
    }
    return snapshot;
  }

  /** One conditional request. On any failure the cached runs are kept. */
  private async poll(workflow: WorkflowState, credential: Secret): Promise<void> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      Authorization: bearerAuthorization(credential),
      "User-Agent": "holt",
      "X-GitHub-Api-Version": "2022-11-28",
    };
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
        signal: AbortSignal.any([
          this.abort.signal,
          AbortSignal.timeout(this.options.timeoutMs ?? RUNS_TIMEOUT_MS),
        ]),
      });
      if (response.status !== 200) {
        // The body is not read: GitHub's error text must not reach a log or a client.
        await response.body?.cancel().catch(() => undefined);
        this.record(
          workflow,
          response.status === 304 ? undefined : `GitHub answered ${response.status}`,
        );
        return;
      }
      const body = upstreamSchema.safeParse(await response.json().catch(() => undefined));
      if (!body.success) {
        this.record(workflow, "GitHub answered with an unexpected body");
        return;
      }
      workflow.runs = body.data.workflow_runs
        .slice(0, RUNS_PER_WORKFLOW)
        .map((run) => ({ ...run, workflow: workflow.name }));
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

  private record(workflow: WorkflowState, error: string | undefined): void {
    const redacted = error === undefined ? undefined : redactText(error).slice(0, MAX_ERROR_CHARS);
    if (redacted !== undefined && redacted !== workflow.error) {
      this.options.logger?.warn({ workflow: workflow.name, reason: redacted }, "runs poll failed");
    }
    workflow.error = redacted;
  }
}
