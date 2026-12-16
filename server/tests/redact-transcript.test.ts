import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { rememberSecret, setExactSecrets } from "../src/redact.js";
import {
  archiveExists,
  isArchivePath,
  MAX_TRANSCRIPT_BYTES,
  readTranscriptArchive,
  writeTranscriptArchive,
} from "../src/sessions/archive.js";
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
  it("replaces each credential shape and a loaded secret", async () => {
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
    const text = await redactTranscript(raw);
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
  it("redacts headers, query parameters, escaped values and incomplete private keys", async () => {
    const text = await redactTranscript(
      '> Cookie: secret\nSet-Cookie: session=hidden\n?api_key=abc&token=def\nTOKEN_VALUE="escaped\\"secret"\n-----BEGIN PGP PRIVATE KEY BLOCK-----\nprivate',
    );
    for (const secret of ["secret", "hidden", "abc", "def", "private"])
      expect(text).not.toContain(secret);
  });
  it("removes escape intermediates and C1 controls", () => {
    expect(stripTerminalControls("a\x1b(Bb\x80c")).toBe("abc");
  });
  it("handles many unclosed key beginnings promptly", async () => {
    const input = "-----BEGIN PRIVATE KEY-----\n".repeat(20000);
    const started = Date.now();
    await expect(redactTranscript(input)).resolves.toBe("[redacted]");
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

describe("cursor movements", () => {
  it("keeps words apart along a line and between lines", () => {
    expect(stripTerminalControls("a\x1b[1Cb\x1b[2;3Hc\x1b[4;5fd\x1b[9Ge")).toBe("a b c d e");
    expect(stripTerminalControls("a\x1b[2Bb\x1b[Ac\x1bEd\re\r\nf")).toBe("a\nb\nc\nd\ne\nf");
    expect(stripTerminalControls("a\x9b3Cb")).toBe("a b");
  });

  it("does not hide a key header or an assignment from the redactor", async () => {
    const header = ["BEGIN", "OPENSSH", "PRIVATE", "KEY"].join("\x1b[1C");
    const end = "-----END OPENSSH PRIVATE KEY-----";
    await expect(redactTranscript(`-----${header}-----\nbody\n${end}\n`)).resolves.toBe(
      "[redacted]\n",
    );
    await expect(redactTranscript("$\x1b[5;3HGITHUB_TOKEN=abc123xyz")).resolves.toBe(
      "$ GITHUB_TOKEN=[redacted]",
    );
  });
});

describe("unclosed and oversized control strings", () => {
  it.each(["\x1b]0;title", "\x1bPpayload"])("keeps what follows %j", (opened) => {
    expect(stripTerminalControls(`${opened}\nrest\x1b]0;t\x07!`)).toContain("\nrest!");
    expect(stripTerminalControls(`${opened} tail`)).toContain("tail");
  });

  it("does not drop more than the bound", () => {
    const long = "x".repeat(70_000);
    expect(stripTerminalControls(`\x1b]${long}\x07end`)).toBe(`${long}end`);
  });

  it("stays fast over many of them", () => {
    const started = Date.now();
    stripTerminalControls("\x1b]".repeat(200_000));
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("more credential shapes", () => {
  it.each([
    "Bearer zq81-opaque.value",
    "Authorization: Basic zq81opaque==",
    "Authorization: token zq81opaque",
    '"Authorization": "Bearer zq81opaque"',
    'URL="https://example.com/?api_key=zq81opaque"',
    'CMD="API_KEY=zq81opaque"',
    "CMD='x DB_PASS=zq81opaque'",
    'CMD="API_KEY=\\"zq81opaque\\""',
    "A=B=MYSQL_PWD=zq81opaque",
    "NPM_AUTH=zq81opaque",
    "AWS_CREDENTIAL_FILE=zq81opaque",
    "curl --password=zq81opaque",
    "-----BEGIN PKCS8 PRIVATE KEY-----\nzq81opaque\n-----END PKCS8 PRIVATE KEY-----",
  ])("redacts %j", async (line) => {
    const text = await redactTranscript(`before\n${line}\nafter`);
    expect(text).not.toContain("zq81");
    expect(text).toContain("before\n");
    expect(text).toContain("\nafter");
  });

  it("leaves an ordinary assignment as it is", async () => {
    await expect(redactTranscript('URL="https://example.com/?page=2"')).resolves.toBe(
      'URL="https://example.com/?page=2"',
    );
  });

  it("gives the event loop turns over a large transcript, and loses nothing", async () => {
    const lines = "an ordinary line of output\n".repeat(80_000);
    let turns = 0;
    let done = false;
    const count = (): void => {
      turns += 1;
      if (!done) setImmediate(count);
    };
    setImmediate(count);
    const text = await redactTranscript(`${lines}API_KEY=zq81opaque\n`);
    done = true;
    expect(turns).toBeGreaterThan(8);
    expect(text).toBe(`${lines}API_KEY=[redacted]\n`);
  });
});

describe("archive safety", () => {
  const now = new Date("2026-06-01T00:00:00Z");
  const fresh = (): string => mkdtempSync(join(tmpdir(), "holt-archive-"));

  it("accepts only <year>/<id8>.log.gz inside the archive directory", () => {
    expect(isArchivePath("/a", "/a/2026/0123abcd.log.gz")).toBe(true);
    for (const stored of [
      "a/2026/0123abcd.log.gz",
      "/a/2026/../2026/0123abcd.log.gz",
      "/a/../b/2026/0123abcd.log.gz",
      "/b/2026/0123abcd.log.gz",
      "/a/0123abcd.log.gz",
      "/a/2026/x/0123abcd.log.gz",
      "/a/year/0123abcd.log.gz",
      "/a/2026/0123ABCD.log.gz",
      "/a/2026/notes.txt",
    ]) {
      expect(isArchivePath("/a", stored), stored).toBe(false);
    }
  });

  it("refuses a symlinked file and a symlinked year folder", async () => {
    const dir = fresh();
    const real = await writeTranscriptArchive(dir, "holt-0123abcd", "hello\n", now);
    const link = join(dir, "2026", "89abcdef.log.gz");
    symlinkSync(real, link);
    mkdirSync(join(dir, "other"));
    symlinkSync(join(dir, "2026"), join(dir, "2025"));
    for (const stored of [link, join(dir, "2025", "0123abcd.log.gz")]) {
      await expect(readTranscriptArchive(dir, stored), stored).resolves.toBeUndefined();
      await expect(archiveExists(dir, stored), stored).resolves.toBe(false);
    }
    await expect(archiveExists(dir, real)).resolves.toBe(true);
  });

  it("refuses an archive that expands past the bound", async () => {
    const dir = fresh();
    mkdirSync(join(dir, "2026"));
    const bomb = join(dir, "2026", "0123abcd.log.gz");
    writeFileSync(bomb, gzipSync(Buffer.alloc(MAX_TRANSCRIPT_BYTES + 1)));
    await expect(readTranscriptArchive(dir, bomb)).resolves.toBeUndefined();
  });

  it.each([0, 1, 2, 3])("truncates between characters (offset %i)", async (offset) => {
    const marker = "\n[truncated]\n";
    const text = "a".repeat(offset) + "\u{1f600}".repeat(MAX_TRANSCRIPT_BYTES / 4 + 1);
    const path = await writeTranscriptArchive(fresh(), "holt-0123abcd", text, now);
    const bytes = gunzipSync(readFileSync(path));
    const stored = bytes.toString("utf8");
    expect(bytes.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_BYTES);
    // Never more than the unfinished character is lost.
    expect(bytes.length).toBeGreaterThan(MAX_TRANSCRIPT_BYTES - 4);
    expect(stored.endsWith(marker)).toBe(true);
    expect(stored).not.toContain("\ufffd");
  });
});
