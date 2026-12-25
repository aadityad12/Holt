import { describe, expect, it } from "vitest";
import {
  CHAT_EVENT_TYPES,
  CHAT_INPUT_SUMMARY_MAX_BYTES,
  CHAT_MAX_STORED_EVENTS,
  CHAT_OUTPUT_SUMMARY_MAX_BYTES,
  chatClientMessageSchema,
  chatEventSchema,
  chatModelChoiceSchema,
  chatPath,
  chatServerMessageSchema,
  isChatEffort,
  isSafeModelName,
  sessionSchema,
  startSessionRequestSchema,
  storedChatEventSchema,
  truncateUtf8,
  type ChatEvent,
} from "../src/index.js";

const EVENTS: ChatEvent[] = [
  { type: "user_message", text: "hi" },
  { type: "assistant_text", text: "hello" },
  {
    type: "assistant_text",
    text: "hello",
    model: "claude-opus-5-5",
    provider: "claude",
    effort: "high",
  },
  { type: "assistant_thinking_summary", summary: "thinking" },
  { type: "tool_use", id: "t1", name: "Bash", input_summary: "ls" },
  { type: "tool_use", id: "t2", name: "Edit", input_summary: "{}", diff: "-a\n+b" },
  { type: "tool_result", id: "t1", ok: false, output_summary: "no" },
  { type: "permission_request", id: "p1", tool: "Bash", input_summary: "rm" },
  { type: "status", state: "working" },
  { type: "result", duration: 1200, turns: 2 },
  { type: "result", cost: 0.25, duration: 1, turns: 0, model: "claude-opus-5-5" },
  { type: "error", message: "boom" },
  { type: "note", text: "Started on o/r#1" },
  {
    type: "chat_message",
    direction: "in",
    session_id: "holt-0123abcd",
    title: "Another chat",
    text: "I change src/a.ts now.",
  },
];

describe("chat events", () => {
  it("accepts every kind of event, and the list names them all", () => {
    for (const event of EVENTS) {
      expect(chatEventSchema.parse(event)).toEqual(event);
    }
    expect([...new Set(EVENTS.map((e) => e.type))].sort()).toEqual([...CHAT_EVENT_TYPES].sort());
  });

  it("refuses an unknown type, a missing field, a wrong type and an extra key", () => {
    for (const bad of [
      { type: "mystery" },
      { type: "assistant_text" },
      { type: "assistant_text", text: 1 },
      { type: "assistant_text", text: "x", extra: true },
      { type: "tool_use", id: "t", name: "n" },
      { type: "tool_result", id: "t", ok: "yes", output_summary: "" },
      { type: "result", duration: -1, turns: 1 },
      { type: "result", duration: 1, turns: 1.5 },
      { type: "result", cost: -1, duration: 1, turns: 1 },
      "text",
      null,
    ]) {
      expect(chatEventSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("wraps an event with its session, number and time, and the type must agree", () => {
    const ok = {
      session_id: "holt-0a0a0a0a",
      seq: 1,
      ts: "2026-12-16T00:00:00.000Z",
      type: "assistant_text",
      event: { type: "assistant_text", text: "x" },
    };
    expect(storedChatEventSchema.parse(ok)).toEqual(ok);
    expect(storedChatEventSchema.safeParse({ ...ok, type: "error" }).success).toBe(false);
    expect(storedChatEventSchema.safeParse({ ...ok, seq: 0 }).success).toBe(false);
    expect(storedChatEventSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });

  it("has the limits the issue sets", () => {
    expect(CHAT_INPUT_SUMMARY_MAX_BYTES).toBe(2048);
    expect(CHAT_OUTPUT_SUMMARY_MAX_BYTES).toBe(4096);
    expect(CHAT_MAX_STORED_EVENTS).toBe(5000);
  });
});

describe("chat socket messages", () => {
  const stored = {
    session_id: "holt-0a0a0a0a",
    seq: 2,
    ts: "2026-12-16T00:00:00.000Z",
    type: "status",
    event: { type: "status", state: "idle" },
  };

  it("accepts the four frames the server sends", () => {
    for (const message of [
      {
        type: "replay",
        session_id: "holt-0a0a0a0a",
        events: [stored],
        status: "idle",
        queued_count: 0,
      },
      {
        type: "replay",
        session_id: "holt-0a0a0a0a",
        events: [],
        status: "starting",
        queued_count: 3,
      },
      { type: "event", event: stored },
      { type: "status", state: "working", queued_count: 1 },
      { type: "error", reason: "queue_full" },
    ]) {
      expect(chatServerMessageSchema.parse(message)).toEqual(message);
    }
  });

  it("refuses a frame of the server that is not one", () => {
    for (const bad of [
      { type: "replay", session_id: "x", events: [{ nope: 1 }], status: "idle", queued_count: 0 },
      { type: "replay", session_id: "x", events: [], status: "idle", queued_count: -1 },
      { type: "event" },
      { type: "status", state: "idle" },
      { type: "error", reason: "x".repeat(101) },
      { type: "hello" },
    ]) {
      expect(chatServerMessageSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("accepts the two frames a viewer sends, and nothing else", () => {
    expect(chatClientMessageSchema.parse({ type: "user_message", text: "hi" })).toEqual({
      type: "user_message",
      text: "hi",
    });
    expect(chatClientMessageSchema.parse({ type: "cancel" })).toEqual({ type: "cancel" });
    for (const bad of [
      { type: "user_message", text: "" },
      { type: "user_message" },
      { type: "user_message", text: "x", extra: 1 },
      { type: "cancel", extra: 1 },
      { type: "input", data: "x" },
    ]) {
      expect(chatClientMessageSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("names the socket of a session", () => {
    expect(chatPath("holt-0a0a0a0a")).toBe("/ws/chat/holt-0a0a0a0a");
    expect(chatPath("a/b")).toBe("/ws/chat/a%2Fb");
  });
});

describe("truncateUtf8", () => {
  it("leaves short text alone and cuts long text on a character boundary", () => {
    expect(truncateUtf8("abc", 3)).toEqual({ text: "abc", truncated: false, bytes: 3 });
    const cut = truncateUtf8("あいう", 7);
    expect(cut).toEqual({ text: "あい", truncated: true, bytes: 9 });
    expect(truncateUtf8("😀😀", 5).text).toBe("😀");
    expect(truncateUtf8("😀", 3).text).toBe("");
  });
});

describe("the kind of a session", () => {
  const base = {
    id: "holt-0a0a0a0a",
    key: "o/r#1",
    slug: "o__r__1",
    repo: "o/r",
    mode: "draft",
    provider: "claude",
    title: null,
    tmux_name: "holt-0a0a0a0a",
    status: "running",
    started_at: "t",
    agent_started_at: null,
    ended_at: null,
    exit_code: null,
    end_reason: null,
    started_by: "owner",
    unattended_since: null,
    own_changed: false,
    own_changed_at: null,
    own_banner: null,
    viewers: 0,
  };

  it("is optional in a session, so an older answer still parses", () => {
    expect(sessionSchema.parse(base).kind).toBeUndefined();
    expect(sessionSchema.parse({ ...base, kind: "chat" }).kind).toBe("chat");
    expect(sessionSchema.safeParse({ ...base, kind: "video" }).success).toBe(false);
  });

  it("may be asked for when a session starts, and nothing else may be added", () => {
    const key = "o/r#1";
    expect(startSessionRequestSchema.parse({ key, provider: "claude" })).toEqual({
      key,
      provider: "claude",
    });
    expect(
      startSessionRequestSchema.parse({ key, provider: "claude", kind: "chat" }),
    ).toMatchObject({ kind: "chat" });
    expect(
      startSessionRequestSchema.safeParse({ key, provider: "claude", kind: "x" }).success,
    ).toBe(false);
    expect(
      startSessionRequestSchema.safeParse({ key, provider: "claude", mode: "own" }).success,
    ).toBe(false);
    expect(
      startSessionRequestSchema.parse({
        key,
        provider: "claude",
        kind: "chat",
        model: "claude-opus-5-5",
        effort: "high",
      }),
    ).toEqual({
      key,
      provider: "claude",
      kind: "chat",
      model: "claude-opus-5-5",
      effort: "high",
    });
    expect(
      startSessionRequestSchema.safeParse({
        key,
        provider: "claude",
        model: "--dangerously-skip-permissions",
      }).success,
    ).toBe(false);
  });

  it("validates safe model names, effort levels, set_model frames, and stream frames", () => {
    expect(isSafeModelName("opus")).toBe(true);
    expect(isSafeModelName("claude-haiku-4-5-20251001")).toBe(true);
    expect(isSafeModelName("gpt-5.4")).toBe(true);
    // Claude Code's long-context suffix, and no other bracket.
    expect(isSafeModelName("sonnet[1m]")).toBe(true);
    expect(isSafeModelName("sonnet[1m] --bare")).toBe(false);
    expect(isSafeModelName("sonnet[2m]")).toBe(false);
    expect(isSafeModelName("--model")).toBe(false);
    expect(isSafeModelName("-p")).toBe(false);
    expect(isSafeModelName("opus --flag")).toBe(false);
    expect(isChatEffort("xhigh")).toBe(true);
    expect(isChatEffort("turbo")).toBe(false);
    expect(
      chatModelChoiceSchema.parse({ provider: "claude", model: "sonnet", effort: "medium" }),
    ).toEqual({ provider: "claude", model: "sonnet", effort: "medium" });
    expect(
      chatClientMessageSchema.parse({
        type: "set_model",
        provider: "claude",
        model: "opus",
        effort: "max",
      }),
    ).toEqual({ type: "set_model", provider: "claude", model: "opus", effort: "max" });
    expect(chatServerMessageSchema.parse({ type: "stream", text: "partial" })).toEqual({
      type: "stream",
      text: "partial",
    });
  });
});
