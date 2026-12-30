import { randomBytes } from "node:crypto";
import type { ChatModelOption } from "@holt/shared";
import type { ChatModelRegistry } from "../chat/models.js";
import type { ChatLauncher, ChatProcess } from "../chat/process.js";
import { parseRunnerLine } from "../chat/sanitize.js";
import type { Providers } from "../sessions/providers.js";
import { CHAT_SCRATCH_ROOT, type AgentctlRunner } from "../workspaces/agentctl.js";
import type { VerifyRunner } from "./readiness.js";

/** How long an answer waits for its runner to end. The clean-up goes on after that. */
const CLEANUP_TIMEOUT_MS = 3_000;

interface VerifierOptions {
  providers: Providers;
  models: ChatModelRegistry;
  launcher: ChatLauncher;
  logger: { warn: (fields: object, message: string) => void };
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  agentctl?: Pick<AgentctlRunner, "deleteScratch">;
  sessionExists?: (id: string) => boolean;
}

type Verification = Awaited<ReturnType<VerifyRunner>>;

/** The only input is the startup config. The runner checks its account and asks for models. */
export function createProviderVerifier({
  providers,
  models,
  launcher,
  logger,
  timeoutMs = 15_000,
  cleanupTimeoutMs = CLEANUP_TIMEOUT_MS,
  agentctl,
  sessionExists,
}: VerifierOptions): VerifyRunner {
  /** Never rejects. `stop()` closes the runner's input and kills a runner that stays. */
  const cleanUp = async (proc: ChatProcess, id: string): Promise<void> => {
    try {
      await proc.stop();
      // Never delete a workspace containing files.
      await agentctl?.deleteScratch?.(id, false);
    } catch {
      logger.warn({}, "could not finish cleaning up a provider check");
    }
  };

  /** Waits for the clean-up, but not for one that hangs: that goes on in the background. */
  const cleanUpBriefly = async (proc: ChatProcess, id: string): Promise<void> => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      cleanUp(proc, id),
      new Promise<void>((resolve) => {
        grace = setTimeout(() => {
          logger.warn({}, "a provider check is still being cleaned up");
          resolve();
        }, cleanupTimeoutMs);
        grace.unref();
      }),
    ]);
    clearTimeout(grace);
  };

  return async (provider) => {
    const launch = models.launch(provider, "draft");
    const entry = models.providers().find((item) => item.provider === provider);
    const label = entry?.label ?? "Provider";
    const incomplete: Verification = {
      ok: false,
      state: "unknown",
      detail: `${label} check timed out or did not complete.`,
    };
    if (!providers.has(provider) || !launch.ok || entry === undefined) return incomplete;

    const id = `holt-${randomBytes(4).toString("hex")}`;
    if (sessionExists?.(id)) return incomplete;
    // A null dir selects the document runner. Only a fresh chat scratch folder runs the
    // guarded chat driver without entering a project. Give it no session token or prompt.
    const config = {
      mode: "draft",
      provider,
      command: launch.command,
      args: [],
      env: { HOLT_SESSION_ID: id },
      permission: "read",
      verify: true,
    };
    let proc: ChatProcess;
    try {
      proc = launcher.launch({ id, dir: `${CHAT_SCRATCH_ROOT}/${id}`, config });
    } catch {
      return incomplete;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      let catalog: ChatModelOption[] | undefined;
      const checked = await new Promise<Verification>((resolve) => {
        const failed = () => resolve(incomplete);
        timer = setTimeout(failed, timeoutMs);
        proc.ready.catch(failed);
        proc.onExit(failed);
        proc.onLine((line) => {
          const parsed = parseRunnerLine(line);
          if (parsed.kind === "models" && parsed.provider === provider && parsed.models.length) {
            catalog = parsed.models;
          }
          if (parsed.kind !== "event") return;
          const { event } = parsed;
          if (event.type === "status" && event.state === "idle") {
            resolve({ ok: true, state: "ready", detail: `${label} is signed in and ready.` });
          } else if (event.type === "error") {
            if (event.message.includes("is not signed in on this server")) {
              resolve({
                ok: false,
                state: "signed_out",
                detail: `${label} is not signed in on this server.`,
              });
            } else if (
              launch.kind === "codex" &&
              /other than a ChatGPT account|ChatGPT sign-in only|signed in with an API key/i.test(
                event.message,
              )
            ) {
              resolve({
                ok: false,
                state: "unsupported_account",
                detail: "Codex requires a ChatGPT account sign-in.",
              });
            } else failed();
          }
        });
      });
      if (checked.ok && catalog !== undefined) {
        // Count what was kept, not what the CLI sent.
        if (models.updateCliModels(provider, catalog)) {
          const kept = models.providers().find((item) => item.provider === provider);
          if (kept !== undefined) return { ...checked, modelsCount: kept.models.length };
        }
      }
      return checked;
    } catch {
      return incomplete;
    } finally {
      clearTimeout(timer);
      await cleanUpBriefly(proc, id);
    }
  };
}
