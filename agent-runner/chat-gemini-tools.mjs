/** Normalize Antigravity tool calls for permission checks and the chat UI. */
import { isAbsolute, relative, resolve } from "node:path";
import { cap, plain } from "./chat-common.mjs";

const COMMAND_TOOL_RE = /^(?:run_command|bash|shell|shell_command|exec_command|terminal)$/i;
const EDIT_TOOL_RE =
  /^(?:write_to_file|replace_file_content|multi_replace_file_content|edit|write|edit_file|write_file|create_file|delete_file|apply_patch|patch|file_write)$/i;
const READ_TOOL_RE =
  /^(?:view_file|view_file_outline|view_code_item|read_file|list_dir|find_by_name|grep_search|glob|grep|ls|read|search)$/i;
const PATH_KEYS =
  "TargetFile AbsolutePath File Path file_path filePath path DirectoryPath SearchPath".split(" ");

function diffFromContent(content, cwd) {
  if (!Array.isArray(content)) return undefined;
  const parts = [];
  for (const block of content) {
    if (block?.type !== "diff" || typeof block.path !== "string") continue;
    const shown = isAbsolute(block.path) ? relative(cwd, block.path) || block.path : block.path;
    const oldLines = typeof block.oldText === "string" ? block.oldText.split("\n") : [];
    const newLines = typeof block.newText === "string" ? block.newText.split("\n") : [];
    parts.push(
      [
        `--- ${oldLines.length === 0 ? "/dev/null" : shown}`,
        `+++ ${shown}`,
        ...oldLines.map((l) => `-${l}`),
        ...newLines.map((l) => `+${l}`),
      ].join("\n"),
    );
  }
  return parts.length > 0 ? cap(parts.join("\n")) : undefined;
}

/** Extracts normalized command, file paths, tool kind, and guard events from an ACP toolCall. */
export function classifyToolCall(toolCall, cwd) {
  const input =
    toolCall?.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {};
  const rawName =
    typeof toolCall?.name === "string"
      ? toolCall.name
      : typeof toolCall?.toolName === "string"
        ? toolCall.toolName
        : typeof toolCall?.title === "string"
          ? toolCall.title
          : "Tool";
  const acpKind = typeof toolCall?.kind === "string" ? toolCall.kind : "";
  const shown = (p) => {
    if (typeof p !== "string" || !isAbsolute(p)) return plain(p);
    const rel = relative(cwd, p);
    return rel === "" || rel.startsWith("..") ? p : rel;
  };
  const abs = (p) => (isAbsolute(p) ? p : resolve(cwd, p));

  const rawCmd = input.CommandLine ?? input.command ?? input.cmd;
  let cmdCandidate;
  if (typeof rawCmd === "string") {
    cmdCandidate = rawCmd;
  } else if (
    Array.isArray(rawCmd) &&
    rawCmd.length > 0 &&
    rawCmd.every((part) => typeof part === "string")
  ) {
    if (
      rawCmd.length === 3 &&
      /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh$/.test(rawCmd[0]) &&
      (rawCmd[1] === "-c" || rawCmd[1] === "-lc")
    ) {
      cmdCandidate = rawCmd[2];
    } else {
      cmdCandidate = rawCmd.map((part) => `'${part.replace(/'/g, "'\\''")}'`).join(" ");
    }
  }
  const rawCwd =
    typeof input.Cwd === "string" ? input.Cwd : typeof input.cwd === "string" ? input.cwd : "";
  const cmdCwd = rawCwd !== "" ? abs(rawCwd) : cwd;

  if (cmdCandidate !== undefined || acpKind === "execute" || COMMAND_TOOL_RE.test(rawName)) {
    const command = cmdCandidate ?? (typeof toolCall?.title === "string" ? toolCall.title : "");
    const text = cmdCwd === cwd ? command : `cd ${cmdCwd} && ${command}`;
    return {
      kind: /** @type {const} */ ("command"),
      command,
      cmdCwd,
      paths: /** @type {string[]} */ ([]),
      events: [{ tool_name: "Bash", tool_input: { command }, cwd: cmdCwd }],
      request: { tool: "Bash", input_summary: cap(plain({ command: text })), command: cap(text) },
    };
  }

  /** @type {string[]} */
  const paths = [];
  const addPath = (p) => {
    if (typeof p === "string" && p !== "" && !paths.includes(abs(p))) paths.push(abs(p));
  };
  if (Array.isArray(toolCall?.locations)) toolCall.locations.forEach((l) => addPath(l?.path));
  PATH_KEYS.forEach((k) => addPath(input[k]));
  if (Array.isArray(toolCall?.content)) {
    for (const block of toolCall.content) if (block?.type === "diff") addPath(block.path);
  }
  const diff = diffFromContent(toolCall?.content, cwd);

  if (
    acpKind === "edit" ||
    acpKind === "delete" ||
    acpKind === "move" ||
    EDIT_TOOL_RE.test(rawName) ||
    diff !== undefined
  ) {
    const tool = /^write|create/i.test(rawName) ? "Write" : "Edit";
    const events =
      paths.length > 0
        ? paths.map((p) => ({ tool_name: tool, tool_input: { file_path: p }, cwd }))
        : [{ tool_name: tool, tool_input: input, cwd }];
    return {
      kind: /** @type {const} */ ("edit"),
      paths,
      events,
      request: {
        tool,
        input_summary: cap(paths.length > 0 ? paths.map(shown).join("\n") : plain(rawName)),
        ...(paths.length > 0 ? { file_path: cap(paths.map(shown).join(", ")) } : {}),
        ...(diff === undefined ? {} : { diff }),
      },
    };
  }

  if (acpKind === "read" || acpKind === "search" || READ_TOOL_RE.test(rawName)) {
    const readTool =
      acpKind === "search" ||
      /^(?:grep_search|find_by_name|list_dir|glob|grep|ls|search)$/i.test(rawName)
        ? "Grep"
        : "Read";
    const events =
      paths.length > 0
        ? paths.map((p) => ({ tool_name: "Read", tool_input: { file_path: p }, cwd }))
        : [{ tool_name: "Read", tool_input: input, cwd }];
    return {
      kind: /** @type {const} */ ("read"),
      readTool,
      paths,
      events,
      request: {
        tool: "Read",
        input_summary: cap(paths.length > 0 ? paths.map(shown).join("\n") : plain(rawName)),
        ...(paths.length > 0 ? { file_path: cap(paths.map(shown).join(", ")) } : {}),
      },
    };
  }

  // The agent's own list of steps: it does nothing, so the guard sees it as it sees Claude's.
  if (
    rawName === "update_steps" &&
    paths.length === 0 &&
    Object.keys(input).join() === "steps" &&
    Array.isArray(input.steps)
  )
    return {
      kind: /** @type {const} */ ("plan"),
      paths,
      events: [{ tool_name: "TodoWrite", tool_input: {}, cwd }],
      request: { tool: "TodoWrite", input_summary: cap(plain(input)) },
    };

  if (rawName === "search_web" && paths.length === 0 && Object.keys(input).join() === "query")
    return {
      kind: /** @type {const} */ ("web"),
      paths,
      events: [{ tool_name: "WebSearch", tool_input: input, cwd }],
      request: { tool: "WebSearch", input_summary: cap(plain(input)) },
    };

  return {
    kind: /** @type {const} */ ("other"),
    paths,
    events: [{ tool_name: rawName, tool_input: input, cwd }],
    request: {
      tool: rawName.slice(0, 100),
      input_summary: cap(
        plain(Object.keys(input).length > 0 ? input : (toolCall?.title ?? rawName)),
      ),
    },
  };
}
