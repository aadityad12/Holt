import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../check-no-owner-literals.sh", import.meta.url));
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** The check, on a tree with only these files. */
function check(files) {
  const root = mkdtempSync(join(tmpdir(), "holt-literals-"));
  made.push(root);
  for (const folder of ["server/src", "web/src", "shared/src", "agent-runner", "deploy/systemd"]) {
    mkdirSync(join(root, folder), { recursive: true });
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), `first line\n${text}\n`);
  }
  return spawnSync("bash", [script, root], { encoding: "utf8" });
}

test("the repository as it is passes", () => {
  const result = spawnSync("bash", [script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("a planted literal fails, by file and line, in every folder", () => {
  for (const [path, text] of [
    ["server/src/config.ts", 'const DATA_REPO = "aadityad12/oss-scout-data";'],
    ["server/src/deep/er/x.ts", 'const BRANCH = "claude/scout-data";'],
    ["web/src/App.tsx", "Submit on ME.AADITYAD.DEV"],
    ["shared/src/x.ts", 'const origin = "https://box.tail0a1b2c.ts.net";'],
    ["agent-runner/x.mjs", 'const home = "/home/someone";'],
    ["agent-runner/y.mjs", 'const home = "/home/agent2";'],
    ["deploy/setup.sh", "RELEASE_REPO=aadityad12/Holt-private"],
    ["deploy/files/tool", "OWNER=aadi"],
    ["deploy/provision.sh", "DATA_REPO=aadityad12/oss-scout"],
    ["deploy/systemd/holt.service", "# https://github.com/aadityad12/Holt"],
    // An allowed line, but in another file.
    ["deploy/files/other.sh", "OSS_SCOUT_REPO=aadityad12/oss-scout"],
    // Something generic does not hide what is next to it.
    ["deploy/files/both", "cp /home/agent/x /home/someone/x"],
  ]) {
    const result = check({ [path]: text });
    assert.equal(result.status, 1, `${path}: ${text}`);
    assert.ok(result.stderr.includes(`${path}:2:${text}`), result.stderr);
  }
});

test("upstream's addresses, the agent's home, tests, examples and docs pass", () => {
  const result = check({
    "deploy/setup.sh": "RELEASE_REPO=aadityad12/Holt",
    "deploy/provision.sh": "OSS_SCOUT_REPO=aadityad12/oss-scout\nAGENT_HOME=/home/agent",
    "deploy/systemd/holt.service": "Documentation=https://github.com/aadityad12/Holt",
    "deploy/systemd/holt-chat.service": "BindPaths=/home/agent",
    "server/src/config.ts": 'such as "https://holt.example.ts.net" ending in ".ts.net"',
    "deploy/tests/test_x.py": "aadi",
    "deploy/README.md": "aadi",
    "deploy/files/config.example.toml": "aadi",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("a folder that is gone is an error, not a pass", () => {
  const root = mkdtempSync(join(tmpdir(), "holt-literals-"));
  made.push(root);
  assert.equal(spawnSync("bash", [script, root]).status, 2);
});
