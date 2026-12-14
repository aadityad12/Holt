import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { rememberSecret, setExactSecrets } from "../src/redact.js";
import { readTranscriptArchive, writeTranscriptArchive } from "../src/sessions/archive.js";
import { redactTranscript, stripTerminalControls } from "../src/sessions/redact-transcript.js";

const token = (prefix: string, body: string): string => [prefix, body].join("");

afterEach(() => {
  setExactSecrets([]);
});

describe("stripTerminalControls", () => {
  it("drops escapes and keeps newlines and tabs", () => {
    const text = "hello\tworld\n\u001b[31mred\u001b[0m\u001b]0;title\u0007\u001bPignore\u001b\\end";
    expect(stripTerminalControls(text)).toBe("hello\tworld\nredend");
  });
});

describe("redactTranscript", () => {
  it("replaces each credential shape and a loaded secret", () => {
    const ghp = token("ghp_", "a".repeat(8));
    const pat = token("github_pat_", "b".repeat(8));
    const sk = token("sk-", "c".repeat(20));
    const akia = token("AKIA", "D".repeat(16));
    const begin = `-----BEGIN ${"RSA PRIVATE KEY"}-----`;
    const end = `-----END ${"RSA PRIVATE KEY"}-----`;
    const key = `${begin}\nline\n${end}`;
    const loaded = token("loaded-", "secret-value");
    rememberSecret(loaded);
    const raw = [
      `token ${ghp}`,
      `pat ${pat}`,
      `model ${sk}`,
      `aws ${akia}`,
      key,
      "Authorization: Bearer abc.def",
      "Cookie: session=very-secret",
      "export GITHUB_TOKEN=abc123xyz",
      `note ${loaded}`,
    ].join("\n");
    const text = redactTranscript(raw);
    for (const secret of [
      ghp,
      pat,
      sk,
      akia,
      "line",
      "abc.def",
      "very-secret",
      "abc123xyz",
      loaded,
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    expect(text).toContain("[redacted]");
    expect(text).toContain("export GITHUB_TOKEN=[redacted]");
  });
});

describe("additional transcript safety", () => {
  it("redacts headers, query parameters, escaped values and incomplete private keys", () => {
    const text = redactTranscript(
      '> Cookie: secret\nSet-Cookie: session=hidden\n?api_key=abc&token=def\nTOKEN_VALUE="escaped\\"secret"\n-----BEGIN PGP PRIVATE KEY BLOCK-----\nprivate',
    );
    for (const secret of ["secret", "hidden", "abc", "def", "private"])
      expect(text).not.toContain(secret);
  });
  it("removes escape intermediates and C1 controls", () => {
    expect(stripTerminalControls("a\x1b(Bb\x80c")).toBe("abc");
  });
  it("handles many unclosed key beginnings promptly", () => {
    const input = "-----BEGIN PRIVATE KEY-----\n".repeat(20000);
    const started = Date.now();
    expect(redactTranscript(input)).toBe("[redacted]");
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("transcript archive", () => {
  it("writes mode 0600 and reads the text back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "holt-archive-"));
    const path = await writeTranscriptArchive(
      dir,
      "holt-0123abcd",
      "hello\n",
      new Date("2026-06-01T00:00:00Z"),
    );
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(gunzipSync(readFileSync(path)).toString("utf8")).toBe("hello\n");
    await expect(readTranscriptArchive(dir, path)).resolves.toBe("hello\n");
  });
});
