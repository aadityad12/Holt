import type { ChatEvent, StoredChatEvent } from "@holt/shared";
import { describe, expect, it } from "vitest";
import {
  appendChatEvent,
  buildChatLog,
  EMPTY_CHAT_LOG,
  toBlocks,
  toItems,
  type RunBlock,
} from "../src/chat/blocks.js";

const SESSION = "holt-0123abcd";
const HELPER = "holt-9999aaaa";

function stored(event: ChatEvent, seq: number): StoredChatEvent {
  return { session_id: SESSION, seq, ts: "2026-12-16T00:00:00Z", type: event.type, event };
}

describe("incremental chat block builder", () => {
  it("matches toBlocks(toItems(events)) across mixed turns, tools, helpers, thinking, and statuses", () => {
    const events: StoredChatEvent[] = [
      stored({ type: "user_message", text: "Fix the bug" }, 1),
      stored({ type: "status", state: "working" }, 2),
      stored({ type: "assistant_thinking_summary", summary: "Reading code" }, 3),
      stored({ type: "tool_use", id: "t1", name: "Read", input_summary: "a.ts" }, 4),
      stored({ type: "tool_use", id: "t2", name: "Grep", input_summary: "foo" }, 5),
      stored({ type: "tool_result", id: "t1", ok: true, output_summary: "ok1" }, 6),
      stored({ type: "tool_result", id: "t2", ok: false, output_summary: "err" }, 7),
      stored({ type: "tool_result", id: "orphan", ok: true, output_summary: "late" }, 8),
      stored({ type: "assistant_text", text: "Checking helper" }, 9),
      stored({ type: "note", text: "Helper started", session_id: HELPER }, 10),
      stored({ type: "tool_use", id: "t3", name: "Edit", input_summary: "a.ts" }, 11),
      stored({ type: "tool_result", id: "t3", ok: true, output_summary: "edited" }, 12),
      stored({ type: "note", text: "Helper done", session_id: HELPER, outcome: "done" }, 13),
      stored({ type: "result", duration: 1500, turns: 1, cost: 0.02 }, 14),
    ];

    const fromReplay = buildChatLog(events);
    let incremental = EMPTY_CHAT_LOG;
    for (const ev of events) {
      incremental = appendChatEvent(incremental, ev, 5000);
    }

    const reference = toBlocks(toItems(events));
    expect(fromReplay.blocks).toEqual(reference);
    expect(incremental.blocks).toEqual(reference);
  });

  it("preserves reference identity of finished runs and untouched tools when new events arrive", () => {
    const initial: StoredChatEvent[] = [
      stored({ type: "user_message", text: "Turn 1" }, 1),
      stored({ type: "tool_use", id: "r1-1", name: "Read", input_summary: "a.ts" }, 2),
      stored({ type: "tool_result", id: "r1-1", ok: true, output_summary: "a" }, 3),
      stored({ type: "tool_use", id: "r1-2", name: "Edit", input_summary: "a.ts" }, 4),
      stored({ type: "tool_result", id: "r1-2", ok: true, output_summary: "b" }, 5),
      stored({ type: "assistant_text", text: "Done turn 1" }, 6),
    ];
    let state = buildChatLog(initial);
    const firstUser = state.blocks[0];
    const firstRun = state.blocks[1] as RunBlock;
    const firstReply = state.blocks[2];

    // New status event keeps the exact same blocks array.
    const afterStatus = appendChatEvent(
      state,
      stored({ type: "status", state: "working" }, 7),
      5000,
    );
    expect(afterStatus.blocks).toBe(state.blocks);

    // Start a second run; earlier run and messages keep exact identity.
    state = appendChatEvent(
      afterStatus,
      stored({ type: "tool_use", id: "r2-1", name: "Bash", input_summary: "test" }, 8),
      5000,
    );
    expect(state.blocks[0]).toBe(firstUser);
    expect(state.blocks[1]).toBe(firstRun);
    expect(state.blocks[2]).toBe(firstReply);
    const run2Before = state.blocks[3] as RunBlock;
    const tool2a = run2Before.parts[0];

    // Add another tool_use to run 2; earlier run AND first tool of run 2 keep exact identity.
    state = appendChatEvent(
      state,
      stored({ type: "tool_use", id: "r2-2", name: "Read", input_summary: "b.ts" }, 9),
      5000,
    );
    expect(state.blocks[1]).toBe(firstRun);
    const run2Two = state.blocks[3] as RunBlock;
    expect(run2Two.parts[0]).toBe(tool2a);
    const tool2b = run2Two.parts[1];

    // Complete r2-1; earlier run AND sibling r2-2 keep exact identity.
    state = appendChatEvent(
      state,
      stored({ type: "tool_result", id: "r2-1", ok: true, output_summary: "pass" }, 10),
      5000,
    );
    expect(state.blocks[1]).toBe(firstRun);
    const run2AfterResult = state.blocks[3] as RunBlock;
    expect(run2AfterResult.parts[0]).not.toBe(tool2a);
    expect(run2AfterResult.parts[1]).toBe(tool2b);
  });

  it("rebuilds cleanly when trimming past maxEvents", () => {
    let state = EMPTY_CHAT_LOG;
    const all: StoredChatEvent[] = [
      stored({ type: "tool_use", id: "old", name: "Read", input_summary: "old.ts" }, 1),
      stored({ type: "tool_result", id: "old", ok: true, output_summary: "ok" }, 2),
      stored({ type: "user_message", text: "Second" }, 3),
      stored({ type: "assistant_text", text: "Answer" }, 4),
    ];
    for (const ev of all) {
      state = appendChatEvent(state, ev, 3);
    }
    expect(state.events).toHaveLength(3);
    expect(state.blocks).toEqual(toBlocks(toItems(all.slice(-3))));
  });

  it("replaces an earlier switch note with a given-note that says more while keeping earlier runs stable", () => {
    const events: StoredChatEvent[] = [
      stored({ type: "tool_use", id: "t1", name: "Read", input_summary: "a.ts" }, 1),
      stored({ type: "tool_result", id: "t1", ok: true, output_summary: "ok" }, 2),
      stored({ type: "note", text: "Switched to Opus" }, 3),
      stored({ type: "user_message", text: "Continue" }, 4),
      stored(
        {
          type: "note",
          text: "Switched to Opus. Handed over 2 KB",
          given: { text: "summary", provider: "claude", notes: "", left_out: 0 },
        },
        5,
      ),
    ];
    let state = buildChatLog(events.slice(0, 4));
    const runBefore = state.blocks[0];
    state = appendChatEvent(state, events[4]!, 5000);
    expect(state.blocks[0]).toBe(runBefore);
    expect(state.blocks).toEqual(toBlocks(toItems(events)));
    expect(buildChatLog(events).blocks).toEqual(state.blocks);
  });
});
