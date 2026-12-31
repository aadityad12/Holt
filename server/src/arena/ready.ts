/** Whether a tool can start in Arena now, and the renewal of a sign-in that would not last. */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { ChatLauncher } from "../chat/process.js";
import type { DocumentSessions } from "../sessions/private-documents.js";
import { type Providers, chatLaunch } from "../sessions/providers.js";
import { type RunAgentctl, runAgentctl } from "../workspaces/editor.js";
import type { ArenaRunner } from "./runner.js";

const RENEW_MS = 60_000;
/** Claude renews its sign-in only once this little of it is left; Codex whenever it is asked. */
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
  /** The last start of each tool: a sign-in is renewed by one at a time. */
  const queues = new Map<string, Promise<unknown>>();

  const ask = async (tool: string, seconds: number) => {
    const answer = answerSchema.parse(
      JSON.parse(await agentctl(["arena-ready", tool, String(seconds)])),
    );
    if (answer.type === "ready") return undefined;
    return { reason: answer.reason, endsAt: now() + (answer.seconds ?? 0) * 1000 };
  };

  /** Codex renews when it is asked about its account, without a model. */
  const renewCodex = async (command: string, signal: AbortSignal) => {
    const runner = options.launcher.launch({
      id: `holt-${randomBytes(4).toString("hex")}`,
      dir: null,
      config: { mode: "renew", command, args: [], env: {} },
    });
    const over = AbortSignal.any([signal, AbortSignal.timeout(RENEW_MS)]);
    await new Promise<void>((resolve) => {
      runner.onExit(() => resolve());
      over.addEventListener("abort", () => resolve(), { once: true });
    });
    await runner.stop();
  };

  const renew = async (tool: string, account: string, signal: AbortSignal) => {
    if (tool === "claude") {
      await options.documents.run(
        account,
        { instruction: "Answer with OK.", files: [{ name: "note.md", text: "OK" }] },
        "arena",
        { model: "haiku", timeoutMs: RENEW_MS, holdsSlot: true, signal },
      );
    } else if (tool === "codex") {
      const provider = options.providers.get(account);
      const launch = provider && chatLaunch(provider);
      if (launch?.ok) await renewCodex(launch.command, signal);
    }
  };

  const canRenew = (tool: string, endsAt: number) =>
    tool === "codex" || (tool === "claude" && endsAt - now() < RENEWAL_WINDOW_MS);

  const check = async (
    tool: string,
    account: string,
    seconds: number,
    starting?: AbortSignal,
  ): Promise<string | null> => {
    const label = LABELS[tool] ?? tool;
    let problem = await ask(tool, seconds);
    if (problem?.reason === "login_too_close_to_expiry" && canRenew(tool, problem.endsAt)) {
      if (starting === undefined || starting.aborted) return null;
      // What it did shows in the next answer.
      await renew(tool, account, starting).catch(() => undefined);
      if (starting.aborted) return null;
      problem = await ask(tool, seconds);
    }
    if (problem === undefined) return null;
    if (problem.reason === "sandbox_unavailable")
      return "Arena's sandbox cannot start on this server. The log of holt-arena says why.";
    if (problem.reason === "login_unavailable")
      return `${label} is not signed in on this server, or Arena cannot read its sign-in.`;
    if (tool === "gemini")
      return "Gemini's sign-in ends too soon for this task. Use Gemini in a chat to renew it, then start the match again.";
    if (canRenew(tool, problem.endsAt))
      return `${label}'s sign-in could not be renewed. Send ${label} a message in a chat, then start the match again.`;
    const time = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(problem.endsAt - RENEWAL_WINDOW_MS);
    return `${label}'s sign-in renews at about ${time}. Start the match after that.`;
  };

  const noAnswer = () => "Arena's service does not answer. The log of holt-arena says why.";

  return ({ tool, provider_account: account }, seconds, starting) => {
    if (starting === undefined) return check(tool, account, seconds).catch(noAnswer);
    const checked = (queues.get(tool) ?? Promise.resolve())
      .then(() => (starting.aborted ? null : check(tool, account, seconds, starting)))
      .catch(noAnswer);
    queues.set(tool, checked);
    return new Promise((resolve) => {
      const stop = () => resolve(null);
      starting.addEventListener("abort", stop, { once: true });
      void checked.then((answer) => {
        starting.removeEventListener("abort", stop);
        resolve(answer);
      });
    });
  };
}
