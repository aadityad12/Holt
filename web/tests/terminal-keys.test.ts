import { describe, expect, it } from "vitest";
import {
  applyModifiers,
  EXTRA_KEYS,
  keySequence,
  NO_MODIFIERS,
  type ExtraKeyId,
} from "../src/terminal/keys.js";

describe("terminal extra keys and sticky modifiers", () => {
  it("lists every required key in the extra keys row", () => {
    expect(EXTRA_KEYS.map((k) => k.id)).toEqual([
      "esc",
      "tab",
      "ctrl-c",
      "up",
      "down",
      "left",
      "right",
      "home",
      "end",
      "pageup",
      "pagedown",
      "pipe",
      "tilde",
      "slash",
      "dash",
    ]);
  });

  it.each<[ExtraKeyId, string]>([
    ["esc", "\u001b"],
    ["tab", "\t"],
    ["ctrl-c", "\u0003"],
    ["up", "\u001b[A"],
    ["down", "\u001b[B"],
    ["right", "\u001b[C"],
    ["left", "\u001b[D"],
    ["home", "\u001b[H"],
    ["end", "\u001b[F"],
    ["pageup", "\u001b[5~"],
    ["pagedown", "\u001b[6~"],
    ["pipe", "|"],
    ["tilde", "~"],
    ["slash", "/"],
    ["dash", "-"],
  ])("sends exact VT/control sequence for %s", (id, expected) => {
    expect(keySequence(id, NO_MODIFIERS, false)).toBe(expected);
  });

  it("uses application cursor sequences (ESC O ...) when DECCKM is active", () => {
    expect(keySequence("up", NO_MODIFIERS, true)).toBe("\u001bOA");
    expect(keySequence("down", NO_MODIFIERS, true)).toBe("\u001bOB");
    expect(keySequence("right", NO_MODIFIERS, true)).toBe("\u001bOC");
    expect(keySequence("left", NO_MODIFIERS, true)).toBe("\u001bOD");
    expect(keySequence("home", NO_MODIFIERS, true)).toBe("\u001bOH");
    expect(keySequence("end", NO_MODIFIERS, true)).toBe("\u001bOF");
  });

  it("encodes sticky Ctrl and Alt with cursor and page keys", () => {
    expect(keySequence("up", { ctrl: true, alt: false })).toBe("\u001b[1;5A");
    expect(keySequence("left", { ctrl: false, alt: true })).toBe("\u001b[1;3D");
    expect(keySequence("pageup", { ctrl: true, alt: true })).toBe("\u001b[5;7~");
    expect(keySequence("esc", { ctrl: false, alt: true })).toBe("\u001b\u001b");
    expect(keySequence("ctrl-c", { ctrl: true, alt: true })).toBe("\u0003");
  });

  it("applies sticky Ctrl and Alt to typed characters and leaves pastes untouched", () => {
    expect(applyModifiers("c", { ctrl: true, alt: false })).toBe("\u0003");
    expect(applyModifiers("C", { ctrl: true, alt: false })).toBe("\u0003");
    expect(applyModifiers(" ", { ctrl: true, alt: false })).toBe("\u0000");
    expect(applyModifiers("?", { ctrl: true, alt: false })).toBe("\u007f");
    expect(applyModifiers("x", { ctrl: false, alt: true })).toBe("\u001bx");
    expect(applyModifiers("c", { ctrl: true, alt: true })).toBe("\u001b\u0003");
    expect(applyModifiers("ls -la", { ctrl: true, alt: true })).toBe("ls -la");
    expect(applyModifiers("a", NO_MODIFIERS)).toBe("a");
  });
});
