import { createHash, createHmac, randomBytes } from "node:crypto";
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
  APPLIER_LINKS,
  APPLIER_LINKS_PARALLEL,
  APPLIER_PARALLEL,
  applierFitScore,
  CHAT_EFFORTS,
  type ApplierApplication,
  type ApplierApplicationSummary,
  type ApplierContext,
  type ApplierContextDocument,
  type ApplierCompileResponse,
  type ApplierContextEntry,
  type ApplierCreate,
  type ApplierDuplicate,
  type ApplierEdit,
  type ApplierFacts,
  type ApplierIndex,
  type ApplierLines,
  type ApplierLinesRequest,
  type ApplierLinkProblem,
  type ApplierLinkResponse,
  type ApplierPart,
  type ApplierRun,
  type ApplierRunReason,
  type ApplierSelection,
  type ApplierTemplateSave,
  type ApplierUpdate,
  type ChatEffort,
  type ChatModelChoice,
  type ChatProviderModelsDto,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import type { QuotaSaver } from "../limits/quota.js";
import {
  DOCUMENT_REQUEST_LIMIT,
  DocumentRunError,
  documentRequestBytes,
  type DocumentInput,
  type DocumentSessions,
} from "../sessions/private-documents.js";
import { flagClaims, vocabulary } from "./claims.js";
import { LayoutError, writeDocuments } from "./drafts.js";
import type { LatexCompiler, LatexResult } from "./latex/compiler.js";
import { findLines, linesText, replaceLines } from "./latex/edit.js";
import { BUILT_IN_TEMPLATES } from "./latex/samples.js";
import { linesOf } from "./latex/synctex.js";
import { checkTemplate } from "./latex/template.js";
import { latexText, templateText } from "./latex/text.js";
import { ContextLibrary } from "./library.js";
import { readPosting, type ReadPage } from "./links/posting.js";
import {
  checkInput,
  draftInput,
  isDealbreaker,
  PARTS,
  parseAnswer,
  parseCheck,
  parseRequirements,
  questionInput,
  ReplyError,
  scoreInput,
  type Highlight,
  type Posting,
  type ProfileTexts,
} from "./prompts.js";
import { ApplierStore, type NewSuggestion, type RunKind } from "./store.js";

const AUDIT_KEY_FILE = "applier-audit.key";
const AUDIT_KEY_BYTES = 32;

type StartError =
  | "not_found"
  | "provider_unavailable"
  | "busy"
  | "empty_context"
  | "context_invalid"
  | "context_too_large"
  | "template_broken"
  | "needs_posting"
  | "invalid_selection";
type AcceptError = "not_found" | "busy" | "suggestion_answered" | "lines_changed" | "edit_refused";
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
  latex: LatexCompiler;
  /** Loads a public page of a job posting. */
  readPage: ReadPage;
  audit: AuditFn;
  /** Picks the subscription of the roles prepared in bulk. */
  quota?: QuotaSaver | undefined;
  /** How often a waiting run looks for a free session. Tests only. */
  capacityPollMs?: number;
}

interface Job {
  runId: string;
  kind: RunKind;
  roleId: string;
  choice: ChatModelChoice;
  anyway: boolean;
  /** One of "Prepare all", whose provider is picked when its turn comes. */
  bulk: boolean;
  peer: string;
  abort: AbortController;
}

/** The library or the posting cannot be used for a run as it is now. */
class ContextError extends Error {
  constructor(
    readonly code: "empty_context" | "context_invalid" | "context_too_large" | "template_broken",
  ) {
    super(code);
  }
}

const CAPACITY_POLL_MS = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One kind of line end, so that a text compares equal after a browser had it. */
const withLineFeeds = (text: string): string => text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");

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
  private readonly closing = new AbortController();
  /** The roles and templates a PDF is being made for: one at a time for each. */
  private readonly compiling = new Set<string>();
  /** Links being read, and those that wait for one to end. */
  private reading = 0;
  private readonly nextLink: (() => void)[] = [];
  private readonly builtInPdfs = new Map<ApplierPart, Promise<LatexResult>>();
  private profileEpoch = 0;
  private profileVocabCache:
    { epoch: number; names: ReadonlySet<string>; baseTexts: readonly string[] } | undefined;
  private readonly claimFlagsCache = new Map<string, ReturnType<typeof flagClaims>>();

  private invalidateProfileCache(): void {
    this.profileEpoch += 1;
    this.profileVocabCache = undefined;
    this.claimFlagsCache.clear();
  }

  private profileVocab(): {
    epoch: number;
    names: ReadonlySet<string>;
    baseTexts: readonly string[];
  } {
    if (
      this.profileVocabCache !== undefined &&
      this.profileVocabCache.epoch === this.profileEpoch
    ) {
      return this.profileVocabCache;
    }
    const profile = this.texts(this.entries());
    const names = new Set(this.library.names());
    const baseTexts = [
      ...Object.values(profile.facts),
      ...profile.about.map(({ text }) => text),
      ...Object.values(profile.templates).flatMap(({ source, isOwn }) =>
        isOwn ? [templateText(source)] : [],
      ),
    ];
    this.profileVocabCache = { epoch: this.profileEpoch, names, baseTexts };
    return this.profileVocabCache;
  }

  static open(options: ApplierOptions): Applier | undefined {
    const migrated = options.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'applier_suggestions'")
      .get();
    return migrated === undefined ? undefined : new Applier(options);
  }

  private constructor(private readonly options: ApplierOptions) {
    this.store = new ApplierStore(options.db);
    this.library = new ContextLibrary(join(options.dataDir, "applier-context"));
    this.key = auditKey(options.dataDir);
    this.store.interruptRuns();
    options.quota?.register("applier", {
      first: () =>
        (this.waiting.find(({ bulk }) => bulk) ?? { choice: this.choice() }).choice?.provider,
      offered: () => options.sessions.providers(),
      waiting: () => this.waiting.filter(({ bulk }) => bulk).length,
      wake: () => this.pump(),
    });
  }

  async drain(): Promise<void> {
    this.closed = true;
    this.closing.abort();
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
      applications: this.store.list().map((role) => this.withHeld(role)),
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
      templates: { resume: this.template("resume"), cover_letter: this.template("cover_letter") },
      size: { bytes, limit: DOCUMENT_REQUEST_LIMIT },
    };
  }

  saveContext(document: ApplierContextDocument, peer: string): boolean {
    if (!this.library.save(document)) return false;
    this.store.setInstructionFile(document.name, document.use === "instructions");
    this.invalidateProfileCache();
    this.audit("context.save", this.nameDigest(document.name), peer, "ok", {
      bytes: Buffer.byteLength(document.text),
    });
    return true;
  }

  removeContext(name: string, peer: string): boolean {
    if (!this.library.remove(name)) return false;
    this.store.setInstructionFile(name, false);
    this.invalidateProfileCache();
    this.audit("context.remove", this.nameDigest(name), peer);
    return true;
  }

  saveFacts(facts: ApplierFacts, peer: string): void {
    this.store.saveFacts(facts);
    this.invalidateProfileCache();
    this.audit("profile.save", "", peer);
  }

  private template(part: ApplierPart): ApplierContext["templates"][ApplierPart] {
    const builtIn = { name: null, source: BUILT_IN_TEMPLATES[part], pages: null, error: null };
    return this.store.template(part) ?? builtIn;
  }

  /**
   * Saves the owner's template with its PDF, or with the error when it does not compile: they
   * may be mending it. Answers what is missing when the file cannot be a template at all.
   */
  async saveTemplate(
    part: ApplierPart,
    { name, source }: ApplierTemplateSave,
    peer: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const text = withLineFeeds(source);
    const [problem] = checkTemplate(text);
    if (problem !== undefined) return problem.message;
    const key = `template ${part}`;
    if (this.compiling.has(key)) return "Holt is still saving this template.";
    const result = await this.makePdf(key, text, signal);
    signal.throwIfAborted();
    this.store.saveTemplate(part, name, text, result);
    this.invalidateProfileCache();
    this.audit("template.save", part, peer, "ok", { bytes: Buffer.byteLength(text) });
    return undefined;
  }

  removeTemplate(part: ApplierPart, peer: string): "busy" | "not_found" | undefined {
    if (this.compiling.has(`template ${part}`)) return "busy";
    if (!this.store.removeTemplate(part)) return "not_found";
    this.invalidateProfileCache();
    this.audit("template.remove", part, peer);
  }

  /** The PDF of the template in use. Holt's own is made when it is first asked for. */
  async templatePdf(part: ApplierPart): Promise<Buffer | undefined> {
    if (this.store.template(part) !== undefined) return this.store.templatePdf(part);
    const made =
      this.builtInPdfs.get(part) ??
      this.options.latex.compile(BUILT_IN_TEMPLATES[part], { signal: this.closing.signal });
    this.builtInPdfs.set(part, made);
    const result = await made.catch(() => undefined);
    if (result?.ok) return result.pdf;
    this.builtInPdfs.delete(part);
    return undefined;
  }

  /** Compiles for the owner, one document at a time for each `key`. */
  private async makePdf(key: string, source: string, signal: AbortSignal): Promise<LatexResult> {
    if (this.compiling.has(key)) {
      const message = "Holt is already making a PDF here. Try again in a moment.";
      return { ok: false, error: { code: "busy", message, line: null } };
    }
    this.compiling.add(key);
    try {
      return await this.options.latex.compile(source, {
        synctex: true,
        signal: AbortSignal.any([signal, this.closing.signal]),
      });
    } finally {
      this.compiling.delete(key);
    }
  }

  private entries(): ApplierContextEntry[] {
    const instructions = this.store.instructionFiles();
    return this.library
      .read()
      .map((entry) => ({ ...entry, use: instructions.has(entry.name) ? "instructions" : "about" }));
  }

  private texts(entries: readonly ApplierContextEntry[]): ProfileTexts {
    const documents = entries.filter(isText);
    const template = (part: ApplierPart) => {
      const { name, source } = this.template(part);
      return { source, isOwn: name !== null };
    };
    return {
      facts: this.store.facts(),
      about: documents.filter(({ use }) => use === "about"),
      instructions: documents.filter(({ use }) => use === "instructions"),
      templates: { resume: template("resume"), cover_letter: template("cover_letter") },
    };
  }

  /** The profile a run may use, or why there is none. */
  private profileFor(posting: Posting, kind: RunKind): ProfileTexts {
    const entries = this.entries();
    if (entries.some((entry) => "error" in entry)) throw new ContextError("context_invalid");
    const texts = this.texts(entries);
    if (!texts.about.some(({ text }) => text.trim() !== ""))
      throw new ContextError("empty_context");
    if (
      kind === "prepare" &&
      PARTS.some((part) => {
        const code = this.template(part).error?.code;
        return code === "tex" || code === "timeout" || code === "limit";
      })
    )
      throw new ContextError("template_broken");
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
    return first === undefined ? null : this.usual(first);
  }

  private usual(group: ChatProviderModelsDto): ChatModelChoice {
    const usual = { provider: group.provider, model: group.default_model };
    const withEffort = { ...usual, effort: group.default_effort };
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

  /**
   * Adds a role from its link. It goes on when the owner leaves the page: a link that cannot be
   * read, also because Holt is stopping, is added without its text and never lost.
   */
  async addLink(
    input: { link: string; date: string; allow_duplicate: boolean },
    peer: string,
  ): Promise<ApplierLinkResponse | { duplicate: ApplierDuplicate } | "links_busy"> {
    const empty = { company: "", role: "", posting: "", location: "" };
    const { allow_duplicate: isAllowed, ...given } = input;
    const duplicateOf = (found: typeof empty): ApplierDuplicate | undefined =>
      isAllowed ? undefined : this.store.duplicateOf({ ...given, ...found });
    const known = duplicateOf(empty);
    if (known !== undefined) return { duplicate: known };
    if (this.closed || this.reading + this.nextLink.length >= APPLIER_LINKS) return "links_busy";

    const task = (async (): Promise<ApplierLinkResponse | { duplicate: ApplierDuplicate }> => {
      const result = await this.readLink(input.link);
      const found = result.ok ? result : empty;
      this.audit("link.read", "", peer, result.ok ? "ok" : "error", {
        ...(result.ok
          ? { from: result.from, posting_bytes: Buffer.byteLength(result.posting) }
          : { reason: result.problem }),
      });
      const { company, role, posting, location } = found;
      const same = duplicateOf({ company, role, posting, location });
      if (same !== undefined) return { duplicate: same };
      const id = this.store.create({ ...given, company, role, posting, location });
      this.audit("application.create", id, peer, "ok", {
        posting_bytes: Buffer.byteLength(posting),
      });
      const application = this.get(id);
      if (application === undefined) throw new Error("the role is gone");
      const problem: ApplierLinkProblem | null = result.ok ? null : result.problem;
      return { application, problem };
    })();
    const job: Promise<void> = task.then(
      () => undefined,
      () => undefined,
    );
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job));
    return await task;
  }

  /** Removes a role and stops any active run for it. */
  remove(id: string, peer: string): boolean {
    const existing = this.store.role(id);
    if (existing === undefined) return false;
    this.stop(id, "prepare", peer);
    this.stop(id, "question", peer);
    const removed = this.store.remove(id);
    if (removed) this.audit("application.delete", id, peer);
    return removed;
  }

  private async readLink(link: string) {
    if (this.reading < APPLIER_LINKS_PARALLEL) this.reading += 1;
    // The link that ends hands over its place.
    else await new Promise<void>((resolve) => this.nextLink.push(resolve));
    try {
      return await readPosting(link, this.options.readPage, this.closing.signal);
    } finally {
      const next = this.nextLink.shift();
      if (next === undefined) this.reading -= 1;
      else next();
    }
  }

  get(id: string): ApplierApplication | undefined {
    const found = this.store.summary(id);
    const role = this.store.role(id);
    if (found === undefined || role === undefined) return undefined;
    const summary = this.withHeld(found);
    const { epoch, names, baseTexts } = this.profileVocab();
    const versions = this.store.versions(id);
    const postingHash =
      versions.length > 0
        ? createHash("sha256").update(role.posting, "utf8").digest("hex").slice(0, 16)
        : "";
    let known: ReturnType<typeof vocabulary> | undefined;
    let posting: ReturnType<typeof vocabulary> | undefined;
    return {
      ...summary,
      posting: role.posting,
      versions: versions.map(({ source_documents, ...version }) => {
        const cacheKey = `${epoch}\0${id}\0${version.version}\0${role.company}\0${role.role}\0${postingHash}`;
        let flags = this.claimFlagsCache.get(cacheKey);
        if (flags === undefined) {
          known ??= vocabulary([...baseTexts, role.company, role.role]);
          posting ??= vocabulary([role.posting]);
          flags = flagClaims(version, known, posting);
          if (this.claimFlagsCache.size >= 256) {
            const oldest = this.claimFlagsCache.keys().next();
            if (!oldest.done) this.claimFlagsCache.delete(oldest.value);
          }
          this.claimFlagsCache.set(cacheKey, flags);
        }
        return {
          ...version,
          missing_documents: [
            ...new Set(
              version.choices
                .map(({ document }) => document)
                .filter((name) => !source_documents.includes(name) || !names.has(name)),
            ),
          ],
          flags,
        };
      }),
      fit: this.store.fit(id),
      messages: this.store.messages(id),
      question_run: this.store.latestRun(id, "question"),
    };
  }

  /** Marks the run of a role that waits for room in a subscription. */
  private withHeld<T extends ApplierApplicationSummary>(role: T): T {
    const run = role.latest_run;
    const job = run === null ? undefined : this.live.get(run.id);
    if (
      run === null ||
      job === undefined ||
      !job.bulk ||
      !this.waiting.includes(job) ||
      this.options.quota?.heldUntil("applier") === undefined
    )
      return role;
    return { ...role, latest_run: { ...run, held: true } };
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

  /** Saves the owner's edit of a LaTeX document without making a PDF. */
  edit(id: string, edit: ApplierEdit, peer: string): boolean {
    if (this.store.document(id, edit.version, edit.part)?.format !== "latex") return false;
    this.saveEdit(id, { ...edit, source: withLineFeeds(edit.source) }, peer);
    return true;
  }

  private saveEdit(id: string, edit: ApplierEdit, peer: string, result?: LatexResult): number {
    const version = this.store.saveEdit(id, edit, result);
    this.audit("version.save", id, peer, "ok", {
      version,
      part: edit.part,
      bytes: Buffer.byteLength(edit.source),
      pages: result?.ok ? result.pages : null,
    });
    return version;
  }

  /**
   * Makes the PDF of the owner's text. A changed text becomes a new version, an unchanged one
   * gives its version the PDF it lacks, and a failure stores nothing. Undefined: no such text.
   */
  async compile(
    id: string,
    edit: ApplierEdit,
    peer: string,
    signal: AbortSignal,
  ): Promise<ApplierCompileResponse | undefined> {
    const { version, part } = edit;
    const base = this.store.document(id, version, part);
    if (base?.format !== "latex") return undefined;
    const source = withLineFeeds(edit.source);
    const isChanged = source !== base.text;
    let saved = version;
    if (isChanged || this.store.pdf(id, version, part) === undefined) {
      const result = await this.makePdf(id, source, signal);
      signal.throwIfAborted();
      if (!result.ok) return result;
      if (isChanged) saved = this.saveEdit(id, { version, part, source }, peer, result);
      else {
        this.store.savePdf(id, version, part, result);
        this.audit("version.pdf", id, peer, "ok", { version, part, pages: result.pages });
      }
    }
    const application = this.get(id);
    return application === undefined ? undefined : { ok: true, version: saved, application };
  }

  document(id: string, version: number, part: ApplierPart) {
    return this.store.document(id, version, part);
  }

  /** The words of a document, as "Compare versions" shows them. */
  words(id: string, version: number, part: ApplierPart): string | undefined {
    const document = this.store.document(id, version, part);
    if (document?.format !== "latex") return document?.text;
    // A dash at the start of a line would read as part of a comparison.
    return latexText(document.text).replace(/^- /gm, "• ");
  }

  pdf(id: string, version: number, part: ApplierPart): Buffer | undefined {
    return this.store.pdf(id, version, part);
  }

  // Highlighted lines, and the edits suggested for them.

  /** The lines a passage of a PDF comes from. Undefined: no such PDF. */
  lines(
    id: string,
    version: number,
    part: ApplierPart,
    place: ApplierLinesRequest,
  ): ApplierLines | "no_lines" | undefined {
    const document = this.store.document(id, version, part);
    const synctex = this.store.synctex(id, version, part);
    if (document?.format !== "latex" || this.store.pdf(id, version, part) === undefined) {
      return undefined;
    }
    return (synctex && linesOf(synctex, document.text, place)) ?? "no_lines";
  }

  /** What a question is about, with the lines as Holt has them and not as the page sent them. */
  private highlight(id: string, selection: ApplierSelection | null): Highlight | undefined {
    if (selection === null) return undefined;
    if (selection.kind === "posting") return selection;
    const document = this.store.document(id, selection.version, selection.part);
    if (document?.format !== "latex") return undefined;
    const lines = linesText(document.text, selection);
    return lines === undefined ? undefined : { ...selection, source: document.text, lines };
  }

  /**
   * Accepts a suggested edit: its lines, in the newest version, become the suggested ones. The
   * request holds no text, so nothing but what the owner was shown can be saved, and the edit is
   * checked again here against the text it goes into. A failed compile saves nothing.
   */
  async accept(
    id: string,
    messageId: number,
    peer: string,
    signal: AbortSignal,
  ): Promise<ApplierCompileResponse | AcceptError> {
    const suggestion = this.store.suggestion(id, messageId);
    const version = this.store.summary(id)?.latest_version ?? undefined;
    if (suggestion === undefined || version === undefined) return "not_found";
    if (suggestion.state !== "open") return "suggestion_answered";
    if (this.compiling.has(id)) return "busy";
    const { part, before, after } = suggestion;
    const newest = this.store.document(id, version, part);
    if (newest?.format !== "latex") return "lines_changed";
    // Another accepted edit or one of the owner's may have moved the lines, or changed them.
    // If this part is unchanged since `suggestion.version` (e.g. only the other part changed),
    // use the original line span directly instead of requiring unique text match.
    const original =
      version === suggestion.version
        ? undefined
        : this.store.document(id, suggestion.version, part);
    const lines =
      version === suggestion.version || original?.text === newest.text
        ? suggestion
        : findLines(newest.text, before);
    if (lines === undefined) return "lines_changed";
    const edited = replaceLines(newest.text, lines, after);
    if (!edited.ok) return "edit_refused";
    const result = await this.makePdf(id, edited.source, signal);
    signal.throwIfAborted();
    // Without a compiler the owner can still accept, and compile later.
    if (!result.ok && result.error.code !== "unavailable") return result;
    const edit = { version, part, source: edited.source };
    const saved = this.store.acceptSuggestion(id, messageId, edit, result);
    if (saved === undefined) return "lines_changed";
    this.audit("suggestion.accept", id, peer, "ok", {
      version: saved,
      part,
      bytes: Buffer.byteLength(edited.source),
      pages: result.ok ? result.pages : null,
    });
    const application = this.get(id);
    return application === undefined ? "not_found" : { ok: true, version: saved, application };
  }

  reject(id: string, messageId: number, peer: string): AcceptError | undefined {
    if (this.store.suggestion(id, messageId) === undefined) return "not_found";
    if (!this.store.rejectSuggestion(messageId)) return "suggestion_answered";
    this.audit("suggestion.reject", id, peer);
    return undefined;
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
      const error = this.start("prepare", id, choice, false, peer, { bulk: true });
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
    selection?: ApplierSelection,
  ): StartError | undefined {
    const messages = this.store.messages(id);
    if (text === undefined && messages.at(-1)?.author !== "owner") return "not_found";
    if (selection !== undefined && this.highlight(id, selection) === undefined) {
      return "invalid_selection";
    }
    const onStart = () => {
      if (text !== undefined) this.store.addMessage(id, "owner", text, selection);
    };
    return this.start("question", id, choice, false, peer, { onStart });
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
        if (!this.waiting.some(({ bulk }) => bulk)) this.options.quota?.forget("applier");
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
    { onStart, bulk = false }: { onStart?: () => void; bulk?: boolean } = {},
  ): StartError | undefined {
    const role = this.store.role(id);
    if (role === undefined) return "not_found";
    if (role.posting === "") return "needs_posting";
    if (this.closed || !this.offers(choice)) return "provider_unavailable";
    try {
      this.profileFor(role, kind);
    } catch (error) {
      if (error instanceof ContextError) return error.code;
      throw error;
    }
    const runId = this.store.start(id, kind, choice, anyway);
    if (runId === undefined) return "busy";
    onStart?.();
    this.audit("run.start", runId, peer, "ok", {
      application_id: id,
      kind,
      provider: choice.provider,
      model: choice.model,
      effort: choice.effort ?? null,
      anyway,
    });
    const abort = new AbortController();
    const job: Job = { runId, kind, roleId: id, choice, anyway, bulk, peer, abort };
    this.live.set(runId, job);
    // A question is one short call the owner is waiting for, so it does not queue behind roles.
    if (kind === "question") this.launch(job);
    else this.waiting.push(job);
    this.pump();
    return undefined;
  }

  private pump(): void {
    while (!this.closed && this.preparing < APPLIER_PARALLEL) {
      const job = this.nextJob();
      if (job === undefined) return;
      this.preparing += 1;
      this.launch(job, () => {
        this.preparing -= 1;
        this.pump();
      });
    }
  }

  /** The first job that may start. One the owner asked for by itself does not wait for room. */
  private nextJob(): Job | undefined {
    let isHeld = false;
    const at = this.waiting.findIndex((job) => {
      if (!job.bulk) return true;
      isHeld ||= !this.pickProvider(job);
      return !isHeld;
    });
    return at < 0 ? undefined : this.waiting.splice(at, 1)[0];
  }

  /** Settles which provider a role of "Prepare all" goes to. False: it has to wait. */
  private pickProvider(job: Job): boolean {
    const { quota, sessions } = this.options;
    if (quota === undefined) return true;
    const provider = quota.route("applier", job.choice.provider, job.runId);
    if (provider === undefined) return false;
    if (provider === job.choice.provider) return true;
    const group = sessions.models().find((entry) => entry.provider === provider);
    if (group === undefined) return false;
    job.choice = this.usual(group);
    this.store.setChoice(job.runId, job.choice);
    return true;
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
      const profile = this.profileFor(role, job.kind);
      if (job.kind === "question") await this.runQuestion(job, role, profile);
      else await this.runPrepare(job, role, profile);
      this.audit("run.finish", job.runId, job.peer);
    } catch (error) {
      let reason: ApplierRunReason = "provider";
      if (error instanceof DocumentRunError) reason = error.reason;
      else if (error instanceof ReplyError) reason = "parse";
      else if (error instanceof LayoutError) reason = "layout";
      else if (error instanceof ContextError) {
        reason =
          error.code === "context_too_large"
            ? "too_large"
            : error.code === "template_broken"
              ? "template_broken"
              : "context";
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
    const draft = await writeDocuments(
      posting,
      profile,
      { requirements },
      (input, isCorrection) => this.call(job, isCorrection ? "repair" : "draft", input),
      (source) => {
        this.store.step(runId, "pdf");
        return this.options.latex.compile(source, { synctex: true, signal: job.abort.signal });
      },
    );
    if (job.abort.signal.aborted) throw new DocumentRunError("interrupted");
    this.store.finish(
      runId,
      job.roleId,
      draft,
      profile.about.map(({ name }) => name),
    );
  }

  private async runQuestion(job: Job, role: Posting, profile: ProfileTexts): Promise<void> {
    const prepared = this.get(job.roleId);
    if (prepared === undefined) throw new Error("the role is gone");
    const asked = prepared.messages.at(-1);
    const highlight = this.highlight(job.roleId, asked?.selection ?? null);
    const about =
      highlight?.kind === "document"
        ? prepared.versions.find(({ version }) => version === highlight.version)
        : prepared.versions[0];
    const reply = await this.call(
      job,
      null,
      questionInput(
        role,
        profile,
        { check: prepared.latest_run?.check ?? null, fit: prepared.fit, version: about },
        prepared.messages,
        highlight,
      ),
    );
    const { answer, replacement } = parseAnswer(reply, highlight);
    let suggestion: NewSuggestion | undefined;
    if (highlight?.kind === "document" && replacement !== undefined) {
      const { version, part, start, end, source, lines } = highlight;
      const edited = replaceLines(source, { start, end }, replacement);
      const after = edited.ok ? edited.after : replacement;
      // An edit that changes nothing is none.
      if (after !== lines) {
        const state = edited.ok ? "open" : "refused";
        suggestion = { version, part, start, end, after, state };
      }
    }
    this.store.answer(job.runId, job.roleId, answer, suggestion);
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
