// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGuardedTerminal, TerminalStreamSanitizer } from "../src/terminal/guards.js";
import {
  activateLink,
  HTTPS_LINK_REGEX,
  safeHttpsLink,
  type LinkEnvironment,
} from "../src/terminal/links.js";

function writeToTerminal(
  term: ReturnType<typeof createGuardedTerminal>,
  data: string,
): Promise<void> {
  return new Promise((resolve) => {
    term.write(data, resolve);
  });
}

function readAllLines(term: ReturnType<typeof createGuardedTerminal>): string {
  const lines: string[] = [];
  for (let row = 0; row < term.buffer.active.length; row += 1) {
    const line = term.buffer.active.getLine(row);
    if (line !== undefined) {
      lines.push(line.translateToString(true));
    }
  }
  return lines.join("\n").trim();
}

describe("terminal security guards (OSC 52, DCS tmux, and links)", () => {
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalClipboard !== undefined) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("swallows OSC 52 clipboard writes (BEL and ST) without touching navigator.clipboard", async () => {
    const writeText = vi.fn(async () => {});
    const write = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText, write },
    });

    const term = createGuardedTerminal();
    try {
      await writeToTerminal(term, "\u001b]52;c;SGVsbG8=\u0007");
      await writeToTerminal(term, "\u001b]52;c;d29ybGQ=\u001b\\");
      await writeToTerminal(term, "after");

      expect(writeText).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(readAllLines(term)).toBe("after");
    } finally {
      term.dispose();
    }
  });

  it("swallows tmux DCS passthrough sequences without touching clipboard or leaking text", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const term = createGuardedTerminal();
    try {
      // Plain tmux DCS passthrough and one wrapping a doubled-ESC OSC 52 payload.
      await writeToTerminal(term, "\u001bPtmux;secret\u001b\\");
      await writeToTerminal(term, "\u001bPtmux;\u001b\u001b]52;c;SGVsbG8=\u0007\u001b\\");
      await writeToTerminal(term, "ok");

      expect(writeText).not.toHaveBeenCalled();
      expect(readAllLines(term)).toBe("ok");
    } finally {
      term.dispose();
    }
  });

  it("sanitizes split control sequences including doubled escapes", async () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const term = createGuardedTerminal();
    const sanitizer = new TerminalStreamSanitizer();
    const sequences = [
      "\x1b]52;c;secret\x07",
      "\x1b]52;c;secret\x1b\\",
      "\x1bPtmux;\x1b\x1b[31mLEAKED\x1b\x1b[0m\x1b\\",
      "\x1bPtmux;\x1b\x1b]52;c;secret\x1b\x1b\\\x1b\\",
      "\x9d52;c;secret\x9c",
      "\x90tmux;secret\x9c",
      "\xc2\x9d52;c;secret\xc2\x9c",
      "\xc2\x90tmux;\xe2\x9c\x93LEAKED\xc2\x9c",
    ];
    try {
      for (const sequence of sequences) {
        for (const char of sequence) {
          const bytes = sanitizer.write(Uint8Array.of(char.charCodeAt(0)));
          await new Promise<void>((resolve) => term.write(bytes, resolve));
        }
      }
      await new Promise<void>((resolve) =>
        term.write(sanitizer.write(new TextEncoder().encode("safe")), resolve),
      );
      expect(readAllLines(term)).toBe("safe");
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      term.dispose();
    }
  });

  it("aborts unclosed OSC 52 or tmux DCS on ESC+non-backslash, CAN, and SUB without hiding later output", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const sanitizer = new TerminalStreamSanitizer();

    const afterEsc = dec.decode(sanitizer.write(enc.encode("\x1b]52;c;QUJD\x1b[31mhello")));
    expect(afterEsc).toBe("\x1b[31mhello");
    expect(dec.decode(sanitizer.write(enc.encode(" more")))).toBe(" more");

    const afterCan = dec.decode(sanitizer.write(enc.encode("\x1b]52;c;QUJD\x18visible")));
    expect(afterCan).toBe("visible");

    const afterSub = dec.decode(sanitizer.write(enc.encode("\x1bPtmux;unclosed\x1aafter-sub")));
    expect(afterSub).toBe("after-sub");

    const afterSingleEscInTmux = dec.decode(
      sanitizer.write(enc.encode("\x1bPtmux;\x1b\x1b[31mhidden\x1b[0mshown")),
    );
    expect(afterSingleEscInTmux).toBe("\x1b[0mshown");
  });

  it("never asks or opens javascript:, http:, data:, file:, or credentialed links", () => {
    const env: LinkEnvironment = {
      confirm: vi.fn(() => true),
      open: vi.fn(),
    };

    for (const link of [
      "javascript:alert(1)",
      "http://example.com",
      "http://example.com/path",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "https://user:pass@example.com/secret",
      "https://example.com/\u0007",
      "",
    ]) {
      expect(safeHttpsLink(link), link).toBeUndefined();
      expect(activateLink(link, env), link).toBe(false);
    }

    expect(env.confirm).not.toHaveBeenCalled();
    expect(env.open).not.toHaveBeenCalled();
    expect(HTTPS_LINK_REGEX.test("javascript:alert(1)")).toBe(false);
    expect(HTTPS_LINK_REGEX.test("http://example.com")).toBe(false);
    expect(HTTPS_LINK_REGEX.test("https://example.com/ok")).toBe(true);
  });

  it("leaves trailing sentence punctuation out of detected links", () => {
    for (const mark of [".", ",", ";", ":", ")", "]"]) {
      expect(`See https://example.com/path${mark}`.match(HTTPS_LINK_REGEX)?.[0]).toBe(
        "https://example.com/path",
      );
    }
  });

  it("prompts for confirmation before opening https:// links with noopener,noreferrer", () => {
    const deniedEnv: LinkEnvironment = {
      confirm: vi.fn(() => false),
      open: vi.fn(),
    };
    expect(activateLink("https://example.com", deniedEnv)).toBe(false);
    expect(deniedEnv.confirm).toHaveBeenCalledTimes(1);
    expect(deniedEnv.confirm).toHaveBeenCalledWith(expect.stringContaining("https://example.com/"));
    expect(deniedEnv.open).not.toHaveBeenCalled();

    const acceptedEnv: LinkEnvironment = {
      confirm: vi.fn(() => true),
      open: vi.fn(),
    };
    expect(activateLink("https://example.com", acceptedEnv)).toBe(true);
    expect(acceptedEnv.confirm).toHaveBeenCalledTimes(1);
    expect(acceptedEnv.open).toHaveBeenCalledWith(
      "https://example.com/",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("enforces the same https:// confirmation gate in the terminal linkHandler (OSC 8)", () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    const term = createGuardedTerminal();
    try {
      const activate = term.options.linkHandler?.activate;
      expect(activate).toBeTypeOf("function");

      const range = { start: { x: 1, y: 1 }, end: { x: 20, y: 1 } };
      activate?.(new MouseEvent("click"), "javascript:alert(1)", range);
      activate?.(new MouseEvent("click"), "http://example.com", range);
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();

      activate?.(new MouseEvent("click"), "https://example.com", range);
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener,noreferrer");
    } finally {
      term.dispose();
    }
  });
});
