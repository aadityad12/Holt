import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createArenaAgentRunner } from "../src/arena/agent-runner.js";
import { RecipeStore } from "../src/arena/recipes.js";
import { loadArenaTask } from "../src/arena/tasks.js";
import type { Provider } from "../src/sessions/providers.js";
import { makeTempDir } from "./helpers.js";

const provider = (name: string, tool: string): Provider => ({
  name,
  argv: [tool],
  prompt: "",
  supportsReadOnly: false,
  readOnlyArgs: [],
});

async function fixture() {
  const dir = makeTempDir();
  const stagingRoot = join(dir, "staging");
  await mkdir(stagingRoot, { mode: 0o750 });
  const launch = vi.fn(() => {
    throw new Error("unexpected launch");
  });
  const providers = new Map([
    ["claude-test", provider("claude-test", "claude")],
    ["codex-test", provider("codex-test", "codex")],
  ]);
  const recipe = new RecipeStore(dir).create("setup", {
    name: "Fixture",
    tool: "claude",
    model: "opus",
    provider_account: "claude-test",
  });
  return { runner: createArenaAgentRunner({ providers, stagingRoot, launch }), recipe, launch };
}

describe("Arena recipe availability", () => {
  it("maps the recipe's account to the configured CLI without dropping fields", async () => {
    const { runner, recipe } = await fixture();
    expect(runner.unavailable(recipe)).toBeNull();
    expect(runner.unavailable({ ...recipe, provider_account: "absent" })).toMatch(/not configured/);
    expect(runner.unavailable({ ...recipe, provider_account: "codex-test" })).toMatch(
      /installed CLI/,
    );
    expect(
      runner.unavailable({
        ...recipe,
        tool: "codex",
        provider_account: "codex-test",
        helper_agents: [{ name: "review", model: "gpt-test" }],
      }),
    ).toMatch(/managed Codex policy/);
    expect(
      runner.unavailable({
        ...recipe,
        helper_agents: [{ name: "review", model: "haiku", provider_account: "other" }],
      }),
    ).toMatch(/parent CLI and provider account/);
    expect(
      runner.unavailable({
        ...recipe,
        skill_files: [{ path: "review/details.md", content: "# Details" }],
      }),
    ).toMatch(/SKILL.md/);
  });

  it("refuses a task outside the private deployment and a pre-aborted run", async () => {
    const { runner, recipe, launch } = await fixture();
    const task = await loadArenaTask(
      new URL("../../arena/tasks/s-env-template", import.meta.url).pathname,
    );
    const request = { task, recipe, sessionId: "holt-abcdef01" };
    expect(await runner.run(request, new AbortController().signal)).toMatchObject({
      outcome: "failed",
      failure: "task_permissions",
      check: null,
    });
    expect(await runner.run(request, AbortSignal.abort())).toMatchObject({
      outcome: "failed",
      failure: "aborted",
      check: null,
    });
    expect(launch).not.toHaveBeenCalled();
  });
});
