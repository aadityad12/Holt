/**
 * The one door from Holt to `act.yml`: validate, record, then ask GitHub to
 * start the workflow. `POST /api/actions` and `holt-admin dispatch` both use
 * `ActionDispatcher`, so neither can skip a check.
 */
import type { PendingActionDto } from "@holt/shared";
import { textFingerprint, type AuditFn, type AuditResult } from "../audit.js";
import { SCOUT_NOT_CONNECTED_ERROR } from "../config.js";
import { bearerAuthorization, type FetchLike, type Secret } from "../credentials.js";
import { redactText } from "../redact.js";
import { ACT_CONTRACT } from "./contract.js";
import type { PendingStore } from "./pending.js";
import { inspectionError, inspectActionText, type TextCheckOptions } from "./text-gate.js";
import { isJsonObject, validateAction, type ActInputs } from "./validate.js";

export const DISPATCH_TIMEOUT_MS = 15_000;

export const BUSY_ERROR = "an action is already running for this item";
export const NO_CREDENTIAL_ERROR =
  "Nothing was sent: Holt has no GitHub token to start Scout's actions with. Put one in /etc/holt/credentials/github-dispatch on the server and restart Holt.";
export const NO_AUDIT_ERROR = "the audit log could not be written, so nothing was sent";
export const UNCONFIRMED_ERROR = "GitHub did not confirm the request; check GitHub";

const MAX_ERROR_CHARS = 300;
/** Audit fields are bounded so a row's detail never has to be cut. */
const MAX_AUDIT_KEY_CHARS = 140;
const MAX_AUDIT_ACTION_CHARS = 32;
const MAX_AUDIT_REASON_CHARS = 120;

export interface SendOptions {
  /** `scout.data_repo`, the repository that has `act.yml`. */
  dataRepo: string;
  /** The `github-dispatch` credential, the only one this call is given. */
  credential: Secret;
  fetchFn?: FetchLike;
  githubApiBase?: string;
  timeoutMs?: number;
}

/**
 * `refused`: GitHub answered and did not accept it. `uncertain`: no answer came,
 * or a `5xx` one, so GitHub may have started the workflow all the same.
 * `status` is that of GitHub's answer, when there was one.
 */
export type SendResult =
  | { ok: true }
  | { ok: false; kind: "refused"; status: number; error: string }
  | { ok: false; kind: "uncertain"; status?: number; error: string };

function failureText(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") {
    return "GitHub did not answer in time";
  }
  const message = error instanceof Error ? error.message : String(error);
  // Redact before cutting, so a cut cannot hide a token from the redactor.
  return redactText(`could not reach GitHub: ${message}`).slice(0, MAX_ERROR_CHARS);
}

/** Asks GitHub to start the workflow. Never rejects and never reads GitHub's answer. */
export async function sendDispatch(inputs: ActInputs, options: SendOptions): Promise<SendResult> {
  const repo = options.dataRepo.split("/").map(encodeURIComponent).join("/");
  const { file, ref } = ACT_CONTRACT.workflow;
  const url =
    `${options.githubApiBase ?? "https://api.github.com"}` +
    `/repos/${repo}/actions/workflows/${encodeURIComponent(file)}/dispatches`;
  try {
    const response = await (options.fetchFn ?? fetch)(url, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: bearerAuthorization(options.credential),
        "Content-Type": "application/json",
        "User-Agent": "holt",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ ref, inputs }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? DISPATCH_TIMEOUT_MS),
    });
    // GitHub's error text must not reach a log or a client.
    await response.body?.cancel().catch(() => undefined);
    const { status } = response;
    if (status === 204) {
      return { ok: true };
    }
    return {
      ok: false,
      kind: status >= 500 ? "uncertain" : "refused",
      status,
      error: `GitHub refused the request (${status})`,
    };
  } catch (error) {
    return { ok: false, kind: "uncertain", error: failureText(error) };
  }
}

export interface DispatchContext {
  /** Who asked: from the session or the operating system, never from the request. */
  actor: string;
  peer?: string;
  /**
   * Only `holt-admin` sets this. A dry run writes nothing and is not listed, but
   * holds its item until its run ends: its run has the same title as a real one.
   */
  dryRun?: boolean;
  /** More audit detail, such as `sudo_user`. */
  auditDetail?: Readonly<Record<string, string>>;
  /**
   * Optional hook run inside the same SQLite transaction that creates the
   * `pending_actions` row, before the request is sent to GitHub.
   */
  onPendingCreated?: (pendingId: number) => void;
}

/**
 * A failure with no `pendingId` is definitive: nothing was started and no
 * pending action was left. With one, the request was sent and GitHub did not
 * confirm it, so that pending action stays until its run is found or the
 * timeout, and says how the request ended.
 */
export type DispatchOutcome =
  | { ok: true; status: 200; inputs: ActInputs; pending: PendingActionDto | undefined }
  | { ok: false; status: 400 | 409 | 413 | 502 | 503; error: string; pendingId?: number };

export interface ActionDispatcherOptions extends Omit<SendOptions, "credential" | "dataRepo"> {
  /** `scout.data_repo`, or undefined without Scout: then every action is refused. */
  dataRepo: string | undefined;
  store: PendingStore;
  audit: AuditFn;
  /** The effective allowlist (see `effectiveActions`). */
  allowed: ReadonlySet<string>;
  /**
   * Text check for `submit`, `post`, `followup` and `summary`, after the
   * contract limits and before anything is sent. Absent in tests that only
   * exercise the contract.
   */
  textCheck?: TextCheckOptions;
  credential: Secret | undefined;
  /** Called when GitHub accepted a dispatch, or may have. */
  onDispatched?: () => void;
  /** Called once per dispatch attempt with bounded contract action (or "unknown") and result. */
  onOutcome?: (action: string, result: AuditResult) => void;
  logger?: { warn: (fields: object, message: string) => void };
}

/** Printable ASCII only and bounded, for text a caller chose. */
function auditText(value: unknown, max: number): string {
  return typeof value === "string"
    ? redactText(value)
        .slice(0, max)
        .replace(/[^\x20-\x7e]/g, "?")
    : "";
}

/** What an audit row says about a request: never its title or body. */
function describeRequest(input: unknown) {
  const fields = isJsonObject(input) ? input : {};
  const title = typeof fields["title"] === "string" ? fields["title"] : "";
  const body = typeof fields["body"] === "string" ? fields["body"] : "";
  return {
    // First, so it survives even if a row's detail were ever cut.
    body_sha256: textFingerprint(body).sha256,
    key: auditText(fields["key"], MAX_AUDIT_KEY_CHARS),
    action: auditText(fields["action"], MAX_AUDIT_ACTION_CHARS),
    title_length: title.length,
    body_length: body.length,
  };
}

type Described = ReturnType<typeof describeRequest>;

/** Thrown to undo a pending row whose audit record could not be written. */
class AuditUnavailable extends Error {}

export class ActionDispatcher {
  constructor(private readonly options: ActionDispatcherOptions) {}

  /**
   * Records a request refused before it could be read, such as one that is too
   * large or badly framed.
   */
  refuse(status: 400 | 413, error: string, context: DispatchContext): DispatchOutcome {
    return this.fail(describeRequest(undefined), context, "refused", status, error);
  }

  /**
   * Validates `input` (`{key, action, title?, body?}`), records it as pending,
   * writes the audit row and only then calls GitHub. Every attempt ends with an
   * `action.dispatch` row.
   */
  async dispatchAction(input: unknown, context: DispatchContext): Promise<DispatchOutcome> {
    const described = describeRequest(input);
    const dryRun = context.dryRun === true;
    const { dataRepo } = this.options;
    if (dataRepo === undefined) {
      return this.fail(described, context, "refused", 503, SCOUT_NOT_CONNECTED_ERROR);
    }
    const checked = validateAction(input, this.options.allowed, dryRun);
    if (!checked.ok) {
      return this.fail(described, context, "refused", 400, checked.error);
    }
    const { inputs } = checked;
    if (this.options.textCheck !== undefined) {
      const body = Buffer.from(inputs.body_b64, "base64").toString("utf8");
      const inspected = await inspectActionText(this.options.textCheck, {
        action: inputs.action,
        key: inputs.key,
        title: inputs.title,
        body,
      });
      const problem = inspectionError(inspected);
      if (problem !== undefined) {
        // The checker did not run. That is a server failure, same as check-text.
        const checkerDown =
          !inspected.ok && inspected.error !== undefined && inspected.problems.length === 0;
        return this.fail(
          described,
          context,
          checkerDown ? "error" : "refused",
          checkerDown ? 502 : 400,
          problem,
        );
      }
    }
    // A key that holds a credential is never stored, sent or repeated.
    if (redactText(inputs.key) !== inputs.key) {
      return this.fail(described, context, "refused", 400, "bad key");
    }
    const { credential, store } = this.options;
    if (credential === undefined) {
      return this.fail(described, context, "error", 503, NO_CREDENTIAL_ERROR);
    }

    // The pending row and the record that Holt is about to send commit
    // together: without the record, nothing is sent.
    let started: PendingActionDto | undefined;
    try {
      started = store.transaction(() => {
        const pending = store.insert(inputs.key, inputs.action, dryRun);
        if (pending === undefined) {
          return undefined;
        }
        if (!this.record("action.dispatch_start", described, context, "ok", pending.id)) {
          throw new AuditUnavailable();
        }
        context.onPendingCreated?.(pending.id);
        return pending;
      });
    } catch (error) {
      if (!(error instanceof AuditUnavailable)) {
        throw error;
      }
      return this.fail(described, context, "error", 503, NO_AUDIT_ERROR);
    }
    if (started === undefined) {
      return this.fail(described, context, "refused", 409, BUSY_ERROR);
    }

    const { id } = started;
    const sent = await sendDispatch(inputs, { ...this.options, dataRepo, credential });
    if (!sent.ok) {
      this.options.logger?.warn({ reason: sent.error }, "dispatch failed");
      if (sent.kind === "refused") {
        store.finish(id, "failed", sent.error);
        return this.fail(described, context, "error", 502, sent.error, id);
      }
      // GitHub may be running it, so the item stays reserved until its run
      // is found or the timeout.
      this.options.onDispatched?.();
      const answer = sent.status === undefined ? UNCONFIRMED_ERROR : sent.error;
      return {
        ...this.fail(described, context, "error", 502, answer, id, sent.error),
        pendingId: id,
      };
    }
    this.record("action.dispatch", described, context, "ok", id);
    this.options.onDispatched?.();
    return { ok: true, status: 200, inputs, pending: dryRun ? undefined : store.get(id) };
  }

  private fail(
    described: Described,
    context: DispatchContext,
    result: AuditResult,
    status: 400 | 409 | 413 | 502 | 503,
    error: string,
    pendingId?: number,
    /** What the audit row says, when it knows more than the caller is told. */
    reason: string = error,
  ): DispatchOutcome & { ok: false } {
    this.record("action.dispatch", described, context, result, pendingId, reason);
    return { ok: false, status, error };
  }

  /** Writes one audit row. Returns false when it was not written. */
  private record(
    name: "action.dispatch_start" | "action.dispatch",
    described: Described,
    context: DispatchContext,
    result: AuditResult,
    pendingId: number | undefined,
    reason?: string,
  ): boolean {
    if (name === "action.dispatch") {
      const safeAction = (ACT_CONTRACT.actions as readonly string[]).includes(described.action)
        ? described.action
        : "unknown";
      this.options.onOutcome?.(safeAction, result);
    }
    return this.options.audit({
      actor: context.actor,
      ...(context.peer === undefined ? {} : { peer: context.peer }),
      action: name,
      target: described.key,
      result,
      detail: {
        ...described,
        // No run exists yet when GitHub has only just been asked.
        ...(name === "action.dispatch" ? { run_id: null } : {}),
        ...(pendingId === undefined ? {} : { pending_id: pendingId }),
        ...(reason === undefined ? {} : { reason: auditText(reason, MAX_AUDIT_REASON_CHARS) }),
        ...(context.dryRun === true ? { dry_run: true } : {}),
        ...context.auditDetail,
      },
    }).ok;
  }
}
