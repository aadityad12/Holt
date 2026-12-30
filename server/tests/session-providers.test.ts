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
    [["claude", "-cp"], ["-cp"]],
    [["claude", "-pc"], ["-pc"]],
    [["claude", "-vp"], ["-vp"]],
    [["claude", "-p=hello"], ["-p=hello"]],
    [["claude", "-phello"], ["-phello"]],
    [["claude", "--dangerously-skip-permissions=true"], ["--dangerously-skip-permissions=true"]],
    [["claude", "--print=x"], ["--print=x"]],
    [["codex", "--yolo=1"], ["--yolo=1"]],
    [["codex", "--full-auto=1"], ["--full-auto=1"]],
    [
      ["codex", "--dangerously-bypass-approvals-and-sandbox=1"],
      ["--dangerously-bypass-approvals-and-sandbox=1"],
    ],
    [["claude", "--allow-dangerously-skip-permissions"], ["--allow-dangerously-skip-permissions"]],
    [
      ["claude", "--allow-dangerously-skip-permissions=1"],
      ["--allow-dangerously-skip-permissions=1"],
    ],
    [["claude", "--permission-mode", "dontAsk"], ["--permission-mode dontAsk"]],
    [["claude", "--permission-mode=dontAsk"], ["--permission-mode=dontAsk"]],
    [["claude", "--settings", "x.json"], ["--settings"]],
    [["claude", "--settings=x.json"], ["--settings=x.json"]],
    [["codex", "exec", "x"], ["exec"]],
    [["codex", "e", "x"], ["e"]],
    [["codex", "-a", "never"], ["-a"]],
    [["codex", "-a=never"], ["-a=never"]],
    [["codex", "-anever"], ["-anever"]],
    [["codex", "--ask-for-approval", "never"], ["--ask-for-approval"]],
    [["codex", "--ask-for-approval=never"], ["--ask-for-approval=never"]],
    [["codex", "-s", "danger-full-access"], ["-s"]],
    [["codex", "-s=danger-full-access"], ["-s=danger-full-access"]],
    [["codex", "--sandbox", "danger-full-access"], ["--sandbox"]],
    [["codex", "--sandbox=danger-full-access"], ["--sandbox=danger-full-access"]],
    [["codex", "-c", "approval_policy=never"], ["-c"]],
    [["codex", "--config", "sandbox_mode=danger-full-access"], ["--config"]],
    [["codex", "--config=sandbox_mode=x"], ["--config=sandbox_mode=x"]],
    [["codex", "-capproval_policy=never"], ["-capproval_policy=never"]],
    // The value is split at the first "=" only, so what follows is kept whole.
    [['--config=foo={approval_policy="never"}'], ['--config=foo={approval_policy="never"}']],
    [["codex", "-c", "x={a=1,sandbox_mode=2}"], ["-c"]],
    // The `e` alias after global flags, not only as the first argument.
    [["codex", "--model", "o3", "e", "x"], ["e"]],
    [["codex", "--search", "-m", "o3", "e"], ["e"]],
    [["claude", "--allowedTools", "Bash"], ["--allowedTools"]],
    [["claude", "--allowedTools=Bash(git:*)"], ["--allowedTools=Bash(git:*)"]],
    [["claude", "--allowed-tools", "Bash"], ["--allowed-tools"]],
    [["claude", "--allowed-tools=Edit"], ["--allowed-tools=Edit"]],
    [["codex", "--profile", "full"], ["--profile"]],
    [["codex", "--profile=full"], ["--profile=full"]],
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
    [["codex", "-a", "on-request"]],
    [["codex", "-s", "read-only"]],
    [["codex", "-c", "model=x"]],
    [["claude", "--disallowedTools=Edit,Write"]],
    [["claude", "--disallowed-tools", "Edit"]],
    [["codex", "--config=model=x"]],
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
      modes: ["draft", "pair", "own"],
      chat: true,
    });
    expect(describeProvider(providers.get("codex")!).chat).toBe(true);
    expect(describeProvider(providers.get("codex")!).problems).toHaveLength(1);
    expect(describeProvider(providers.get("codex")!).modes).toEqual(["draft", "pair"]);
    expect(describeProvider(providers.get("bad")!).problems).toHaveLength(2);
    expect(describeProvider(providers.get("bad")!).modes).toEqual(["draft"]);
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

  it("checks the arguments together, not one list at a time", () => {
    const providers = providersOf(`
[providers.split]
argv = ["claude", "--permission-mode"]
supports_read_only = true
read_only_args = ["acceptEdits"]
`);
    expect(modeProblem(providers.get("split")!, "own")).toContain("acceptEdits");
  });

  it.each(["sh", "bash", "zsh", "dash", "ash", "ksh", "env", "/bin/sh", "/usr/bin/env"])(
    "refuses %s as the program of a pair or own session",
    (program) => {
      const providers = providersOf(
        `[providers.w]\nargv = ["${program}", "claude"]\nsupports_read_only = true\n`,
      );
      const w = providers.get("w")!;
      expect(modeProblem(w, "draft")).toBeUndefined();
      expect(modeProblem(w, "pair")).toContain("wrapper");
      expect(modeProblem(w, "own")).toContain("wrapper");
    },
  );

  it("never lets a variadic flag swallow the prompt: it is the last argument, after --", () => {
    const claude = providersOf(`
[providers.claude]
argv = ["claude"]
prompt = "/contribute {key}"
supports_read_only = true
read_only_args = ["--disallowedTools=Edit,Write,MultiEdit,NotebookEdit"]
`).get("claude")!;
    const argv = buildArgv(claude, "own", "o/r#7");
    expect(argv).toEqual([
      "claude",
      "--disallowedTools=Edit,Write,MultiEdit,NotebookEdit",
      "--",
      "/contribute o/r#7",
    ]);
    expect(argv.at(-2)).toBe("--");
  });

  it("builds the command with the key in the prompt and read-only arguments only for own", () => {
    const claude = providersOf(TOML).get("claude")!;
    expect(buildArgv(claude, "draft", "o/r#7")).toEqual(["claude", "--", "/contribute o/r#7"]);
    expect(buildArgv(claude, "pair", "o/r#7")).toEqual(["claude", "--", "/contribute o/r#7"]);
    expect(buildArgv(claude, "own", "o/r#7")).toEqual([
      "claude",
      "--disallowedTools",
      "Edit",
      "--",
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
      helpers: true,
      project_chats: true,
      pending_attach_timeout_seconds: 60,
      approval_timeout_minutes: 30,
      briefings_dir: "/srv/agent/briefings",
      archive_dir: "/var/lib/holt/archive",
      poll_interval_ms: 2000,
      own_check_interval_ms: 300000,
    });
    expect(parseConfig(BASE, {}).providers).toEqual({});
  });

  it("takes values and refuses bad ones", () => {
    expect(parseConfig(`${BASE}[sessions]\nmax_sessions = 5\n`, {}).sessions.max_sessions).toBe(5);
    // From a config written before unattended work stopped being stopped.
    expect(() =>
      parseConfig(`${BASE}[sessions]\npair_unattended_stop_minutes = 30\n`, {}),
    ).not.toThrow();
    for (const line of [
      "max_sessions = 0",
      "max_sessions = 33",
      "max_sessions = 1.5",
      'max_sessions = "3"',
      "pair_unattended_stop_minutes = 0",
      "pending_attach_timeout_seconds = 1",
      'briefings_dir = "relative"',
      'briefings_dir = "/srv/holt/briefings"',
      'briefings_dir = "/srv/holt"',
      'briefings_dir = "/var/lib/holt/briefings"',
      'briefings_dir = "/etc/holt/briefings"',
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
    ['argv = ["claude"]\nprompt = "/x {key};"', "semicolon"],
    ['argv = ["claude;"]', "semicolon"],
    ['argv = ["claude", "x;"]', "semicolon"],
    ['argv = ["claude"]\nread_only_args = ["--x;"]', "semicolon"],
    ['argv = ["bin/claude"]', "absolute path or a bare name"],
    ['argv = ["./claude"]', "absolute path or a bare name"],
    ['argv = ["../claude", "x"]', "absolute path or a bare name"],
    ['argv = ["--help"]', "absolute path or a bare name"],
    ['argv = ["A=b"]', "absolute path or a bare name"],
    ['argv = ["claude"]\nsupports_read_only = "yes"', "true or false"],
    ['argv = ["claude"]\nextra = 1', "extra"],
  ])("refuses the provider %j", (body, hint) => {
    const problems = refusedWith(`[providers.claude]\n${body}\n`);
    expect(problems.join("\n")).toContain(hint);
  });

  it("accepts an absolute path or a bare name for the program, and a relative path in a later argument", () => {
    for (const program of ["claude", "/opt/holt/agent-cli/bin/claude"]) {
      expect(providersOf(`[providers.c]\nargv = ["${program}", "bin/x"]\n`).has("c")).toBe(true);
    }
  });

  it.each(["Claude", "1x", "a b", "a.b"])("refuses the provider name %j", (name) => {
    expect(refusedWith(`[providers."${name}"]\nargv = ["x"]\n`).length).toBeGreaterThan(0);
  });
});

describe("a provider's chat models", () => {
  it("reads the fallback list and the defaults", () => {
    const provider = providersOf(`
[providers.claude]
argv = ["claude"]
default_model = "opus[1m]"
default_effort = "high"
[[providers.claude.models]]
id = "opus[1m]"
supported_efforts = ["low", "high"]
`).get("claude")!;
    expect(provider.defaultModel).toBe("opus[1m]");
    expect(provider.defaultEffort).toBe("high");
    expect(provider.models).toEqual([
      { id: "opus[1m]", display_name: "opus[1m]", supported_efforts: ["low", "high"] },
    ]);
  });

  it.each([
    'default_model = "--dangerously-skip-permissions"',
    'default_model = "opus --bare"',
    'default_effort = "turbo"',
    'models = [{ id = "-p" }]',
    'models = [{ id = "opus", supported_efforts = ["all"] }]',
  ])("refuses %s", (line) => {
    expect(refusedWith(`[providers.claude]\nargv = ["claude"]\n${line}\n`)).not.toEqual([]);
  });
});
