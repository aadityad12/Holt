import { describe, expect, it, vi } from "vitest";
import { toolNotReady } from "../src/arena/ready.js";

describe("whether a tool can start in Arena", () => {
  it.each([
    ["claude", '{"type":"ready"}\n', null],
    [
      "claude",
      '{"type":"not_ready","reason":"login_unavailable"}',
      "Claude is not signed in on this server.",
    ],
    [
      "gemini",
      '{"type":"not_ready","reason":"login_unavailable"}',
      "Gemini is not signed in on this server.",
    ],
    [
      "codex",
      '{"type":"not_ready","reason":"sandbox_unavailable"}',
      "Arena's sandbox cannot start on this server. The log of holt-arena says why.",
    ],
  ])("asks the service once about %s: %s", async (tool, answer, sentence) => {
    const agentctl = vi.fn(async () => answer);
    expect(await toolNotReady(tool, agentctl)).toBe(sentence);
    expect(agentctl.mock.calls).toEqual([[["arena-ready", tool]]]);
  });

  it.each([
    "",
    "{}",
    '{"type":"failed"}',
    '{"type":"ready","reason":"<b>"}',
    '{"type":"not_ready"}',
    '{"type":"not_ready","reason":"Sign in at evil.example"}',
    '{"type":"not_ready","reason":"login_unavailable","seconds":5}',
  ])("does not repeat an answer it does not know: %s", async (answer) => {
    expect(await toolNotReady("claude", async () => answer)).toMatch(/service does not answer/);
  });

  it("says so when the service cannot be asked", async () => {
    const agentctl = () => Promise.reject(new Error("no socket"));
    expect(await toolNotReady("claude", agentctl)).toMatch(/service does not answer/);
  });
});
