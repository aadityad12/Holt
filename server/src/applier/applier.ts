import { createHmac, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  APPLIER_COLUMN_LIMIT,
  APPLIER_PARALLEL,
  applierFitScore,
  CHAT_EFFORTS,
  type ApplierApplication,
  type ApplierContext,
  type ApplierContextDocument,
  type ApplierContextEntry,
  type ApplierCreate,
  type ApplierDuplicate,
  type ApplierFacts,
  type ApplierIndex,
  type ApplierRun,
  type ApplierRunReason,
  type ApplierUpdate,
  type ApplierVersionCreate,
  type ChatEffort,
  type ChatModelChoice,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import {
  DOCUMENT_REQUEST_LIMIT,
  DocumentRunError,
  documentRequestBytes,
  type DocumentInput,
  type DocumentSessions,
} from "../sessions/private-documents.js";
import { flagClaims, vocabulary } from "./claims.js";
import { ContextLibrary } from "./library.js";
import {
  checkInput,
  DRAFT_FORMAT,
  draftInput,
  isDealbreaker,
  parseAnswer,
  parseCheck,
  parseDraft,
  parseRequirements,
  questionInput,
  ReplyError,
  scoreInput,
  type Posting,
  type ProfileTexts,
} from "./prompts.js";
import { ApplierStore, type RunKind } from "./store.js";

const AUDIT_KEY_FILE = "applier-audit.key";
const AUDIT_KEY_BYTES = 32;

type StartError =
  | "not_found"
  | "provider_unavailable"
  | "busy"
  | "empty_context"
  | "context_invalid"
  | "context_too_large";
type UpdateError =
  | "not_found"
  | "busy"
  | "no_documents"
  | "sent_required"
  | "sent_recorded"
  | "invalid_date"
  | "unknown_column";

interface ApplierOptions {
  dataDir: string;
  db: Db;
  sessions: DocumentSessions;
  audit: AuditFn;
  /** How often a waiting run looks for a free session. Tests only. */
  capacityPollMs?: number;
}

interface Job {
  runId: string;
  kind: RunKind;
  roleId: string;
  choice: ChatModelChoice;
  anyway: boolean;
  peer: string;
  abort: AbortController;
}

/** The library or the posting cannot be used for a run as it is now. */
class ContextError extends Error {
  constructor(readonly code: "empty_context" | "context_invalid" | "context_too_large") {
    super(code);
  }
}

const CAPACITY_POLL_MS = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;

function syncDir(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * A per-box secret for the audit log's document-name digests: an unkeyed hash of a short
 * filename can be reversed by guessing. Created once, 0600, in Holt's own data folder.
 */
function auditKey(dataDir: string): Buffer {
  const path = join(dataDir, AUDIT_KEY_FILE);
  // Write the key to a temporary name, then link it into place: the link is atomic and
  // fails if the key exists, so a crash part-way never leaves a short key behind.
  const temp = join(dataDir, `.${AUDIT_KEY_FILE}.${randomBytes(8).toString("hex")}`);
  const created = randomBytes(AUDIT_KEY_BYTES);
  const tempFd = openSync(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let open = true;
  let linked = false;
  try {
    let written = 0;
    while (written < created.length) written += writeSync(tempFd, created, written);
    fsyncSync(tempFd);
    closeSync(tempFd);
    open = false;
    try {
      linkSync(temp, path);
      linked = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    if (open) closeSync(tempFd);
    unlinkSync(temp);
  }
  if (linked) {
    syncDir(dataDir);
    return created;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size !== AUDIT_KEY_BYTES
    ) {
      throw new Error("unsafe Applier audit key");
    }
    const key = Buffer.alloc(AUDIT_KEY_BYTES);
    let length = 0;
    while (length < key.length) {
      const count = readSync(fd, key, length, key.length - length, null);
      if (count === 0) throw new Error("short Applier audit key");
      length += count;
    }
    return key;
  } finally {
    closeSync(fd);
  }
}

const isText = (entry: ApplierContextEntry): entry is ApplierContextDocument => "text" in entry;

export class Applier {
  private readonly store: ApplierStore;
  private readonly library: ContextLibrary;
  private readonly key: Buffer;
  private readonly jobs = new Set<Promise<void>>();
  /** Runs that have not ended, by id: waiting for their turn or running. */
  private readonly live = new Map<string, Job>();
  private readonly waiting: Job[] = [];
  private preparing = 0;
  private closed = false;

  static open(options: ApplierOptions): Applier | undefined {
    const migrated = options.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'applier_sent'")
      .get();
    return migrated === undefined ? undefined : new Applier(options);
  }

  private constructor(private readonly options: ApplierOptions) {
    this.store = new ApplierStore(options.db);
    this.library = new ContextLibrary(join(options.dataDir, "applier-context"));
    this.key = auditKey(options.dataDir);
    this.store.interruptRuns();
  }

  async drain(): Promise<void> {
    this.closed = true;
    this.waiting.length = 0;
    for (const job of this.live.values()) {
      job.abort.abort();
      this.end(job, "interrupted");
    }
    await Promise.allSettled(this.jobs);
  }

  index(): ApplierIndex {
    const facts = this.store.facts();
    const instructions = this.store.instructionFiles();
    return {
      applications: this.store.list(),
      columns: this.store.columns(),
      models: this.options.sessions.models(),
      choice: this.choice(),
      profile: {
        about: this.library.names().some((name) => !instructions.has(name)),
        work_authorization: facts.work_authorization !== "",
        degree: facts.degree !== "",
      },
    };
  }

  // My profile.

  context(): ApplierContext {
    const profile = this.entries();
    const texts = this.texts(profile);
    const bytes = documentRequestBytes(draftInput({ company: "", role: "", posting: "" }, texts));
    return {
      facts: texts.facts,
      documents: profile,
      size: { bytes, limit: DOCUMENT_REQUEST_LIMIT },
    };
  }

  saveContext(document: ApplierContextDocument, peer: string): boolean {
    if (!this.library.save(document)) return false;
    this.store.setInstructionFile(document.name, document.use === "instructions");
    this.audit("context.save", this.nameDigest(document.name), peer, "ok", {
      bytes: Buffer.byteLength(document.text),
    });
    return true;
  }

  removeContext(name: string, peer: string): boolean {
    if (!this.library.remove(name)) return false;
    this.store.setInstructionFile(name, false);
    this.audit("context.remove", this.nameDigest(name), peer);
    return true;
  }

  saveFacts(facts: ApplierFacts, peer: string): void {
    this.store.saveFacts(facts);
    this.audit("profile.save", "", peer);
  }

  private entries(): ApplierContextEntry[] {
    const instructions = this.store.instructionFiles();
    return this.library
      .read()
      .map((entry) => ({ ...entry, use: instructions.has(entry.name) ? "instructions" : "about" }));
  }

  private texts(entries: readonly ApplierContextEntry[]): ProfileTexts {
    const documents = entries.filter(isText);
    return {
      facts: this.store.facts(),
      about: documents.filter(({ use }) => use === "about"),
      instructions: documents.filter(({ use }) => use === "instructions"),
    };
  }

  /** The profile a run may use, or why there is none. */
  private profileFor(posting: Posting): ProfileTexts {
    const entries = this.entries();
    if (entries.some((entry) => "error" in entry)) throw new ContextError("context_invalid");
    const texts = this.texts(entries);
    if (!texts.about.some(({ text }) => text.trim() !== ""))
      throw new ContextError("empty_context");
    if (documentRequestBytes(draftInput(posting, texts)) >= DOCUMENT_REQUEST_LIMIT) {
      throw new ContextError("context_too_large");
    }
    return texts;
  }

  // The tracker.

  /** The saved model and effort, or the default of the first provider that can run. */
  private choice(): ChatModelChoice | null {
    const saved = this.store.choice();
    if (saved !== undefined && this.offers(saved)) return saved;
    const first = this.options.sessions.models()[0];
    if (first === undefined) return null;
    const usual = { provider: first.provider, model: first.default_model };
    const withEffort = { ...usual, effort: first.default_effort };
    return this.offers(withEffort) ? withEffort : { ...usual, effort: null };
  }

  private offers({ provider, model, effort }: ChatModelChoice): boolean {
    const group = this.options.sessions.models().find((entry) => entry.provider === provider);
    const known = group?.models.find(({ id }) => id === model);
    if (known === undefined) return model === group?.default_model;
    return !effort || known.supported_efforts.includes(effort);
  }

  saveChoice(choice: ChatModelChoice, peer: string): boolean {
    if (!this.offers(choice)) return false;
    this.store.saveChoice(choice);
    this.audit("choice.save", "", peer, "ok", {
      provider: choice.provider,
      model: choice.model,
      effort: choice.effort ?? null,
    });
    return true;
  }

  addColumn(label: string, peer: string): boolean {
    const own = this.store.columns().filter((column) => column.label !== null);
    if (own.length >= APPLIER_COLUMN_LIMIT) return false;
    this.audit("column.add", this.store.addColumn(label), peer);
    return true;
  }

  /** The role column holds the way into a role, so it is always shown. */
  showColumns(ids: readonly string[], peer: string): boolean {
    const known = new Set(this.store.columns().map(({ id }) => id));
    if (
      new Set(ids).size !== ids.length ||
      !ids.includes("role") ||
      !ids.every((id) => known.has(id))
    )
      return false;
    this.store.showColumns(ids);
    this.audit("column.show", "", peer, "ok", { count: ids.length });
    return true;
  }

  removeColumn(id: string, peer: string): boolean {
    if (!this.store.removeColumn(id)) return false;
    this.audit("column.remove", id, peer);
    return true;
  }

  create(input: ApplierCreate, peer: string): { id: string } | { duplicate: ApplierDuplicate } {
    const duplicate = input.allow_duplicate ? undefined : this.store.duplicateOf(input);
    if (duplicate !== undefined) return { duplicate };
    const id = this.store.create(input);
    this.audit("application.create", id, peer, "ok", {
      posting_bytes: Buffer.byteLength(input.posting),
    });
    return { id };
  }

  get(id: string): ApplierApplication | undefined {
    const summary = this.store.summary(id);
    const role = this.store.role(id);
    if (summary === undefined || role === undefined) return undefined;
    const profile = this.texts(this.entries());
    const names = new Set(this.library.names());
    const known = vocabulary([
      ...Object.values(profile.facts),
      ...profile.about.map(({ text }) => text),
      role.company,
      role.role,
    ]);
    const posting = vocabulary([role.posting]);
    return {
      ...summary,
      posting: role.posting,
      versions: this.store.versions(id).map(({ source_documents, ...version }) => ({
        ...version,
        missing_documents: [
          ...new Set(
            version.choices
              .map(({ document }) => document)
              .filter((name) => !source_documents.includes(name) || !names.has(name)),
          ),
        ],
        flags: flagClaims(version, known, posting),
      })),
      fit: this.store.fit(id),
      messages: this.store.messages(id),
      question_run: this.store.latestRun(id, "question"),
    };
  }

  update(id: string, input: ApplierUpdate, peer: string): UpdateError | undefined {
    const current = this.store.summary(id);
    if (current === undefined) return "not_found";
    const { status, sent } = input;
    if (status === "queued" || status === "ready" || status === "dealbreaker") {
      if (this.store.activeRun(id, "prepare") !== undefined) return "busy";
      if (status === "ready" && current.latest_version === null) return "no_documents";
    }
    // Roles from before Holt kept this record are already Applied and stay without one.
    if (status === "applied" && current.status !== "applied" && !current.sent && !sent) {
      return "sent_required";
    }
    if (sent !== undefined) {
      if (current.sent !== null) return "sent_recorded";
      if (sent.version !== null && !this.store.hasVersion(id, sent.version)) return "no_documents";
      // The owner's day may be ahead of the server's.
      if (Date.parse(sent.date) > Date.now() + DAY_MS) return "invalid_date";
    }
    if (input.cells !== undefined) {
      const own = new Set(
        this.store.columns().flatMap((column) => (column.label === null ? [] : [column.id])),
      );
      if (!Object.keys(input.cells).every((column) => own.has(column))) return "unknown_column";
    }
    this.store.update(id, input);
    if (status !== undefined) {
      this.audit("application.status", id, peer, "ok", {
        status,
        ...(sent === undefined ? {} : { sent_version: sent.version }),
      });
    }
    if (Object.keys(input).some((key) => key !== "status" && key !== "sent")) {
      this.audit("application.update", id, peer);
    }
    return undefined;
  }

  edit(id: string, draft: ApplierVersionCreate, peer: string): boolean {
    if (this.store.role(id) === undefined) return false;
    this.store.save(id, draft, this.library.names());
    this.audit("version.save", id, peer, "ok", {
      resume_bytes: Buffer.byteLength(draft.resume),
      cover_letter_bytes: Buffer.byteLength(draft.cover_letter),
    });
    return true;
  }

  exportText(id: string, version: number, part: "resume" | "cover_letter") {
    return this.store.exportText(id, version, part);
  }

  // Runs.

  prepare(
    id: string,
    choice: ChatModelChoice,
    anyway: boolean,
    peer: string,
  ): StartError | undefined {
    return this.start("prepare", id, choice, anyway, peer);
  }

  /** Queues the roles the owner was shown. One that has moved on since is left out. */
  prepareAll(
    ids: readonly string[],
    choice: ChatModelChoice,
    peer: string,
  ): StartError | undefined {
    if (!this.offers(choice)) return "provider_unavailable";
    let refused: StartError | undefined;
    let started = 0;
    for (const id of new Set(ids)) {
      if (this.store.role(id)?.status !== "queued") continue;
      const error = this.start("prepare", id, choice, false, peer);
      if (error === undefined) started += 1;
      else refused ??= error;
    }
    return started > 0 ? undefined : refused;
  }

  ask(
    id: string,
    choice: ChatModelChoice,
    text: string | undefined,
    peer: string,
  ): StartError | undefined {
    const messages = this.store.messages(id);
    if (text === undefined && messages.at(-1)?.author !== "owner") return "not_found";
    return this.start("question", id, choice, false, peer, () => {
      if (text !== undefined) this.store.addMessage(id, "owner", text);
    });
  }

  stop(id: string, kind: RunKind, peer: string): boolean {
    const runId = this.store.activeRun(id, kind);
    if (runId === undefined) return false;
    const job = this.live.get(runId);
    if (job !== undefined) {
      this.end({ ...job, peer }, "stopped");
      job.abort.abort();
      const at = this.waiting.indexOf(job);
      if (at >= 0) {
        this.waiting.splice(at, 1);
        this.live.delete(runId);
      }
    }
    return true;
  }

  private start(
    kind: RunKind,
    id: string,
    choice: ChatModelChoice,
    anyway: boolean,
    peer: string,
    onStart: () => void = () => undefined,
  ): StartError | undefined {
    const role = this.store.role(id);
    if (role === undefined) return "not_found";
    if (this.closed || !this.offers(choice)) return "provider_unavailable";
    try {
      this.profileFor(role);
    } catch (error) {
      if (error instanceof ContextError) return error.code;
      throw error;
    }
    const runId = this.store.start(id, kind, choice, anyway);
    if (runId === undefined) return "busy";
    onStart();
    this.audit("run.start", runId, peer, "ok", {
      application_id: id,
      kind,
      provider: choice.provider,
      model: choice.model,
      effort: choice.effort ?? null,
      anyway,
    });
    const job = { runId, kind, roleId: id, choice, anyway, peer, abort: new AbortController() };
    this.live.set(runId, job);
    // A question is one short call the owner is waiting for, so it does not queue behind roles.
    if (kind === "question") this.launch(job);
    else this.waiting.push(job);
    this.pump();
    return undefined;
  }

  private pump(): void {
    while (!this.closed && this.preparing < APPLIER_PARALLEL) {
      const job = this.waiting.shift();
      if (job === undefined) return;
      this.preparing += 1;
      this.launch(job, () => {
        this.preparing -= 1;
        this.pump();
      });
    }
  }

  private launch(job: Job, done: () => void = () => undefined): void {
    const running = this.execute(job).finally(() => {
      this.live.delete(job.runId);
      this.jobs.delete(running);
      done();
    });
    this.jobs.add(running);
  }

  private async execute(job: Job): Promise<void> {
    try {
      const role = this.store.role(job.roleId);
      if (role === undefined) throw new Error("the role is gone");
      // One reading of the profile for every step, so that the score and the draft agree.
      const profile = this.profileFor(role);
      if (job.kind === "question") await this.runQuestion(job, role, profile);
      else await this.runPrepare(job, role, profile);
      this.audit("run.finish", job.runId, job.peer);
    } catch (error) {
      let reason: ApplierRunReason = "provider";
      if (error instanceof DocumentRunError) reason = error.reason;
      else if (error instanceof ReplyError) reason = "parse";
      else if (error instanceof ContextError) {
        reason = error.code === "context_too_large" ? "too_large" : "context";
      }
      this.end(job, reason);
    }
  }

  private async runPrepare(job: Job, role: Posting, profile: ProfileTexts): Promise<void> {
    const { runId } = job;
    if (!job.anyway) {
      // A short question with a short answer: the chosen model at its lowest effort.
      const reply = await this.call(job, "check", checkInput(role, profile.facts), true);
      const { check, ...names } = parseCheck(reply, role, profile.facts);
      this.store.saveCheck(runId, check, names);
      if (isDealbreaker(check)) {
        this.store.complete(runId, "dealbreaker");
        return;
      }
    }
    // The owner, or the check, may have named the role since the run was queued.
    const named = this.store.role(job.roleId) ?? role;
    const posting = { ...role, company: named.company, role: named.role };
    const requirements = parseRequirements(
      await this.call(job, "score", scoreInput(posting, profile)),
      profile,
    );
    this.store.saveFit(runId, applierFitScore(requirements), requirements);
    let input = draftInput(posting, profile, { requirements });
    if (documentRequestBytes(input) >= DOCUMENT_REQUEST_LIMIT) input = draftInput(posting, profile);
    const draft = parseDraft(await this.call(job, "draft", input));
    this.store.finish(
      runId,
      job.roleId,
      { ...draft, format: DRAFT_FORMAT },
      profile.about.map(({ name }) => name),
    );
  }

  private async runQuestion(job: Job, role: Posting, profile: ProfileTexts): Promise<void> {
    const prepared = this.get(job.roleId);
    if (prepared === undefined) throw new Error("the role is gone");
    const reply = await this.call(
      job,
      null,
      questionInput(
        role,
        profile,
        {
          check: prepared.latest_run?.check ?? null,
          fit: prepared.fit,
          version: prepared.versions[0],
        },
        prepared.messages,
      ),
    );
    this.store.answer(job.runId, job.roleId, parseAnswer(reply));
  }

  /** One model call, once a session is free: roles wait rather than fail when Holt is busy. */
  private async call(
    { abort, choice, runId }: Job,
    step: NonNullable<ApplierRun["step"]> | null,
    input: DocumentInput,
    cheap = false,
  ): Promise<string> {
    const { sessions } = this.options;
    for (;;) {
      if (abort.signal.aborted) throw new DocumentRunError("interrupted");
      // Checked and taken in one go: nothing else runs between the two.
      if (sessions.hasCapacity()) break;
      await delay(this.options.capacityPollMs ?? CAPACITY_POLL_MS, undefined, {
        signal: abort.signal,
        ref: false,
      }).catch(() => undefined);
    }
    this.store.begin(runId);
    if (step !== null) this.store.step(runId, step);
    return sessions.run(choice.provider, input, "applier", {
      model: choice.model,
      effort: cheap ? this.lowest(choice) : (choice.effort ?? null),
      signal: abort.signal,
    });
  }

  private lowest({ provider, model, effort }: ChatModelChoice): ChatEffort | null {
    const group = this.options.sessions.models().find((entry) => entry.provider === provider);
    const efforts = group?.models.find(({ id }) => id === model)?.supported_efforts ?? [];
    return CHAT_EFFORTS.find((level) => efforts.includes(level)) ?? effort ?? null;
  }

  /** Records why a run ended without its result, unless it has ended already. */
  private end(job: Job, reason: ApplierRunReason): void {
    if (this.store.fail(job.runId, reason)) {
      this.audit("run.finish", job.runId, job.peer, "error", { reason });
    }
  }

  private nameDigest(name: string): string {
    return createHmac("sha256", this.key).update(name).digest("hex");
  }

  private audit(
    action: string,
    target: string,
    peer: string,
    result: "ok" | "error" = "ok",
    detail?: Record<string, unknown>,
  ): void {
    this.options.audit({
      actor: "owner",
      action: `applier.${action}`,
      target,
      peer,
      result,
      ...(detail === undefined ? {} : { detail }),
    });
  }
}
