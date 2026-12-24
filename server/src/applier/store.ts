import { randomUUID } from "node:crypto";
import {
  APPLIER_COLUMNS,
  type ApplierApplicationSummary,
  type ApplierCheck,
  type ApplierColumn,
  type ApplierCreate,
  type ApplierDraft,
  type ApplierDuplicate,
  type ApplierEdit,
  type ApplierFacts,
  type ApplierFit,
  type ApplierFormat,
  type ApplierMessage,
  type ApplierPart,
  type ApplierPdf,
  type ApplierRequirement,
  type ApplierRun,
  type ApplierRunReason,
  type ApplierStatus,
  type ApplierUpdate,
  type ApplierVersion,
  type ChatModelChoice,
} from "@holt/shared";
import type { Db } from "../db.js";
import type { FinishedDraft } from "./drafts.js";
import type { LatexResult } from "./latex/compiler.js";
import { plain } from "./quotes.js";

export type RunKind = "prepare" | "question";
type Role = Omit<
  ApplierApplicationSummary,
  "cells" | "score" | "sent" | "latest_version" | "latest_run"
> & {
  posting: string;
};
type RunRow = Omit<ApplierRun, "check"> & { check_result: string | null };
type RoleRow = Role & {
  score: number | null;
  sent: number | null;
  sent_version: number | null;
  sent_on: string;
  recorded_at: string;
  latest_version: number | null;
  latest_run: string | null;
};
/** A version as it is stored: what needs the profile to say is added by the service. */
export type StoredVersion = Omit<ApplierVersion, "missing_documents" | "flags"> & {
  source_documents: string[];
};

export interface StoredTemplate extends ApplierPdf {
  name: string;
  source: string;
}
type PdfRow = { pages: number | null; error: string | null };

/** The stages in which Prepare moves the role; in any other the owner's stage stays. */
const HOLT_STAGES = "('queued', 'ready', 'dealbreaker')";
const ACTIVE = "state IN ('queued', 'running')";
const RUN = "id, state, step, provider, model, effort, reason, check_result";
const ROLE =
  "a.id, a.company, a.role, a.link, a.date, a.status, a.source, a.deadline, a.location, a.score_override";
const SUMMARY = `
  SELECT ${ROLE},
    (SELECT f.score FROM applier_fit f WHERE f.application_id = a.id ORDER BY f.rowid DESC LIMIT 1) AS score,
    s.application_id IS NOT NULL AS sent, s.version AS sent_version, s.sent_on, s.recorded_at,
    (SELECT MAX(v.version) FROM applier_versions v WHERE v.application_id = a.id) AS latest_version,
    (SELECT r.id FROM applier_runs r WHERE r.application_id = a.id AND r.kind = 'prepare'
      ORDER BY r.rowid DESC LIMIT 1) AS latest_run
  FROM applier_applications a LEFT JOIN applier_sent s ON s.application_id = a.id`;

const now = () => new Date().toISOString();

function runOf({ check_result, ...row }: RunRow): ApplierRun {
  return {
    ...row,
    check: check_result === null ? null : (JSON.parse(check_result) as ApplierCheck),
  };
}

const NO_PDF: ApplierPdf = { pages: null, error: null };
const pdfOf = ({ pages, error }: PdfRow): ApplierPdf => ({
  pages,
  error: error === null ? null : (JSON.parse(error) as ApplierPdf["error"]),
});
/** What a compile gives, as columns. */
const pdfColumns = (result: LatexResult) =>
  result.ok
    ? { pdf: result.pdf, pages: result.pages, synctex: result.synctex, error: null }
    : { pdf: null, pages: null, synctex: null, error: JSON.stringify(result.error) };

/** A link without what only says where it was clicked, so that the same job reads the same. */
function sameLink(link: string): string {
  const url = new URL(link);
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_|ref$|src$|source$|gh_src$|lever-source)/i.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return `${url.host.replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

export class ApplierStore {
  constructor(private readonly db: Db) {}

  /** Ends every run of an earlier start and takes its role out of `preparing`. */
  interruptRuns(): void {
    this.db.transaction(() => {
      const ids = this.db.prepare(`SELECT id FROM applier_runs WHERE ${ACTIVE}`).pluck().all();
      for (const id of ids as string[]) this.fail(id, "interrupted");
      this.db
        .prepare(
          "UPDATE applier_applications SET status = CASE WHEN EXISTS (SELECT 1 FROM applier_versions v " +
            "WHERE v.application_id = applier_applications.id) THEN 'ready' ELSE 'queued' END " +
            "WHERE status = 'preparing'",
        )
        .run();
    })();
  }

  // Roles.

  list(): ApplierApplicationSummary[] {
    const rows = this.db
      .prepare(`${SUMMARY} ORDER BY a.date DESC, a.rowid DESC`)
      .all() as RoleRow[];
    return this.summaries(rows);
  }

  summary(id: string): ApplierApplicationSummary | undefined {
    const row = this.db.prepare(`${SUMMARY} WHERE a.id = ?`).get(id) as RoleRow | undefined;
    return row === undefined ? undefined : this.summaries([row])[0];
  }

  private summaries(rows: readonly RoleRow[]): ApplierApplicationSummary[] {
    const run = this.db.prepare(`SELECT ${RUN} FROM applier_runs WHERE id = ?`);
    const cells = this.db.prepare(
      "SELECT column_id, value FROM applier_cells WHERE application_id = ?",
    );
    return rows.map(({ sent, sent_version, sent_on, recorded_at, latest_run, ...row }) => ({
      ...row,
      cells: Object.fromEntries(
        (cells.all(row.id) as { column_id: string; value: string }[]).map((cell) => [
          cell.column_id,
          cell.value,
        ]),
      ),
      sent: sent === 1 ? { version: sent_version, date: sent_on, recorded_at } : null,
      latest_run: latest_run === null ? null : runOf(run.get(latest_run) as RunRow),
    }));
  }

  role(id: string): Role | undefined {
    return this.db
      .prepare(`SELECT ${ROLE}, a.posting FROM applier_applications a WHERE a.id = ?`)
      .get(id) as Role | undefined;
  }

  /** A role that looks the same: the same link, the same posting, or the same job title there. */
  duplicateOf(input: ApplierCreate): ApplierDuplicate | undefined {
    const link = input.link === null ? undefined : sameLink(input.link);
    const posting = plain(input.posting);
    const title = input.company === "" || input.role === "" ? undefined : titleOf(input);
    const rows = this.db
      .prepare(
        "SELECT id, company, role, status, link, posting FROM applier_applications ORDER BY rowid DESC",
      )
      .iterate() as IterableIterator<ApplierDuplicate & { link: string | null; posting: string }>;
    for (const { link: other, posting: text, ...row } of rows) {
      if (
        (link !== undefined && other !== null && sameLink(other) === link) ||
        (title !== undefined && titleOf(row) === title) ||
        plain(text) === posting
      ) {
        return row;
      }
    }
    return undefined;
  }

  create(input: ApplierCreate): string {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO applier_applications (id, company, role, date, status, posting, link) " +
          "VALUES (?, ?, ?, ?, 'queued', ?, ?)",
      )
      .run(id, input.company, input.role, input.date, input.posting, input.link);
    return id;
  }

  /** Changes one role. A first move to Applied records what was sent, once and for good. */
  update(id: string, { status, sent, cells, ...fields }: ApplierUpdate): void {
    this.db.transaction(() => {
      for (const [column, value] of Object.entries({ ...fields, status })) {
        // The names come from the request schema's own keys, never from the request.
        if (value !== undefined) {
          this.db
            .prepare(`UPDATE applier_applications SET ${column} = ? WHERE id = ?`)
            .run(value, id);
        }
      }
      if (sent !== undefined) {
        this.db
          .prepare(
            "INSERT INTO applier_sent (application_id, version, sent_on, recorded_at) VALUES (?, ?, ?, ?)",
          )
          .run(id, sent.version, sent.date, now());
      }
      for (const [column, value] of Object.entries(cells ?? {})) {
        this.db
          .prepare(
            value === ""
              ? "DELETE FROM applier_cells WHERE application_id = ? AND column_id = ? AND ? = ''"
              : "INSERT INTO applier_cells (application_id, column_id, value) VALUES (?, ?, ?) " +
                  "ON CONFLICT DO UPDATE SET value = excluded.value",
          )
          .run(id, column, value);
      }
    })();
  }

  // Columns.

  columns(): ApplierColumn[] {
    const rows = this.db
      .prepare(
        "SELECT id, label, position IS NOT NULL AS shown FROM applier_columns ORDER BY position IS NULL, position, rowid",
      )
      .all() as (Omit<ApplierColumn, "shown"> & { shown: number })[];
    return rows.map((row) => ({ ...row, shown: row.shown === 1 }));
  }

  addColumn(label: string): string {
    const id = `text-${randomUUID()}`;
    this.db
      .prepare(
        "INSERT INTO applier_columns (id, label, position) SELECT ?, ?, COALESCE(MAX(position), -1) + 1 FROM applier_columns",
      )
      .run(id, label);
    return id;
  }

  showColumns(ids: readonly string[]): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE applier_columns SET position = NULL").run();
      const place = this.db.prepare("UPDATE applier_columns SET position = ? WHERE id = ?");
      ids.forEach((id, position) => place.run(position, id));
    })();
  }

  /** Deletes one of the owner's own columns with its text. Holt's own columns only hide. */
  removeColumn(id: string): boolean {
    if ((APPLIER_COLUMNS as readonly string[]).includes(id)) return false;
    return this.db.prepare("DELETE FROM applier_columns WHERE id = ?").run(id).changes > 0;
  }

  // The model choice and the profile's exact facts.

  choice(): ChatModelChoice | undefined {
    return this.db
      .prepare("SELECT provider, model, effort FROM applier_choice WHERE id = 1")
      .get() as ChatModelChoice | undefined;
  }

  saveChoice(choice: ChatModelChoice): void {
    this.db
      .prepare(
        "INSERT INTO applier_choice (id, provider, model, effort) VALUES (1, ?, ?, ?) ON CONFLICT DO UPDATE " +
          "SET provider = excluded.provider, model = excluded.model, effort = excluded.effort",
      )
      .run(choice.provider, choice.model, choice.effort ?? null);
  }

  facts(): ApplierFacts {
    return (
      (this.db
        .prepare("SELECT work_authorization, degree, graduation FROM applier_profile WHERE id = 1")
        .get() as ApplierFacts | undefined) ?? {
        work_authorization: "",
        degree: "",
        graduation: "",
      }
    );
  }

  saveFacts(facts: ApplierFacts): void {
    this.db
      .prepare(
        "INSERT INTO applier_profile (id, work_authorization, degree, graduation) VALUES (1, ?, ?, ?) " +
          "ON CONFLICT DO UPDATE SET work_authorization = excluded.work_authorization, " +
          "degree = excluded.degree, graduation = excluded.graduation",
      )
      .run(facts.work_authorization, facts.degree, facts.graduation);
  }

  instructionFiles(): ReadonlySet<string> {
    return new Set(
      this.db.prepare("SELECT name FROM applier_instruction_files").pluck().all() as string[],
    );
  }

  setInstructionFile(name: string, isInstructions: boolean): void {
    this.db
      .prepare(
        isInstructions
          ? "INSERT INTO applier_instruction_files (name) VALUES (?) ON CONFLICT DO NOTHING"
          : "DELETE FROM applier_instruction_files WHERE name = ?",
      )
      .run(name);
  }

  // The owner's templates.

  template(part: ApplierPart): StoredTemplate | undefined {
    const row = this.db
      .prepare("SELECT name, source, pages, error FROM applier_templates WHERE part = ?")
      .get(part) as (PdfRow & { name: string; source: string }) | undefined;
    return row === undefined ? undefined : { ...row, ...pdfOf(row) };
  }

  templatePdf(part: ApplierPart): Buffer | undefined {
    return (this.db.prepare("SELECT pdf FROM applier_templates WHERE part = ?").pluck().get(part) ??
      undefined) as Buffer | undefined;
  }

  /** A source that does not compile keeps the PDF of the last one that did. */
  saveTemplate(part: ApplierPart, name: string, source: string, result: LatexResult): void {
    const { pdf, pages, error } = pdfColumns(result);
    this.db
      .prepare(
        "INSERT INTO applier_templates (part, name, source, saved_at, pdf, pages, error) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET name = excluded.name, " +
          "source = excluded.source, saved_at = excluded.saved_at, pdf = COALESCE(excluded.pdf, pdf), " +
          "pages = COALESCE(excluded.pages, pages), error = excluded.error",
      )
      .run(part, name, source, now(), pdf, pages, error);
  }

  removeTemplate(part: ApplierPart): boolean {
    return this.db.prepare("DELETE FROM applier_templates WHERE part = ?").run(part).changes > 0;
  }

  // Runs.

  /** Queues a run, or answers undefined when one of its kind is already under way. */
  start(id: string, kind: RunKind, choice: ChatModelChoice, anyway: boolean): string | undefined {
    return this.db.transaction(() => {
      const runId = randomUUID();
      const added = this.db
        .prepare(
          "INSERT INTO applier_runs (id, application_id, kind, provider, model, effort, anyway, state, " +
            "previous_status, created_at) SELECT ?, id, ?, ?, ?, ?, ?, 'queued', status, ? " +
            "FROM applier_applications WHERE id = ? ON CONFLICT DO NOTHING",
        )
        .run(
          runId,
          kind,
          choice.provider,
          choice.model,
          choice.effort ?? null,
          anyway ? 1 : 0,
          now(),
          id,
        );
      if (added.changes === 0) return undefined;
      if (kind === "prepare") {
        this.db
          .prepare(
            `UPDATE applier_applications SET status = 'preparing' WHERE id = ? AND status IN ${HOLT_STAGES}`,
          )
          .run(id);
      }
      return runId;
    })();
  }

  activeRun(id: string, kind: RunKind): string | undefined {
    return this.db
      .prepare(`SELECT id FROM applier_runs WHERE application_id = ? AND kind = ? AND ${ACTIVE}`)
      .pluck()
      .get(id, kind) as string | undefined;
  }

  latestRun(id: string, kind: RunKind): ApplierRun | null {
    const row = this.db
      .prepare(
        `SELECT ${RUN} FROM applier_runs WHERE application_id = ? AND kind = ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(id, kind) as RunRow | undefined;
    return row === undefined ? null : runOf(row);
  }

  /** Marks a run as running. Its start is the first call, however many follow. */
  begin(runId: string): void {
    this.active(
      runId,
      this.db
        .prepare(
          `UPDATE applier_runs SET state = 'running', started_at = COALESCE(started_at, ?) WHERE id = ? AND ${ACTIVE}`,
        )
        .run(now(), runId).changes,
    );
  }

  step(runId: string, step: NonNullable<ApplierRun["step"]>): void {
    this.active(
      runId,
      this.db
        .prepare("UPDATE applier_runs SET step = ? WHERE id = ? AND state = 'running'")
        .run(step, runId).changes,
    );
  }

  /** Saves the verdicts, and names a role the owner left unnamed. */
  saveCheck(runId: string, check: ApplierCheck, names: { company: string; role: string }): void {
    this.db.transaction(() => {
      this.active(
        runId,
        this.db
          .prepare("UPDATE applier_runs SET check_result = ? WHERE id = ? AND state = 'running'")
          .run(JSON.stringify(check), runId).changes,
      );
      for (const column of ["company", "role"] as const) {
        this.db
          .prepare(
            `UPDATE applier_applications SET ${column} = ? WHERE ${column} = '' ` +
              "AND id = (SELECT application_id FROM applier_runs WHERE id = ?)",
          )
          .run(names[column], runId);
      }
    })();
  }

  saveFit(runId: string, score: number | null, requirements: readonly ApplierRequirement[]): void {
    this.active(
      runId,
      this.db
        .prepare(
          "INSERT INTO applier_fit (run_id, application_id, score, requirements, created_at) " +
            "SELECT id, application_id, ?, ?, ? FROM applier_runs WHERE id = ? AND state = 'running'",
        )
        .run(score, JSON.stringify(requirements), now(), runId).changes,
    );
  }

  /** Ends a run that did all it had to, and moves the role on if Holt still holds its stage. */
  complete(runId: string, stage?: "ready" | "dealbreaker"): void {
    this.db.transaction(() => {
      this.active(
        runId,
        this.db
          .prepare(
            "UPDATE applier_runs SET state = 'completed', step = NULL, ended_at = ? WHERE id = ? AND state = 'running'",
          )
          .run(now(), runId).changes,
      );
      if (stage !== undefined) this.leavePreparing(runId, stage);
    })();
  }

  /** Ends a run without its result and puts the role back. Does nothing to a run that has ended. */
  fail(runId: string, reason: ApplierRunReason): boolean {
    return this.db.transaction(() => {
      const state = reason === "interrupted" || reason === "stopped" ? reason : "failed";
      const ended = this.db
        .prepare(
          `UPDATE applier_runs SET state = ?, reason = ?, step = NULL, ended_at = ? WHERE id = ? AND ${ACTIVE}`,
        )
        .run(state, reason, now(), runId);
      if (ended.changes > 0) this.leavePreparing(runId);
      return ended.changes > 0;
    })();
  }

  private leavePreparing(runId: string, stage?: ApplierStatus): void {
    this.db
      .prepare(
        "UPDATE applier_applications SET status = COALESCE(?, r.previous_status, 'queued') FROM applier_runs r " +
          "WHERE r.id = ? AND r.kind = 'prepare' AND applier_applications.id = r.application_id " +
          "AND applier_applications.status = 'preparing'",
      )
      .run(stage ?? null, runId);
  }

  private active(runId: string, changes: number): void {
    if (changes !== 1) throw new Error(`run ${runId} has ended`);
  }

  // Scores and versions.

  fit(id: string): ApplierFit | null {
    const row = this.db
      .prepare(
        "SELECT score, requirements, created_at FROM applier_fit WHERE application_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(id) as (Omit<ApplierFit, "requirements"> & { requirements: string }) | undefined;
    return row === undefined
      ? null
      : { ...row, requirements: JSON.parse(row.requirements) as ApplierRequirement[] };
  }

  versions(id: string): StoredVersion[] {
    const rows = this.db
      .prepare(
        "SELECT v.version, v.format, v.created_at, v.source, r.model, v.resume, v.cover_letter, v.choices, " +
          "v.source_documents FROM applier_versions v LEFT JOIN applier_runs r ON r.id = v.run_id " +
          "WHERE v.application_id = ? ORDER BY v.version DESC",
      )
      .all(id) as (Omit<StoredVersion, "choices" | "source_documents" | "pdfs"> & {
      choices: string;
      source_documents: string;
    })[];
    const pdfs = this.db
      .prepare("SELECT version, part, pages, error FROM applier_pdfs WHERE application_id = ?")
      .all(id) as (PdfRow & { version: number; part: ApplierPart })[];
    return rows.map((row) => {
      const pdf = (part: ApplierPart) => {
        const found = pdfs.find((entry) => entry.version === row.version && entry.part === part);
        return found === undefined ? NO_PDF : pdfOf(found);
      };
      return {
        ...row,
        pdfs: { resume: pdf("resume"), cover_letter: pdf("cover_letter") },
        choices: JSON.parse(row.choices) as ApplierDraft["choices"],
        source_documents: JSON.parse(row.source_documents) as string[],
      };
    });
  }

  hasVersion(id: string, version: number): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM applier_versions WHERE application_id = ? AND version = ?")
        .get(id, version) !== undefined
    );
  }

  /** Saves the draft with its PDFs and ends its run in one step. */
  finish(
    runId: string,
    id: string,
    { documents, choices }: FinishedDraft,
    names: readonly string[],
  ): void {
    this.db.transaction(() => {
      this.complete(runId, "ready");
      const version = this.db
        .prepare(
          "INSERT INTO applier_versions (application_id, version, created_at, source, run_id, format, resume, " +
            "cover_letter, choices, source_documents) SELECT ?, COALESCE(MAX(version), 0) + 1, ?, 'agent', ?, " +
            "'latex', ?, ?, ?, ? FROM applier_versions WHERE application_id = ? RETURNING version",
        )
        .pluck()
        .get(
          id,
          now(),
          runId,
          documents.resume.source,
          documents.cover_letter.source,
          JSON.stringify(choices),
          JSON.stringify(names),
          id,
        ) as number;
      this.savePdf(id, version, "resume", documents.resume.result);
      this.savePdf(id, version, "cover_letter", documents.cover_letter.result);
    })();
  }

  /**
   * Saves the owner's edit of one document as a new version, with its PDF when there is one.
   * The other document, its PDF and the choices are those of the version it started from.
   */
  saveEdit(id: string, { version, part, source }: ApplierEdit, result?: LatexResult): number {
    const other = part === "resume" ? "cover_letter" : "resume";
    return this.db.transaction(() => {
      const added = this.db
        .prepare(
          `INSERT INTO applier_versions (application_id, version, created_at, source, format, ${part}, ${other}, ` +
            "choices, source_documents) SELECT application_id, (SELECT MAX(version) + 1 FROM applier_versions " +
            `WHERE application_id = v.application_id), ?, 'owner', format, ?, ${other}, choices, source_documents ` +
            "FROM applier_versions v WHERE application_id = ? AND version = ? RETURNING version",
        )
        .pluck()
        .get(now(), source, id, version) as number;
      this.db
        .prepare(
          "INSERT INTO applier_pdfs (application_id, version, part, pdf, pages, synctex, error) " +
            "SELECT application_id, ?, part, pdf, pages, synctex, error FROM applier_pdfs " +
            "WHERE application_id = ? AND version = ? AND part = ?",
        )
        .run(added, id, version, other);
      if (result !== undefined) this.savePdf(id, added, part, result);
      return added;
    })();
  }

  /** Gives a document its PDF, or the reason it has none. A PDF that is there stays. */
  savePdf(id: string, version: number, part: ApplierPart, result: LatexResult): void {
    const { pdf, pages, synctex, error } = pdfColumns(result);
    this.db
      .prepare(
        "INSERT INTO applier_pdfs (application_id, version, part, pdf, pages, synctex, error) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET pdf = excluded.pdf, " +
          "pages = excluded.pages, synctex = excluded.synctex, error = excluded.error WHERE pdf IS NULL",
      )
      .run(id, version, part, pdf, pages, synctex, error);
  }

  document(
    id: string,
    version: number,
    part: ApplierPart,
  ): { text: string; format: ApplierFormat } | undefined {
    return this.db
      .prepare(
        `SELECT ${part} AS text, format FROM applier_versions WHERE application_id = ? AND version = ?`,
      )
      .get(id, version) as { text: string; format: ApplierFormat } | undefined;
  }

  pdf(id: string, version: number, part: ApplierPart): Buffer | undefined {
    return (this.db
      .prepare("SELECT pdf FROM applier_pdfs WHERE application_id = ? AND version = ? AND part = ?")
      .pluck()
      .get(id, version, part) ?? undefined) as Buffer | undefined;
  }

  // Questions.

  messages(id: string): ApplierMessage[] {
    return this.db
      .prepare(
        "SELECT id, author, text, created_at FROM applier_messages WHERE application_id = ? ORDER BY id",
      )
      .all(id) as ApplierMessage[];
  }

  addMessage(id: string, author: ApplierMessage["author"], text: string): void {
    this.db
      .prepare(
        "INSERT INTO applier_messages (application_id, author, text, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(id, author, text, now());
  }

  answer(runId: string, id: string, text: string): void {
    this.db.transaction(() => {
      this.complete(runId);
      this.addMessage(id, "holt", text);
    })();
  }
}

function titleOf({ company, role }: { company: string; role: string }): string {
  return `${plain(company)}\n${plain(role)}`;
}
