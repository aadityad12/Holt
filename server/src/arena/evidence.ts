/**
 * What each run left behind, as one private JSON file per run under `<data_dir>/arena/runs/`.
 * All of it is text an agent wrote or caused, so secrets are taken out before it is written.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ARENA_ID_RE,
  ARENA_MAX_CHECK_OUTPUT_CHARS,
  ARENA_MAX_DIFF_CHARS,
  arenaRunEvidenceSchema,
  type ArenaRunEvidenceDto,
} from "@holt/shared";
import { redactText } from "../redact.js";
import type { ArenaRunResult } from "./runner.js";

export type NewEvidence = NonNullable<ArenaRunResult["evidence"]>;

/** Nothing but the reason, for a run whose agent never began. */
export function errorEvidence(error: string): NewEvidence {
  return {
    diff: "",
    diff_cut: false,
    answer: "",
    steps: [],
    steps_cut: false,
    cases: [],
    check_output: "",
    check_output_cut: false,
    error: error.slice(0, 1_000),
  };
}

export class EvidenceStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "arena", "runs");
  }

  private path(runId: string): string {
    if (!ARENA_ID_RE.test(runId)) throw new Error("bad run id");
    return join(this.dir, `${runId}.json`);
  }

  save(runId: string, evidence: NewEvidence): void {
    // What replaces a secret can be longer than it, so the sizes are applied again.
    const clean = (text: string, max: number) => redactText(text).slice(0, max);
    const file = arenaRunEvidenceSchema.parse({
      ...evidence,
      run_id: runId,
      diff: clean(evidence.diff, ARENA_MAX_DIFF_CHARS),
      answer: clean(evidence.answer, 20_000),
      steps: evidence.steps.map((step) => ({ ...step, text: clean(step.text, 2_000) })),
      cases: evidence.cases.map((one) => ({ ...one, name: clean(one.name, 300) })),
      check_output: clean(evidence.check_output, ARENA_MAX_CHECK_OUTPUT_CHARS),
      error: evidence.error === null ? null : clean(evidence.error, 1_000),
    });
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(this.path(runId), JSON.stringify(file), { mode: 0o600, flag: "wx" });
    } catch (error) {
      this.remove(runId);
      throw error;
    }
  }

  /** Undefined when there is no file, or not one Holt wrote whole. */
  read(runId: string): ArenaRunEvidenceDto | undefined {
    let text: string;
    try {
      text = readFileSync(this.path(runId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      return arenaRunEvidenceSchema.parse(JSON.parse(text));
    } catch {
      return undefined;
    }
  }

  remove(runId: string): void {
    rmSync(this.path(runId), { force: true });
  }
}
