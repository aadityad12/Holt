/** What a match needs from whatever runs one agent setup on one task. */
import type { StoredRecipe } from "./recipes.js";
import type { LoadedArenaTask } from "./tasks.js";

export interface ArenaRunRequest {
  /** `holt-<8 hex digits>`; the run's usage is recorded under this session id. */
  sessionId: string;
  task: LoadedArenaTask;
  recipe: StoredRecipe;
}

export interface ArenaCheckResult {
  passed: boolean;
  /** Null when the check was killed, for example at its time limit. */
  exitCode: number | null;
}

export interface ArenaRunResult {
  outcome: "finished" | "timed_out" | "failed";
  /** A short fixed code when `outcome` is "failed"; never agent text. */
  failure: string | null;
  startedAt: string;
  endedAt: string;
  /** How many times the agent asked a question and got the scripted answer. */
  questions: number;
  /** How many times the agent stopped before the run was over. */
  stops: number;
  /** Null when the check never ran. */
  check: ArenaCheckResult | null;
}

export interface ArenaRunner {
  /** Why this recipe cannot run here, or null when it can. */
  unavailable(recipe: StoredRecipe): string | null;
  run(request: ArenaRunRequest, signal: AbortSignal): Promise<ArenaRunResult>;
}
