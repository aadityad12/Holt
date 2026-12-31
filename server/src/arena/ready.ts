/** Whether a tool can start in Arena now, and the renewal of a sign-in that would not last. */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { ChatLauncher } from "../chat/process.js";
import type { DocumentSessions } from "../sessions/private-documents.js";
import { type Providers, chatLaunch } from "../sessions/providers.js";
import { type RunAgentctl, runAgentctl } from "../workspaces/editor.js";
import type { ArenaRunner } from "./runner.js";

const RENEW_MS = 60_000;
/** The tools renew a sign-in only once this little of it is left. */
const RENEWAL_WINDOW_MS = 5 * 60_000;

const LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/** `agent` could stand in for the broker, so its answer is held to this. */
const answerSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready") }),
  z.strictObject({
    type: z.literal("not_ready"),
    reason: z.enum(["sandbox_unavailable", "login_unavailable", "login_too_close_to_expiry"]),
    seconds: z
      .number()
      .int()
      .min(0)
      .max(30 * 86_400)
      .optional(),
  }),
]);

export interface ReadinessOptions {
  providers: Providers;
  documents: Pick<DocumentSessions, "run">;
  launcher: ChatLauncher;
  agentctl?: RunAgentctl;
  now?: () => number;
}

export function createReadiness(options: ReadinessOptions): ArenaRunner["notReady"] {
  const agentctl = options.agentctl ?? runAgentctl;
  const now = options.now ?? Date.now;
  /** The last check of each tool: a sign-in is renewed by one at a time. */
  const queues = new Map<string, Promise<unknown>>();
  /** When the sign-in ends that a renewal left as it was, by tool. */
  const unmoved = new Map<string, number>();

  const ask = async (tool: string, seconds: number) => {
    const answer = answerSchema.parse(
      JSON.parse(await agentctl(["arena-ready", tool, String(seconds)])),
    );
    if (answer.type === "ready") return undefined;
    return { reason: answer.reason, endsAt: now() + (answer.seconds ?? 0) * 1000 };
  };

  /** Codex renews when it is asked about its account, without a model. */
  const renewCodex = async (command: string) => {
    const runner = options.launcher.launch({
      id: `holt-${randomBytes(4).toString("hex")}`,
      dir: null,
      config: { mode: "renew", command, args: [], env: {} },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      new Promise<void>((resolve) => runner.onExit(() => resolve())),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, RENEW_MS))),
    ]);
    clearTimeout(timer);
    await runner.stop();
  };

  const renew = async (tool: string, account: string) => {
    if (tool === "claude") {
      await options.documents.run(
        account,
        { instruction: "Answer with OK.", files: [{ name: "note.md", text: "OK" }] },
        "arena",
        { model: "haiku", timeoutMs: RENEW_MS, holdsSlot: true },
      );
    } else if (tool === "codex") {
      const provider = options.providers.get(account);
      const launch = provider && chatLaunch(provider);
      if (launch?.ok) await renewCodex(launch.command);
    }
  };

  const check = async (tool: string, account: string, seconds: number): Promise<string | null> => {
    const label = LABELS[tool] ?? tool;
    let problem = await ask(tool, seconds);
    if (problem?.reason === "login_too_close_to_expiry" && tool !== "gemini") {
      const { endsAt } = problem;
      const isUnmoved = Math.abs(endsAt - (unmoved.get(tool) ?? 0)) < 60_000;
      if (!isUnmoved || endsAt - now() < RENEWAL_WINDOW_MS) {
        // What it did shows in the next answer.
        await renew(tool, account).catch(() => undefined);
        problem = await ask(tool, seconds);
        if (problem === undefined) unmoved.delete(tool);
        else unmoved.set(tool, problem.endsAt);
      }
    }
    if (problem === undefined) return null;
    if (problem.reason === "sandbox_unavailable")
      return "Arena's sandbox cannot start on this server. The log of holt-arena says why.";
    if (problem.reason === "login_unavailable")
      return `${label} is not signed in on this server, or Arena cannot read its sign-in.`;
    if (tool === "gemini")
      return "Gemini's sign-in ends too soon for this task. Use Gemini in a chat to renew it, then start the match again.";
    const renewsAt = problem.endsAt - RENEWAL_WINDOW_MS;
    if (renewsAt <= now())
      return `${label}'s sign-in could not be renewed. Send ${label} a message in a chat, then start the match again.`;
    const time = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(renewsAt);
    return `${label}'s sign-in renews at about ${time}. Start the match after that.`;
  };

  return ({ tool, provider_account: account }, seconds) => {
    const checked = (queues.get(tool) ?? Promise.resolve())
      .then(() => check(tool, account, seconds))
      .catch(() => "Arena's service does not answer. The log of holt-arena says why.");
    queues.set(tool, checked);
    return checked;
  };
}
