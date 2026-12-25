/**
 * Nothing of the demo is part of what a release ships or an install starts, and nothing in
 * Holt can turn it on: the demo is reached only through `pnpm demo`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { configSchema } from "../../server/src/config.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    if (name === "node_modules" || name === "dist" || name === "__pycache__") return [];
    const path = join(dir, name);
    return statSync(join(ROOT, path)).isDirectory() ? files(path) : [path];
  });
}

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("the release and the install", () => {
  it("the deploy and release scripts never name the demo", () => {
    const shipped = [...files("deploy"), ...files("scripts")].filter(
      (path) =>
        !path.startsWith(join("deploy", "tests")) && !path.startsWith(join("scripts", "tests")),
    );
    expect(shipped.length).toBeGreaterThan(10);
    for (const path of shipped) {
      expect(read(path), path).not.toMatch(/\bdemo\b|@holt\/demo|HOLT_DEMO/i);
    }
  });

  it("Holt's code never imports the demo", () => {
    for (const path of [
      ...files(join("server", "src")),
      ...files(join("web", "src")),
      ...files(join("shared", "src")),
    ]) {
      expect(read(path), path).not.toMatch(/from ["'][./]*\/demo\/|@holt\/demo/);
    }
  });

  it("no package Holt installs depends on the demo", () => {
    for (const path of [
      "server/package.json",
      "shared/package.json",
      "web/package.json",
      "package.json",
    ]) {
      const pkg = JSON.parse(read(path)) as Record<string, Record<string, string> | undefined>;
      expect({ ...pkg["dependencies"], ...pkg["devDependencies"] }, path).not.toHaveProperty(
        "@holt/demo",
      );
    }
    expect(JSON.parse(read("server/tsconfig.build.json"))).toMatchObject({ include: ["src"] });
  });

  it("the server has no setting, variable or flag for the demo", () => {
    expect(Object.keys(configSchema.shape).join(" ")).not.toMatch(/demo/i);
    for (const path of files(join("server", "src"))) {
      expect(read(path), path).not.toMatch(/HOLT_DEMO|\bdemo\b/i);
    }
  });

  it("only a demo build of the web app reads the demo switch", () => {
    const readers = files(join("web", "src")).filter((path) =>
      read(path).includes("VITE_HOLT_DEMO"),
    );
    expect(readers.map((path) => relative("web/src", path)).sort()).toEqual([
      join("components", "DemoLabel.tsx"),
      "demo-env.d.ts",
    ]);
  });
});
