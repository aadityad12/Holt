/**
 * What the owner is shown of a permission request of a terminal session: the shell
 * command, the file and the diff of an edit, and a short summary. The same as the chat
 * runner makes for its own requests (agent-runner/runner.mjs), from the hook's own
 * input. Every part goes through `clean`: no credential, and cut to its limit.
 */
import {
  APPROVAL_COMMAND_MAX_BYTES,
  APPROVAL_PATH_MAX_BYTES,
  CHAT_DIFF_MAX_BYTES,
  CHAT_INPUT_SUMMARY_MAX_BYTES,
} from "@holt/shared";
import { clean, wasCut } from "../chat/sanitize.js";
import type { ApprovalDisplay } from "./store.js";

const CAP = 65536;
const cap = (text: string): string => (text.length > CAP ? `${text.slice(0, CAP)}…` : text);
const lines = (text: unknown, mark: string): string[] =>
  (typeof text === "string" ? text : "").split("\n").map((line) => mark + line);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pathOf(input: Record<string, unknown> | undefined): string | undefined {
  for (const key of ["file_path", "path", "notebook_path"]) {
    const value = input?.[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

function diffOf(tool: string, input: Record<string, unknown> | undefined): string | undefined {
  if (input === undefined) return undefined;
  const file = String(pathOf(input) ?? "");
  if (tool === "Write" && typeof input["content"] === "string") {
    return cap(["--- /dev/null", `+++ ${file}`, ...lines(input["content"], "+")].join("\n"));
  }
  const edits = tool === "MultiEdit" ? input["edits"] : tool === "Edit" ? [input] : undefined;
  if (!Array.isArray(edits)) return undefined;
  const body = edits.flatMap((edit: unknown) => {
    const part = record(edit);
    return ["@@", ...lines(part?.["old_string"], "-"), ...lines(part?.["new_string"], "+")];
  });
  return cap([`--- ${file}`, `+++ ${file}`, ...body].join("\n"));
}

export interface TerminalRequestView {
  /** The input as short plain text: the cleaned JSON, cut. */
  summary: string;
  display: ApprovalDisplay;
}

/**
 * The owner's view of a terminal request. `hookCut`: the hook itself cut the input before it
 * was sent. Whatever is cut anywhere (the hook, `cap`, `clean`) sets `display.truncated`, so
 * the card cannot be approved: nobody approves text they cannot read.
 */
export function viewOfToolInput(
  tool: string,
  rawInput: unknown,
  hookCut = false,
): TerminalRequestView {
  const input = record(rawInput);
  const json = cap(JSON.stringify(rawInput ?? {}) ?? "");
  const display: ApprovalDisplay = {};
  let truncated = hookCut;
  if (typeof input?.["command"] === "string") {
    display.command = clean(cap(input["command"]), APPROVAL_COMMAND_MAX_BYTES);
    truncated ||= wasCut(display.command);
  }
  const file = pathOf(input);
  if (file !== undefined) {
    display.file_path = clean(cap(file), APPROVAL_PATH_MAX_BYTES);
    truncated ||= wasCut(display.file_path);
  }
  const diff = diffOf(tool, input);
  if (diff !== undefined) {
    display.diff = clean(diff, CHAT_DIFF_MAX_BYTES);
    truncated ||= wasCut(display.diff);
  }
  const summary = clean(json, CHAT_INPUT_SUMMARY_MAX_BYTES);
  // The summary is what the owner reads only when nothing else is shown.
  if (Object.keys(display).length === 0) truncated ||= wasCut(summary);
  if (truncated) display.truncated = true;
  return { summary, display };
}
