#!/usr/bin/node
/**
 * One private text turn, started by the chat broker in an empty temporary folder.
 * The documents arrive on standard input and leave only on the provider's standard input:
 * nothing is written to disk, and nothing private is put in an argument or the environment.
 * In the mode `renew` there is no document: Codex renews its own sign-in and nothing is answered.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_SCHEMA_BYTES = 8 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const CLAUDE = /^(?:claude|\/[A-Za-z0-9_./-]*\/claude)$/;
const CODEX = /^(?:codex|\/[A-Za-z0-9_./-]*\/codex)$/;
const FILE = /^(?:[A-Za-z0-9_-]+\/)?[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}\.md$/;
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MODEL = /^[A-Za-z0-9._:/@-]{1,100}$/;
const SERVICE_TIERS = new Set(["standard", "priority", "batch", "flex", "scale", "fast"]);
const TOKEN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "thinkingTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "cacheCreationEphemeral5mInputTokens",
  "cacheCreationEphemeral1hInputTokens",
  "webSearchRequests",
];
const CACHE_SPLIT_FIELDS = ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"];

function providerArgs(args) {
  return (
    Array.isArray(args) &&
    args.length <= 4 &&
    args.length % 2 === 0 &&
    args.every(
      (arg, index) =>
        typeof arg === "string" &&
        (index % 2 === 0
          ? arg === "--model" || arg === "--effort"
          : /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(?:\[1m\])?$/.test(arg)),
    )
  );
}

async function* messages() {
  let pending = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > MAX_INPUT_BYTES) throw new Error("request too large");
    let newline;
    while ((newline = pending.indexOf(10)) >= 0) {
      const message = JSON.parse(pending.subarray(0, newline).toString("utf8"));
      pending = pending.subarray(newline + 1);
      yield message;
    }
  }
}

/** The named texts of the request, checked; they stay in memory. */
function checkedFiles(files) {
  if (!Array.isArray(files) || files.length === 0 || files.length > 64)
    throw new Error("invalid files");
  const names = new Set();
  return files.map((file) => {
    if (
      typeof file?.name !== "string" ||
      !FILE.test(file.name) ||
      typeof file.text !== "string" ||
      names.has(file.name)
    ) {
      throw new Error("invalid file");
    }
    names.add(file.name);
    return { name: file.name, text: file.text };
  });
}

/** The fixed answer shape the server asks for; it is code's, never document text. */
function checkedSchema(schema) {
  if (schema === undefined) return [];
  const text = JSON.stringify(schema);
  if (
    !schema ||
    typeof schema !== "object" ||
    Array.isArray(schema) ||
    schema.type !== "object" ||
    Buffer.byteLength(text) > MAX_SCHEMA_BYTES
  ) {
    throw new Error("invalid schema");
  }
  return ["--json-schema", text];
}

function resultUsage(output) {
  if (
    output?.type !== "result" ||
    typeof output.session_id !== "string" ||
    !SESSION_ID.test(output.session_id) ||
    !output.modelUsage ||
    typeof output.modelUsage !== "object" ||
    Array.isArray(output.modelUsage)
  ) {
    return undefined;
  }

  const modelUsage = Object.create(null);
  for (const [model, counts] of Object.entries(output.modelUsage)) {
    if (!MODEL.test(model) || !counts || typeof counts !== "object") continue;
    const fields = TOKEN_FIELDS.filter((key) => Object.hasOwn(counts, key)).map((key) => [
      key,
      counts[key],
    ]);
    if (fields.every(([, value]) => typeof value === "number")) {
      modelUsage[model] = Object.fromEntries(fields);
    }
  }
  const tier = output.usage?.service_tier;
  let serviceTier = "standard";
  if (tier != null && tier !== "") {
    serviceTier = SERVICE_TIERS.has(tier) ? tier : "unknown";
  }
  // The result's aggregate cache-lifetime split; the server uses it only for a single-model run.
  const cacheCreation = output.usage?.cache_creation;
  const split =
    cacheCreation && typeof cacheCreation === "object" && !Array.isArray(cacheCreation)
      ? Object.fromEntries(
          CACHE_SPLIT_FIELDS.filter((key) => typeof cacheCreation[key] === "number").map((key) => [
            key,
            cacheCreation[key],
          ]),
        )
      : {};
  return {
    type: "document_usage",
    session_id: output.session_id,
    usage: {
      service_tier: serviceTier,
      ...(output.usage?.speed === "fast" ? { speed: "fast" } : {}),
      ...(Object.keys(split).length > 0 ? { cache_creation: split } : {}),
    },
    modelUsage,
  };
}

/** What both CLIs get of the environment. */
const baseEnv = () => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  USER: process.env.USER,
  LOGNAME: process.env.LOGNAME,
  LANG: "C.UTF-8",
});

/** Has Codex renew its sign-in, which it does when asked about the account; no model is called. */
async function renewCodex(command) {
  const child = spawn(command, ["app-server"], {
    stdio: ["pipe", "pipe", "ignore"],
    env: baseEnv(),
  });
  const failed = new Promise((_, reject) => child.once("error", reject));
  failed.catch(() => undefined);
  child.stdin.on("error", () => undefined);
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const answered = async () => {
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "holt", title: "Holt", version: "1.0.0" } },
    });
    for await (const line of createInterface({ input: child.stdout })) {
      const { id, method, error } = JSON.parse(line);
      if (id === undefined || method !== undefined) continue;
      if (error !== undefined) throw new Error("refused");
      if (id === 2) return;
      send({ method: "initialized" });
      send({ id: 2, method: "account/read", params: { refreshToken: true } });
    }
    throw new Error("no answer");
  };
  try {
    await Promise.race([answered(), failed]);
  } finally {
    child.kill();
  }
}

async function draft(config, prompt, schemaArgs) {
  const child = spawn(
    config.command,
    [
      "--print",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--tools",
      "",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-chrome",
      "--debug-file",
      "/dev/null",
      ...schemaArgs,
      ...config.args,
    ],
    {
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        ...baseEnv(),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        // Print mode keeps no prompt history; this asks for none in case a version would.
        CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1",
      },
    },
  );

  child.stdin.on("error", () => undefined);
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  // The output iterator can still be draining when a spawn fails.
  closed.catch(() => undefined);
  child.stdin.end(prompt);
  const chunks = [];
  let length = 0;
  for await (const chunk of child.stdout) {
    length += chunk.length;
    if (length > MAX_OUTPUT_BYTES) {
      child.kill();
      throw new Error("response too large");
    }
    chunks.push(chunk);
  }
  const code = await closed;
  const output = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  // Single-prompt JSON mode returns the terminal result object without intermediate events.
  const usage = resultUsage(output);
  if (usage !== undefined) {
    await new Promise((resolve) => process.stdout.write(`${JSON.stringify(usage)}\n`, resolve));
  }
  if (code !== 0 || output?.is_error !== false) throw new Error("invalid response");
  // With --json-schema the answer is the validated structured output.
  const structured = output.structured_output;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    return JSON.stringify(structured);
  }
  if (typeof output.result !== "string") throw new Error("invalid response");
  return output.result;
}

async function answer(input, config) {
  const request = (await input.next()).value;
  if (request?.type !== "document_request" || typeof request.instruction !== "string")
    throw new Error("invalid request");
  const files = checkedFiles(request.files);
  const schemaArgs = checkedSchema(request.output_schema);
  const text = await draft(
    config,
    `${request.instruction}\n\nInput files (JSON):\n${JSON.stringify(files)}`,
    schemaArgs,
  );
  await new Promise((resolve) =>
    process.stdout.write(`${JSON.stringify({ type: "document_result", text })}\n`, resolve),
  );
}

try {
  const input = messages();
  const config = (await input.next()).value;
  const isRenewal = config?.mode === "renew";
  if (
    (!isRenewal && config?.mode !== "document") ||
    typeof config.command !== "string" ||
    !(isRenewal ? CODEX : CLAUDE).test(config.command) ||
    config.command.split("/").includes("..") ||
    !providerArgs(config.args)
  ) {
    throw new Error("invalid provider");
  }
  process.stdout.write('{"type":"status","state":"idle"}\n');
  if (isRenewal) await renewCodex(config.command);
  else await answer(input, config);
} catch {
  await new Promise((resolve) =>
    process.stdout.write('{"type":"error","message":"document run failed"}\n', resolve),
  );
  process.exitCode = 1;
} finally {
  // Allow the runner to exit while the relay keeps stdin open to await cleanup.
  process.stdin.destroy();
}
