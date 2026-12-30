import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : [path];
  });
}

const files = sourceFiles(SRC).map((path) => ({
  name: relative(SRC, path),
  text: readFileSync(path, "utf8"),
}));

describe("server/src", () => {
  it("has source files to check", () => {
    expect(files.map((file) => file.name)).toContain(join("identity", "tailscale.ts"));
    expect(files.length).toBeGreaterThan(20);
  });

  it("never names the all-addresses listener (grep -r 0.0.0.0 server/src)", () => {
    for (const file of files) {
      expect(file.text.includes("0.0.0.0"), file.name).toBe(false);
    }
  });

  it("mentions Tailscale only in identity/tailscale.ts, apart from the config key and that module's import", () => {
    const mentions = files
      .filter((file) => file.name !== join("identity", "tailscale.ts"))
      .filter((file) =>
        /tailscale/i.test(
          file.text
            .replaceAll("tailscale_login", "")
            .replaceAll('from "./identity/tailscale.js"', ""),
        ),
      )
      .map((file) => file.name);
    expect(mentions).toEqual([]);
  });

  it("imports the Tailscale module from one place only (start-up)", () => {
    const importers = files
      .filter((file) => file.text.includes("identity/tailscale.js"))
      .map((file) => file.name);
    expect(importers).toEqual(["runtime.ts"]);
  });

  it("never reads the Tailscale-User-* headers", () => {
    for (const file of files) {
      expect(/headers\[\s*["']tailscale-user/i.test(file.text), file.name).toBe(false);
      expect(/\.get\(\s*["']tailscale-user/i.test(file.text), file.name).toBe(false);
    }
  });
});

it("keeps the chat core and shared events independent of the app", () => {
  const chat = files.filter((file) =>
    file.name.startsWith(`chat${process.platform === "win32" ? "\\" : "/"}`),
  );
  expect(chat.length).toBeGreaterThan(0);
  const events = readFileSync(join(SRC, "../../shared/src/events.ts"), "utf8");
  for (const file of [...chat, { name: "shared/src/events.ts", text: events }]) {
    expect(/scout|briefing|issue|pull request/i.test(file.text), file.name).toBe(false);
  }
});

it("keeps Applier behind its routes and the core's private document session service", () => {
  const app = files.filter((file) => file.name.startsWith("applier/"));
  expect(app.length).toBeGreaterThan(0);
  for (const file of app) {
    const imports = [...file.text.matchAll(/from "\.\.\/([^"]+)"/g)].map((match) => match[1]);
    expect(
      imports.every((name) =>
        [
          "audit.js",
          "auth/rules.js",
          "db.js",
          "limits/quota.js",
          "sessions/private-documents.js",
        ].includes(name ?? ""),
      ),
      file.name,
    ).toBe(true);
    // The LaTeX compiler is a socket of its own (docs/threat-model.md, "Compiling LaTeX").
    const text =
      file.name === "applier/latex/compiler.ts"
        ? file.text.replace('import { connect } from "node:net";', "")
        : file.text;
    expect(/node:(?:child_process|https?|net)|\bfetch\s*\(/.test(text), file.name).toBe(false);
  }
  expect(
    files
      .filter((file) => file.text.includes('from "./applier/'))
      .map(({ name }) => name)
      .sort(),
  ).toEqual(["http.ts", "runtime.ts"]);
  expect(files.find(({ name }) => name === "sessions/private-documents.ts")?.text).not.toMatch(
    /applier|scout/i,
  );
});

it("keeps usage and metrics decoupled from OSS Scout specifics", () => {
  const decoupled = files.filter(
    (file) =>
      file.name.startsWith(`usage${process.platform === "win32" ? "\\" : "/"}`) ||
      file.name.startsWith(`metrics${process.platform === "win32" ? "\\" : "/"}`),
  );
  expect(decoupled.length).toBeGreaterThan(0);
  for (const file of decoupled) {
    expect(/oss-scout|scout/i.test(file.text), file.name).toBe(false);
  }
});
