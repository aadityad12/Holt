import { randomUUID } from "node:crypto";
import type {
  ApplierRunReason,
  ApplierApplication,
  ApplierCreate,
  ApplierDraft,
  ApplierIndex,
  ApplierRun,
  ApplierStatus,
  ApplierVersion,
} from "@holt/shared";
import type { Db } from "../db.js";

type ApplicationRow = ApplierCreate & { id: string; status: ApplierStatus };
type VersionRow = Omit<ApplierVersion, "choices" | "missing_documents"> & {
  choices: string;
  source_documents: string;
};

function versionOf(row: VersionRow, library: ReadonlySet<string>): ApplierVersion {
  const choices = JSON.parse(row.choices) as ApplierDraft["choices"];
  const snapshot = new Set(JSON.parse(row.source_documents) as string[]);
  const missing = choices
    .map(({ document }) => document)
    .filter((name) => !snapshot.has(name) || !library.has(name));
  return {
    version: row.version,
    created_at: row.created_at,
    source: row.source,
    resume: row.resume,
    cover_letter: row.cover_letter,
    choices,
    missing_documents: [...new Set(missing)],
  };
}

export class ApplierStore {
  constructor(private readonly db: Db) {}

  interruptRuns(): void {
    this.db
      .prepare(
        "UPDATE applier_runs SET state = 'interrupted', reason = 'interrupted' WHERE state = 'running'",
      )
      .run();
  }

  list(): ApplierIndex["applications"] {
    return this.db
      .prepare(
        "SELECT id, company, role, date, status FROM applier_applications ORDER BY date DESC, rowid DESC",
      )
      .all() as ApplierIndex["applications"];
  }

  create(input: ApplierCreate): ApplicationRow {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO applier_applications (id, company, role, date, status, posting) VALUES (?, ?, ?, ?, 'drafting', ?)",
      )
      .run(id, input.company, input.role, input.date, input.posting);
    return { ...input, id, status: "drafting" };
  }

  application(id: string): ApplicationRow | undefined {
    return this.db.prepare("SELECT * FROM applier_applications WHERE id = ?").get(id) as
      ApplicationRow | undefined;
  }

  detail(application: ApplicationRow, names: readonly string[]): ApplierApplication {
    const rows = this.db
      .prepare("SELECT * FROM applier_versions WHERE application_id = ? ORDER BY version DESC")
      .all(application.id) as VersionRow[];
    const latest = this.db
      .prepare(
        "SELECT id, state, provider, reason FROM applier_runs WHERE application_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(application.id) as ApplierRun | undefined;
    const library = new Set(names);
    return {
      ...application,
      versions: rows.map((row) => versionOf(row, library)),
      latest_run: latest ?? null,
    };
  }

  status(id: string, status: ApplierStatus): boolean {
    return (
      this.db.prepare("UPDATE applier_applications SET status = ? WHERE id = ?").run(status, id)
        .changes > 0
    );
  }

  start(id: string, run: ApplierRun): boolean {
    return (
      this.db
        .prepare(
          "INSERT INTO applier_runs (id, application_id, provider, state, started_at) VALUES (?, ?, ?, 'running', ?) ON CONFLICT DO NOTHING",
        )
        .run(run.id, id, run.provider, new Date().toISOString()).changes > 0
    );
  }

  /** Ends a run without a version: a shutdown is `interrupted`, anything else `failed`. */
  fail(runId: string, reason: ApplierRunReason): void {
    this.db
      .prepare("UPDATE applier_runs SET state = ?, reason = ? WHERE id = ? AND state = 'running'")
      .run(reason === "interrupted" ? "interrupted" : "failed", reason, runId);
  }

  save(id: string, draft: ApplierDraft, names: readonly string[], runId?: string): number {
    return this.db
      .transaction(() => {
        if (runId !== undefined) {
          const completed = this.db
            .prepare(
              "UPDATE applier_runs SET state = 'completed' WHERE id = ? AND application_id = ? AND state = 'running'",
            )
            .run(runId, id);
          if (completed.changes !== 1) throw new Error("draft run has ended");
        }
        const row = this.db
          .prepare(
            "INSERT INTO applier_versions (application_id, version, created_at, source, run_id, resume, cover_letter, choices, source_documents) " +
              "SELECT ?, COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?, ?, ?, ? FROM applier_versions WHERE application_id = ? RETURNING version",
          )
          .get(
            id,
            new Date().toISOString(),
            runId === undefined ? "owner" : "agent",
            runId ?? null,
            draft.resume,
            draft.cover_letter,
            JSON.stringify(draft.choices),
            JSON.stringify(names),
            id,
          ) as { version: number };
        return row.version;
      })
      .immediate();
  }

  exportText(id: string, version: number, part: "resume" | "cover_letter"): string | undefined {
    const row = this.db
      .prepare(
        "SELECT resume, cover_letter FROM applier_versions WHERE application_id = ? AND version = ?",
      )
      .get(id, version) as Pick<ApplierDraft, "resume" | "cover_letter"> | undefined;
    return row?.[part];
  }
}
