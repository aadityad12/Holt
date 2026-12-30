import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function runDemo(args: string[]) {
  const argv = ["--conditions=development", "--import", "tsx", main, ...args];
  return spawnSync(process.execPath, argv, { encoding: "utf8", timeout: 30_000 });
}

describe("demo command help", () => {
  it.each([["--help"], ["-h"]])("%s prints usage and exits without building", (flag) => {
    const result = runDemo([flag]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: pnpm demo [--port <port>]");
    expect(result.stdout).toContain("0-65535");
    expect(result.stdout).toContain("any free port");
    expect(result.stdout).toContain("Ctrl+C");
    expect(result.stdout).not.toContain("Building the web app");
  });

  it("still rejects an invalid port and unknown flags", () => {
    const badPort = runDemo(["--port", "70000"]);
    expect(badPort.status).toBe(1);
    expect(badPort.stderr).toContain("--port must be a port number");

    const unknown = runDemo(["--nope"]);
    expect(unknown.status).not.toBe(0);
  });
});
