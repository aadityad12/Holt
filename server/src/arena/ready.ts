/** Whether a tool can start in Arena now. Asking spends nothing. */
import { z } from "zod";
import { type RunAgentctl, runAgentctl } from "../workspaces/editor.js";

const LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/** `agent` could stand in for the broker, so its answer is held to this. */
const answerSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready") }),
  z.strictObject({
    type: z.literal("not_ready"),
    reason: z.enum(["sandbox_unavailable", "login_unavailable"]),
  }),
]);

/** Null when `tool` is ready, else a sentence for the owner. */
export async function toolNotReady(
  tool: string,
  agentctl: RunAgentctl = runAgentctl,
): Promise<string | null> {
  try {
    const answer = answerSchema.parse(JSON.parse(await agentctl(["arena-ready", tool])));
    if (answer.type === "ready") return null;
    return answer.reason === "login_unavailable"
      ? `${LABELS[tool] ?? tool} is not signed in on this server.`
      : "Arena's sandbox cannot start on this server. The log of holt-arena says why.";
  } catch {
    return "Arena's service does not answer. The log of holt-arena says why.";
  }
}
