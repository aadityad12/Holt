import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "./helpers.js";

const SCRIPT = fileURLToPath(new URL("../../scripts/check-contract.sh", import.meta.url));
const VENDORED = fileURLToPath(new URL("../src/contract/act-dispatch.json", import.meta.url));

function run(url: string) {
  return spawnSync(SCRIPT, [], {
    env: { PATH: process.env["PATH"], CONTRACT_URL: url },
    encoding: "utf8",
    timeout: 20_000,
  });
}

function copy(text: string): string {
  const path = join(makeTempDir(), "act-dispatch.json");
  writeFileSync(path, text);
  return pathToFileURL(path).href;
}

describe("scripts/check-contract.sh", () => {
  const text = readFileSync(VENDORED, "utf8");

  it("passes against a copy that matches byte for byte", () => {
    const result = run(copy(text));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("matches");
  });

  it.each([
    ["one changed character", text.replace('"contract_version": 1', '"contract_version": 2')],
    ["a missing last newline", text.trimEnd()],
  ])("fails on %s and shows the difference", (_label, changed) => {
    expect(changed).not.toBe(text);
    const result = run(copy(changed));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("differs from");
    expect(result.stderr).toMatch(/^[-+]/m);
  });

  it("fails when the file cannot be downloaded", () => {
    const result = run(pathToFileURL(join(makeTempDir(), "missing.json")).href);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("could not download");
  });

  it("does not fetch over plain http, even from a server that has the file", async () => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.end(text);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/act-dispatch.json`;
      // Not spawnSync, which would stop this process from serving.
      const child = spawn(SCRIPT, [], {
        env: { PATH: process.env["PATH"], CONTRACT_URL: url },
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 20_000,
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const [status] = await once(child, "close");
      expect(status).toBe(1);
      // curl's refusal of the protocol, not a failed connection.
      expect(stderr).toMatch(/curl: \(1\) .*[Pp]rotocol "?http"?.*(disabled|not supported)/);
      expect(stderr).toContain("could not download");
      expect(requests).toBe(0);
    } finally {
      server.close();
    }
  });
});
