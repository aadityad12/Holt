/** PID 1 of the working sandbox. Only fixed events cross back to the broker. */
import { readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createClaudeDriver } from "./chat-claude.mjs";
import { createCodexDriver } from "./chat-codex.mjs";
import { createGeminiDriver } from "./chat-gemini.mjs";

const ANSWER = "Use your best judgment and continue with the task as written.";
const REFUSAL = "Arena does not approve permission requests.";
const CLI = "/opt/holt/agent-cli/bin";

/** @param {{tool: "claude" | "codex" | "gemini", model: string, effort: string | null, instructions: string, prompt: string, helpers: boolean, session_id?: string}} request */
export async function runArena(request, cli = CLI) {
  const event = (name) => writeSync(1, `${name}\n`);
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  const binary = request.tool === "gemini" ? "agy" : request.tool;
  const config = {
    command: join(cli, binary),
    mode: "draft",
    permission: "edit",
    args:
      request.tool === "claude"
        ? [
            "--mcp-config",
            '{"mcpServers":{}}',
            ...(request.helpers
              ? ["--agents", join(process.env.HOME ?? "/home/agent", ".claude/arena-agents.json")]
              : []),
          ]
        : [],
    env:
      typeof request.session_id === "string" && request.session_id !== ""
        ? { HOLT_SESSION_ID: request.session_id }
        : {},
  };
  const host = {
    brokered: true,
    arena: {
      answer: ANSWER,
      questions: (count) => {
        for (let i = 0; i < count; i += 1) event("question");
      },
      stopped: () => event("stop"),
    },
    gone: () => finish(false),
    emit(message) {
      if (message.type === "error") finish(false);
      if (message.type === "result") finish(true);
      if (message.type === "permission_request") {
        event("stop");
        driver.handle({
          type: "permission_response",
          id: message.id,
          allow: false,
          message: REFUSAL,
        });
      }
    },
  };

  const driver =
    request.tool === "claude"
      ? createClaudeDriver(config, host)
      : request.tool === "gemini"
        ? createGeminiDriver(config, host)
        : createCodexDriver(config, host);
  try {
    await driver.start({
      model: request.model,
      ...(request.effort ? { effort: request.effort } : {}),
    });
    driver.handle({
      type: "user_message",
      text: [request.instructions, request.prompt].filter(Boolean).join("\n\n"),
    });
    return await done;
  } finally {
    await driver.stop();
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const request = JSON.parse(readFileSync(0, "utf8"));
    process.exit((await runArena(request)) ? 0 : 1);
  } catch {
    process.exit(1);
  }
}
