/** What a match needs from whatever runs one agent setup on one task. */
import type { ArenaRunEvidenceDto, ArenaRunPhase } from "@holt/shared";
import type { StoredRecipe } from "./recipes.js";
import type { LoadedArenaTask } from "./tasks.js";

export interface ArenaRunRequest {
  /** `holt-<8 hex digits>`; the run's usage is recorded under this session id. */
  sessionId: string;
  task: LoadedArenaTask;
  recipe: StoredRecipe;
  onPhase?: (phase: ArenaRunPhase) => void;
}

export interface ArenaCheckResult {
  passed: boolean;
  /** Null when the check was killed, for example at its time limit. */
  exitCode: number | null;
  /** How many tests it reported as passed, whatever became of the evidence. */
  casesPassed: number;
}

export interface ArenaChangeSize {
  files: number;
  added: number;
  removed: number;
}

export interface ArenaRunResult {
  outcome: "finished" | "timed_out" | "failed";
  /** A short fixed code when `outcome` is "failed"; never agent text. */
  failure: string | null;
  startedAt: string;
  endedAt: string;
  /** How long the agent worked, without what Holt does before and after. Null when it never began. */
  durationMs: number | null;
  /** How many times the agent asked a question and got the scripted answer. */
  questions: number;
  /** How many commands or tools Arena refused the agent. */
  refusals: number;
  /** How many times the agent stopped before the run was over. */
  stops: number;
  /** Null when the check never ran, or the task has none. */
  check: ArenaCheckResult | null;
  /** Null when it could not be read. */
  changes: ArenaChangeSize | null;
  /** What the run left behind, already cut to the contract's sizes but not yet redacted. */
  evidence: Omit<ArenaRunEvidenceDto, "run_id"> | null;
}

export interface ArenaRunner {
  /** Why this recipe cannot run here whatever the login, or null when it can. */
  unavailable(recipe: StoredRecipe): string | null;
  /**
   * Whether the recipe's tool can start here now: its sandbox and its login, for a run of
   * `seconds`. Null when ready, else a sentence for the owner. Only for a run that starts, and
   * so holds a session slot, does it renew a login that is too close to its end, with no more
   * than one short message; `starting` is that run's signal, and ends the wait at once. Without
   * it nothing is spent, and a login that a start will renew counts as ready.
   */
  notReady(recipe: StoredRecipe, seconds: number, starting?: AbortSignal): Promise<string | null>;
  run(request: ArenaRunRequest, signal: AbortSignal): Promise<ArenaRunResult>;
}
