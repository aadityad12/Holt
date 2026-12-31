/** PID 1 of the working sandbox. It tells the broker what the agent does, one JSON line each. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClaudeDriver } from "./chat-claude.mjs";
import { createCodexDriver } from "./chat-codex.mjs";
import { createGeminiDriver } from "./chat-gemini.mjs";

const ANSWER = "Use your best judgment and continue with the task as written.";
/** What the guard adds for a chat. An agent that believes it here waits for nobody. */
const OWNER_ONLY = /\. Ask the owner to do this; the agent may not\.$/;
/** What the agent is told, whichever it is, so that it can go on in another way. */
const refusal = (why) =>
  `This was not done: ${why.replace(OWNER_ONLY, "")}. Nobody is here to approve it. Go on with the task in a way that is allowed.`;
/**
 * Codex cannot start its sandbox inside Arena's, which stands in for it. It then asks about every
 * command (`untrusted`), so what may run is still decided by its driver. The requirements of chats
 * refuse this policy.
 */
export const CODEX_TURN = {
  approvalPolicy: "untrusted",
  approvalsReviewer: "user",
  sandboxPolicy: { type: "externalSandbox", networkAccess: "enabled" },
};
const CLI = "/opt/holt/agent-cli/bin";
/** The longest text the broker keeps, that of the agent's last message. */
const MAX_TEXT = 20_000;
/** What an agent that was stopped gets to end its turn, and with it to write down its usage. */
const STOP_MS = 8_000;
const MAIN_ARGUMENTS = ["command", "file_path", "notebook_path", "path", "pattern", "url", "query"];

const say = (type, text = "") =>
  process.stdout.write(`${JSON.stringify({ type, text: text.slice(0, MAX_TEXT) })}\n`);

/** A refused call: why on the first line, then the call. */
const refused = (why, call) => say("refused", `${why.trim().replace(/\s*\n\s*/g, " ")}\n${call}`);

/** A tool call as one line: its name and the argument that says what it is about. */
function described(name, summary) {
  let input;
  try {
    input = JSON.parse(summary);
  } catch {
    /* Already plain text, or cut. */
  }
  const main = MAIN_ARGUMENTS.map((key) => input?.[key]).find((value) => typeof value === "string");
  return `${name}: ${main ?? summary}`;
}

/** @param {{tool: "claude" | "codex" | "gemini", model: string, effort: string | null, instructions: string, prompt: string, helpers: boolean, seconds: number, session_id?: string}} request */
export async function runArena(request, cli = CLI) {
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  const fail = (message) => {
    if (message) say("error", message);
    finish(false);
  };
  let late = false;
  const binary = request.tool === "gemini" ? "agy" : request.tool;
  const config = {
    command: join(cli, binary),
    mode: "draft",
    // What this level would put to the owner is refused: nobody is there to ask.
    permission: "full",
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
    env: {
      ...(request.session_id ? { HOLT_SESSION_ID: request.session_id } : {}),
      // Where the broker puts the live sign-in; Codex finds it by the links in its home.
      ...(request.tool === "claude" ? { CLAUDE_SECURESTORAGE_CONFIG_DIR: "/login" } : {}),
    },
  };
  /** The calls the guard refused, by id, until the reason follows. */
  const guarded = new Map();
  const host = {
    brokered: true,
    arena: {
      answer: ANSWER,
      codexTurn: CODEX_TURN,
      refusal,
      questions: (count) => {
        for (let i = 0; i < count; i += 1) say("question");
      },
      stopped: () => {
        if (!late) say("stop");
      },
    },
    gone: ({ message }) => fail(message),
    emit(message) {
      if (message.type === "assistant_text") say("text", message.text);
      if (message.type === "tool_use") {
        if (message.name === "Holt guard") guarded.set(message.id, message.input_summary);
        else say("tool", described(message.name, message.input_summary));
      }
      if (message.type === "tool_result" && guarded.has(message.id)) {
        refused(message.output_summary, guarded.get(message.id));
        guarded.delete(message.id);
      }
      if (message.type === "error") fail(message.message);
      if (message.type === "result") finish(true);
      if (message.type === "permission_request") {
        const why = message.why ?? "it needs an approval";
        refused(why, described(message.tool, message.input_summary));
        driver.handle({
          type: "permission_response",
          id: message.id,
          allow: false,
          message: refusal(why),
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
  const deadline = setTimeout(() => {
    late = true;
    say("deadline");
    driver.handle({ type: "cancel" });
    setTimeout(finish, STOP_MS, false);
  }, request.seconds * 1000);
  driver
    .start({
      model: request.model,
      ...(request.effort ? { effort: request.effort } : {}),
    })
    .then(() =>
      driver.handle({
        type: "user_message",
        text: [request.instructions, request.prompt].filter(Boolean).join("\n\n"),
      }),
    )
    .catch((error) => fail(error.message));
  try {
    return await done;
  } finally {
    clearTimeout(deadline);
    await driver.stop();
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  let ok = false;
  say("started");
  try {
    ok = await runArena(JSON.parse(readFileSync(0, "utf8")));
  } catch (error) {
    say("error", error.message);
  }
  process.stdout.write("", () => process.exit(ok ? 0 : 1));
}
