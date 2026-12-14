import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import {
  buildArgv,
  deniedFlags,
  describeProvider,
  loadProviders,
  modeProblem,
} from "../src/sessions/providers.js";

const BASE = 'public_origin = "https://holt.example.ts.net"\n';

function providersOf(toml: string) {
  return loadProviders(parseConfig(BASE + toml, {}).providers);
}

function refusedWith(toml: string): readonly string[] {
  try {
    parseConfig(BASE + toml, {});
  } catch (error) {
    return (error as { problems: readonly string[] }).problems;
  }
  throw new Error("expected the config to be refused");
}

describe("deniedFlags", () => {
  it.each([
    [["claude", "--dangerously-skip-permissions"], ["--dangerously-skip-permissions"]],
    [["claude", "-p", "x"], ["-p"]],
    [["claude", "--print"], ["--print"]],
    [["codex", "--yolo"], ["--yolo"]],
    [["codex", "--full-auto"], ["--full-auto"]],
    [
      ["codex", "--dangerously-bypass-approvals-and-sandbox"],
      ["--dangerously-bypass-approvals-and-sandbox"],
    ],
    [["claude", "--permission-mode", "bypassPermissions"], ["--permission-mode bypassPermissions"]],
    [["claude", "--permission-mode", "acceptEdits"], ["--permission-mode acceptEdits"]],
    [["claude", "--permission-mode", "auto"], ["--permission-mode auto"]],
    [["claude", "--permission-mode=bypassPermissions"], ["--permission-mode=bypassPermissions"]],
    [["claude", "--permission-mode=acceptEdits"], ["--permission-mode=acceptEdits"]],
    [["claude", "--permission-mode=auto"], ["--permission-mode=auto"]],
    [
      ["claude", "-p", "-p", "--print"],
      ["-p", "--print"],
    ],
  ])("finds %j", (argv, found) => {
    expect(deniedFlags(argv)).toEqual(found);
  });

  it.each([
    [["claude"]],
    [["claude", "--permission-mode", "plan"]],
    [["claude", "--permission-mode=plan"]],
    [["claude", "--permission-mode"]],
    [["claude", "--model", "x"]],
    [["claude", "--printer"]],
    [["claude", "--permission-mode-x=auto"]],
  ])("finds nothing in %j", (argv) => {
    expect(deniedFlags(argv)).toEqual([]);
  });
});

describe("providers from the config", () => {
  const TOML = `
[providers.claude]
argv = ["claude"]
prompt = "/contribute {key}"
supports_read_only = true
read_only_args = ["--disallowedTools", "Edit"]

[providers.codex]
argv = ["codex"]

[providers.bad]
argv = ["x", "--yolo"]
supports_read_only = true
read_only_args = ["--full-auto"]
`;

  it("describes what each provider may run", () => {
    const providers = providersOf(TOML);
    expect(describeProvider(providers.get("claude")!)).toEqual({
      name: "claude",
      supports_read_only: true,
      problems: [],
    });
    expect(describeProvider(providers.get("codex")!).problems).toHaveLength(1);
    expect(describeProvider(providers.get("bad")!).problems).toHaveLength(2);
  });

  it("checks a provider against the mode", () => {
    const providers = providersOf(TOML);
    const [claude, codex, bad] = ["claude", "codex", "bad"].map((name) => providers.get(name)!);
    expect(modeProblem(claude!, "own")).toBeUndefined();
    expect(modeProblem(codex!, "draft")).toBeUndefined();
    expect(modeProblem(codex!, "pair")).toBeUndefined();
    expect(modeProblem(codex!, "own")).toContain("no read-only mode");
    expect(modeProblem(bad!, "draft")).toBeUndefined();
    expect(modeProblem(bad!, "pair")).toContain("--yolo");
    expect(modeProblem(bad!, "own")).toContain("--full-auto");
  });

  it("builds the command with the key in the prompt and read-only arguments only for own", () => {
    const claude = providersOf(TOML).get("claude")!;
    expect(buildArgv(claude, "draft", "o/r#7")).toEqual(["claude", "/contribute o/r#7"]);
    expect(buildArgv(claude, "pair", "o/r#7")).toEqual(["claude", "/contribute o/r#7"]);
    expect(buildArgv(claude, "own", "o/r#7")).toEqual([
      "claude",
      "--disallowedTools",
      "Edit",
      "/contribute o/r#7",
    ]);
  });

  it("refuses a key that is not plain, and a denied flag outside draft", () => {
    const providers = providersOf(TOML);
    expect(() => buildArgv(providers.get("claude")!, "pair", "o/r#7;id")).toThrow("not safe");
    expect(() => buildArgv(providers.get("bad")!, "pair", "o/r#7")).toThrow("denied flag");
    expect(buildArgv(providers.get("bad")!, "draft", "o/r#7")).toEqual(["x", "--yolo"]);
  });
});

describe("[sessions] and [providers.*] in the config", () => {
  it("has defaults", () => {
    expect(parseConfig(BASE, {}).sessions).toEqual({
      max_sessions: 3,
      pair_unattended_stop_minutes: 30,
      pending_attach_timeout_seconds: 60,
      briefings_dir: "/srv/holt/briefings",
      poll_interval_ms: 2000,
      own_check_interval_ms: 300000,
    });
    expect(parseConfig(BASE, {}).providers).toEqual({});
  });

  it("takes values and refuses bad ones", () => {
    expect(parseConfig(`${BASE}[sessions]\nmax_sessions = 5\n`, {}).sessions.max_sessions).toBe(5);
    for (const line of [
      "max_sessions = 0",
      "max_sessions = 33",
      "max_sessions = 1.5",
      'max_sessions = "3"',
      "pair_unattended_stop_minutes = 0",
      "pending_attach_timeout_seconds = 1",
      'briefings_dir = "relative"',
      "poll_interval_ms = 1",
      "unknown = 1",
    ]) {
      expect(refusedWith(`[sessions]\n${line}\n`).length).toBeGreaterThan(0);
    }
  });

  it.each([
    ["argv = []", "name the program"],
    ['argv = [""]', "empty"],
    ['argv = "claude"', "list"],
    ['argv = ["claude"]\nprompt = "-x {key}"', "dash"],
    ['argv = ["claude"]\nprompt = "{other}"', "braces"],
    ['argv = ["claude"]\nprompt = "a\\nb"', "control"],
    ['argv = ["claude"]\nsupports_read_only = "yes"', "true or false"],
    ['argv = ["claude"]\nextra = 1', "extra"],
  ])("refuses the provider %j", (body, hint) => {
    const problems = refusedWith(`[providers.claude]\n${body}\n`);
    expect(problems.join("\n")).toContain(hint);
  });

  it.each(["Claude", "1x", "a b", "a.b"])("refuses the provider name %j", (name) => {
    expect(refusedWith(`[providers."${name}"]\nargv = ["x"]\n`).length).toBeGreaterThan(0);
  });
});
