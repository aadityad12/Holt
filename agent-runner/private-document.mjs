#!/usr/bin/node
/** One private text turn, started by the chat broker in its own temporary workspace. */
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const CLAUDE = /^(?:claude|\/[A-Za-z0-9_./-]*\/claude)$/;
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
          : /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(arg)),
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

async function stageFiles(files) {
  if (!Array.isArray(files) || files.length === 0 || files.length > 64)
    throw new Error("invalid files");
  for (const file of files) {
    if (typeof file?.name !== "string" || !FILE.test(file.name) || typeof file.text !== "string") {
      throw new Error("invalid file");
    }
    const slash = file.name.indexOf("/");
    if (slash !== -1) await mkdir(file.name.slice(0, slash), { recursive: true, mode: 0o700 });
    await writeFile(file.name, file.text, { flag: "wx", mode: 0o600 });
  }
  return Promise.all(files.map(async ({ name }) => ({ name, text: await readFile(name, "utf8") })));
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

async function draft(config, prompt) {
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
      ...config.args,
    ],
    {
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        USER: process.env.USER,
        LOGNAME: process.env.LOGNAME,
        LANG: "C.UTF-8",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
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
  if (code !== 0 || output?.is_error !== false || typeof output.result !== "string")
    throw new Error("invalid response");
  return output.result;
}

try {
  const input = messages();
  const config = (await input.next()).value;
  if (
    config?.mode !== "document" ||
    typeof config.command !== "string" ||
    !CLAUDE.test(config.command) ||
    config.command.split("/").includes("..") ||
    !providerArgs(config.args)
  ) {
    throw new Error("invalid provider");
  }
  process.stdout.write('{"type":"status","state":"idle"}\n');
  const request = (await input.next()).value;
  if (request?.type !== "document_request" || typeof request.instruction !== "string")
    throw new Error("invalid request");
  const files = await stageFiles(request.files);
  const text = await draft(
    config,
    `${request.instruction}\n\nInput files (JSON):\n${JSON.stringify(files)}`,
  );
  await new Promise((resolve) =>
    process.stdout.write(`${JSON.stringify({ type: "document_result", text })}\n`, resolve),
  );
} catch {
  await new Promise((resolve) =>
    process.stdout.write('{"type":"error","message":"document run failed"}\n', resolve),
  );
  process.exitCode = 1;
} finally {
  // Allow the runner to exit while the relay keeps stdin open to await cleanup.
  process.stdin.destroy();
}
