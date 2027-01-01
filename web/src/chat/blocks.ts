/**
 * Turns a session's stored chat events into display blocks (individual messages/notes
 * and grouped tool/thinking runs) while preserving the object identity of untouched
 * runs and items as new events arrive, so memoized rows do not re-render.
 */
import type { ChatEvent, StoredChatEvent } from "@holt/shared";
import { isGivenNote, saysMore } from "../components/GivenNote.js";
import { isHelperNote } from "../components/HelperRow.js";

/** One thing in the log: an event, or a tool's use joined with its result. */
export type Tool = {
  kind: "tool";
  seq: number;
  use: Extract<ChatEvent, { type: "tool_use" }> | undefined;
  result: Extract<ChatEvent, { type: "tool_result" }> | undefined;
};

/** `end` is the note that a helper ended, on the one that it was started. */
export type EventItem = { kind: "event"; stored: StoredChatEvent; end?: StoredChatEvent };
export type Item = EventItem | Tool;
/** Tool calls that follow each other, with the thinking between them, are one run. */
export type RunBlock = { kind: "run"; parts: readonly Item[] };
export type Block = EventItem | RunBlock;

interface ToolLocation {
  blockIndex: number;
  partIndex: number;
}

export interface ChatLogState {
  readonly events: readonly StoredChatEvent[];
  readonly blocks: readonly Block[];
  readonly openTools: ReadonlyMap<string, ToolLocation>;
  readonly openHelpers: ReadonlyMap<string, number>;
}

export const EMPTY_CHAT_LOG: ChatLogState = {
  events: [],
  blocks: [],
  openTools: new Map(),
  openHelpers: new Map(),
};

/** Joins each tool_result to the tool_use of the same id; the rest stay as they came. */
export function toItems(events: readonly StoredChatEvent[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, Tool>();
  const helpers = new Map<string, EventItem>();
  for (const stored of events) {
    const { event } = stored;
    if (event.type === "tool_use") {
      const item: Tool = { kind: "tool", seq: stored.seq, use: event, result: undefined };
      tools.set(event.id, item);
      items.push(item);
    } else if (event.type === "tool_result") {
      const joined = tools.get(event.id);
      if (joined !== undefined && joined.result === undefined) {
        joined.result = event;
      } else {
        items.push({ kind: "tool", seq: stored.seq, use: undefined, result: event });
      }
    } else if (isHelperNote(stored)) {
      const helper = stored.event.session_id;
      const started = helpers.get(helper);
      if (started !== undefined) started.end = stored;
      else {
        const item: EventItem = { kind: "event", stored };
        helpers.set(helper, item);
        items.push(item);
      }
    } else if (event.type !== "status") {
      const item: EventItem = { kind: "event", stored };
      // The line of a switch, over the message that followed it, says what was given too.
      const before = isGivenNote(event) ? items.at(-2) : undefined;
      if (isGivenNote(event) && before?.kind === "event" && saysMore(event, before.stored.event))
        items.splice(-2, 1, item);
      else items.push(item);
    }
  }
  return items;
}

export function toBlocks(items: readonly Item[]): Block[] {
  const blocks: Block[] = [];
  for (const item of items) {
    const last = blocks.at(-1);
    if (item.kind === "event" && item.stored.type !== "assistant_thinking_summary") {
      blocks.push(item);
    } else if (last?.kind === "run") {
      (last.parts as Item[]).push(item);
    } else {
      blocks.push({ kind: "run", parts: [item] });
    }
  }
  return blocks;
}

/** Builds a full log state from a replayed event array in one pass. */
export function buildChatLog(events: readonly StoredChatEvent[]): ChatLogState {
  if (events.length === 0) return EMPTY_CHAT_LOG;
  const blocks: Block[] = [];
  const openTools = new Map<string, ToolLocation>();
  const openHelpers = new Map<string, number>();

  const pushToRun = (item: Item): ToolLocation => {
    const last = blocks.at(-1);
    if (last?.kind === "run") {
      const parts = last.parts as Item[];
      parts.push(item);
      return { blockIndex: blocks.length - 1, partIndex: parts.length - 1 };
    }
    blocks.push({ kind: "run", parts: [item] });
    return { blockIndex: blocks.length - 1, partIndex: 0 };
  };

  for (const stored of events) {
    const { event } = stored;
    if (event.type === "tool_use") {
      const tool: Tool = { kind: "tool", seq: stored.seq, use: event, result: undefined };
      const loc = pushToRun(tool);
      openTools.set(event.id, loc);
    } else if (event.type === "tool_result") {
      const loc = openTools.get(event.id);
      if (loc !== undefined) {
        const block = blocks[loc.blockIndex] as RunBlock;
        const tool = block.parts[loc.partIndex] as Tool;
        tool.result = event;
        openTools.delete(event.id);
      } else {
        pushToRun({ kind: "tool", seq: stored.seq, use: undefined, result: event });
      }
    } else if (isHelperNote(stored)) {
      const helper = stored.event.session_id;
      const idx = openHelpers.get(helper);
      if (idx !== undefined) {
        (blocks[idx] as EventItem).end = stored;
      } else {
        openHelpers.set(helper, blocks.length);
        blocks.push({ kind: "event", stored });
      }
    } else if (event.type === "assistant_thinking_summary") {
      pushToRun({ kind: "event", stored });
    } else if (event.type !== "status") {
      const item: EventItem = { kind: "event", stored };
      const before = isGivenNote(event) ? blocks.at(-2) : undefined;
      if (isGivenNote(event) && before?.kind === "event" && saysMore(event, before.stored.event)) {
        blocks.splice(-2, 1, item);
      } else {
        blocks.push(item);
      }
    }
  }

  return { events, blocks, openTools, openHelpers };
}

/**
 * Appends one live event, cloning only the single block (and tool item) it touches.
 * Every finished run and earlier event keeps its exact reference for `React.memo`.
 */
export function appendChatEvent(
  state: ChatLogState,
  stored: StoredChatEvent,
  maxEvents: number,
): ChatLogState {
  if (state.events.length >= maxEvents) {
    const trimmed = [...state.events, stored].slice(-maxEvents);
    return buildChatLog(trimmed);
  }

  const events = [...state.events, stored];
  const { event } = stored;

  if (event.type === "status") {
    return { ...state, events };
  }

  const appendRunPart = (item: Item): { blocks: Block[]; loc: ToolLocation } => {
    const last = state.blocks.at(-1);
    if (last?.kind === "run") {
      const nextParts = [...last.parts, item];
      const blocks = state.blocks.slice();
      blocks[blocks.length - 1] = { kind: "run", parts: nextParts };
      return {
        blocks,
        loc: { blockIndex: blocks.length - 1, partIndex: nextParts.length - 1 },
      };
    }
    const blocks = [...state.blocks, { kind: "run" as const, parts: [item] }];
    return {
      blocks,
      loc: { blockIndex: blocks.length - 1, partIndex: 0 },
    };
  };

  if (event.type === "tool_use") {
    const tool: Tool = { kind: "tool", seq: stored.seq, use: event, result: undefined };
    const { blocks, loc } = appendRunPart(tool);
    const openTools = new Map(state.openTools);
    openTools.set(event.id, loc);
    return { events, blocks, openTools, openHelpers: state.openHelpers };
  }

  if (event.type === "tool_result") {
    const loc = state.openTools.get(event.id);
    if (loc !== undefined) {
      const targetBlock = state.blocks[loc.blockIndex];
      if (targetBlock?.kind === "run") {
        const targetTool = targetBlock.parts[loc.partIndex];
        if (targetTool?.kind === "tool" && targetTool.result === undefined) {
          const nextParts = targetBlock.parts.slice();
          nextParts[loc.partIndex] = { ...targetTool, result: event };
          const blocks = state.blocks.slice();
          blocks[loc.blockIndex] = { kind: "run", parts: nextParts };
          const openTools = new Map(state.openTools);
          openTools.delete(event.id);
          return { events, blocks, openTools, openHelpers: state.openHelpers };
        }
      }
    }
    const { blocks } = appendRunPart({
      kind: "tool",
      seq: stored.seq,
      use: undefined,
      result: event,
    });
    return { events, blocks, openTools: state.openTools, openHelpers: state.openHelpers };
  }

  if (isHelperNote(stored)) {
    const helper = stored.event.session_id;
    const idx = state.openHelpers.get(helper);
    if (idx !== undefined) {
      const target = state.blocks[idx];
      if (target?.kind === "event") {
        const blocks = state.blocks.slice();
        blocks[idx] = { ...target, end: stored };
        return { events, blocks, openTools: state.openTools, openHelpers: state.openHelpers };
      }
    }
    const blocks = [...state.blocks, { kind: "event" as const, stored }];
    const openHelpers = new Map(state.openHelpers);
    openHelpers.set(helper, blocks.length - 1);
    return { events, blocks, openTools: state.openTools, openHelpers };
  }

  if (event.type === "assistant_thinking_summary") {
    const { blocks } = appendRunPart({ kind: "event", stored });
    return { events, blocks, openTools: state.openTools, openHelpers: state.openHelpers };
  }

  const item: EventItem = { kind: "event", stored };
  const before = isGivenNote(event) ? state.blocks.at(-2) : undefined;
  if (isGivenNote(event) && before?.kind === "event" && saysMore(event, before.stored.event)) {
    const blocks = state.blocks.slice();
    blocks[blocks.length - 2] = item;
    return { events, blocks, openTools: state.openTools, openHelpers: state.openHelpers };
  }

  return {
    events,
    blocks: [...state.blocks, item],
    openTools: state.openTools,
    openHelpers: state.openHelpers,
  };
}
