import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_CONFIG_PATH,
  loadConfig,
  missingScoutKeys,
  parseConfig,
  publishMaxSessionAgeHours,
  publishOwnerUser,
  resolveConfigPath,
  scoutSource,
} from "../src/config.js";
import { MAX_SOCKET_PATH_BYTES, maxSocketPathBytes } from "../src/socket-path.js";
import { makeTempDir } from "./helpers.js";

const VALID = `
public_origin = "https://holt.example.ts.net"
data_dir = "/var/lib/holt"
log_level = "info"

[listen]
web_socket = "/run/holt/web.sock"
agent_socket = "/run/holt/agent.sock"
dev_tcp = ""

[owner]
tailscale_login = ""
`;

function problemsOf(text: string, env: NodeJS.ProcessEnv = {}): readonly string[] {
  try {
    parseConfig(text, env);
  } catch (error) {
    if (error instanceof ConfigError) {
      return error.problems;
    }
    throw error;
  }
  throw new Error("expected the config to be refused");
}

/** Throws if the config is refused; returns the parsed config otherwise. */
function accepted(text: string) {
  return parseConfig(text, {});
}

describe("config parsing", () => {
  it("parses a valid config", () => {
    const config = parseConfig(VALID, {});
    expect(config).toEqual({
      public_origin: "https://holt.example.ts.net",
      submit_url: "",
      data_dir: "/var/lib/holt",
      log_level: "info",
      listen: {
        web_socket: "/run/holt/web.sock",
        agent_socket: "/run/holt/agent.sock",
        dev_tcp: "",
      },
      owner: { tailscale_login: "" },
      ntfy: { base_url: "http://127.0.0.1:2586", topic: "" },
      scout: {
        data_repo: "",
        data_branch: "",
        tool_repo: "",
        sync_interval_seconds: 120,
      },
      actions: {
        enabled: [
          "submit",
          "post",
          "followup",
          "approve",
          "later",
          "skip",
          "prepare",
          "pair",
          "unpair",
          "feature",
          "unfeature",
          "summary",
          "refresh",
        ],
      },
      sessions: {
        max_sessions: 3,
        helpers: true,
        project_chats: true,
        pending_attach_timeout_seconds: 60,
        approval_timeout_minutes: 30,
        briefings_dir: "/srv/agent/briefings",
        archive_dir: "/var/lib/holt/archive",
        poll_interval_ms: 2000,
        own_check_interval_ms: 300_000,
      },
      terminal: { ring_bytes: 2_097_152 },
      owner_shell: {
        enabled: false,
        unix_user: "",
        max_session_age_hours: 12,
        socket_dir: "/srv/holt/owner-tmux",
      },
      publish: {
        unix_user: "",
        oss_scout_dir: "/opt/oss-scout",
        ownerctl_path: "/usr/local/libexec/holt/ownerctl",
      },
      local_browser: { enabled: false },
      providers: {},
      evaluations: { task_kinds: ["bugfix", "test", "docs", "build", "refactor", "feature"] },
    });
  });

  it("reads [actions] enabled, an empty list included", () => {
    const enabled = (list: string) =>
      accepted(`public_origin = "https://holt.example.ts.net"\n[actions]\nenabled = ${list}`)
        .actions.enabled;
    expect(enabled('["later", "submit"]')).toEqual(["later", "submit"]);
    expect(enabled("[]")).toEqual([]);
    expect(enabled('["merge"]')).toEqual(["merge"]);
  });

  it.each([
    ['enabled = "later"', "actions.enabled: must be a list of action names"],
    ["enabled = [1]", "actions.enabled.0: must be a string"],
    ['enabled = [""]', "actions.enabled.0: must not be empty"],
    ["other = true", "actions.other: unknown key"],
  ])("refuses [actions] %s", (line, problem) => {
    const text = `public_origin = "https://holt.example.ts.net"\n[actions]\n${line}`;
    expect(() => parseConfig(text, {})).toThrow(problem);
  });

  it("fills defaults when only public_origin is given", () => {
    const config = parseConfig('public_origin = "https://holt.example.ts.net"', {});
    expect(config.submit_url).toBe("");
    expect(config.data_dir).toBe("/var/lib/holt");
    expect(config.log_level).toBe("info");
    expect(config.listen.web_socket).toBe("/run/holt/web.sock");
    expect(config.listen.dev_tcp).toBe("");
    expect(config.ntfy.base_url).toBe("http://127.0.0.1:2586");
    expect(config.ntfy.topic).toBe("");
  });

  it("parses the shipped example config", () => {
    const text = readFileSync(new URL("../config.example.toml", import.meta.url), "utf8");
    const parsed = parseConfig(text, {});
    expect(parsed.public_origin).toBe("https://holt.example.ts.net");
    expect(parsed.submit_url).toBe("");
  });

  it("accepts a custom exact https origin for submit_url", () => {
    const config = accepted(
      'public_origin = "https://holt.example.ts.net"\nsubmit_url = "https://worker.example.com:8443"',
    );
    expect(config.submit_url).toBe("https://worker.example.com:8443");
  });

  it.each([
    "http://scout.example.com",
    "http://localhost:5173",
    "https://scout.example.com/",
    "https://scout.example.com/path",
    "https://scout.example.com?a=1",
    "https://scout.example.com#frag",
    "https://user:pass@scout.example.com",
    "https://SCOUT.EXAMPLE.COM",
    "https://scout.example.com:443",
    "javascript:alert(1)",
  ])("rejects invalid submit_url %j", (url) => {
    const problems = problemsOf(
      `public_origin = "https://holt.example.ts.net"\nsubmit_url = "${url}"`,
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^submit_url: must be an exact https origin/);
  });

  it("fails on an unknown top-level key", () => {
    expect(problemsOf(`surprise = 1\n${VALID}`)).toEqual(["surprise: unknown key"]);
  });

  it("fails on an unknown key inside a table", () => {
    expect(problemsOf(`${VALID}\n[extra]\nx = 1`)).toEqual(["extra: unknown key"]);
    expect(problemsOf(VALID.replace("[owner]", "[owner]\nlogin = 'x'"))).toEqual([
      "owner.login: unknown key",
    ]);
    expect(problemsOf(`${VALID}\n[github]\ndata_repo = "x"`)).toEqual(["github: unknown key"]);
  });

  it("rejects an ntfy address that is not loopback http or an https origin", () => {
    expect(problemsOf(`${VALID}\n[ntfy]\nbase_url = "http://example.com:2586"`)[0]).toMatch(
      /^ntfy\.base_url:/,
    );
    expect(problemsOf(`${VALID}\n[ntfy]\nbase_url = "http://user:pass@127.0.0.1:2586"`)[0]).toMatch(
      /^ntfy\.base_url:/,
    );
  });

  it.each([
    "http://localhost:2586",
    "https://localhost",
    "https://app.localhost",
    "https://10.0.0.5",
    "https://192.168.1.2:8443",
    "https://[::1]",
    "http://[::2]:2586",
  ])("rejects ntfy base_url %j", (url) => {
    expect(problemsOf(`${VALID}\n[ntfy]\nbase_url = "${url}"`)[0]).toMatch(/^ntfy\.base_url:/);
  });

  it.each([
    "http://127.0.0.1:2586",
    "http://[::1]:2586",
    "https://ntfy.sh",
    "https://ntfy.example.ts.net",
  ])("accepts ntfy base_url %j", (url) => {
    expect(accepted(`${VALID}\n[ntfy]\nbase_url = "${url}"`).ntfy.base_url).toBe(url);
  });

  it("fails when public_origin is missing", () => {
    expect(problemsOf('data_dir = "/var/lib/holt"')).toEqual(["public_origin: is required"]);
  });

  it.each([
    "holt.example.ts.net",
    "http://holt.example.ts.net",
    "https://holt.example.ts.net/",
    "https://holt.example.ts.net/app",
    "https://holt.example.ts.net:443",
    "https://HOLT.example.ts.net",
    "",
  ])("rejects public_origin %j", (origin) => {
    const problems = problemsOf(`public_origin = "${origin}"`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^public_origin: must be the exact origin/);
  });

  it("allows an http origin for localhost development", () => {
    expect(parseConfig('public_origin = "http://localhost:5173"', {}).public_origin).toBe(
      "http://localhost:5173",
    );
  });

  it("reports every problem, one line each", () => {
    const problems = problemsOf(
      'log_level = "loud"\ndata_dir = "relative/dir"\nnope = true\n[listen]\nweb_socket = "web.sock"',
    );
    expect(problems.length).toBeGreaterThanOrEqual(5);
    expect(problems.every((line) => !line.includes("\n"))).toBe(true);
    expect(problems).toContain("public_origin: is required");
    expect(problems).toContain("nope: unknown key");
  });

  it("rejects wrong types", () => {
    expect(problemsOf("public_origin = 5")).toEqual(["public_origin: must be a string"]);
  });

  it("rejects the same path for both sockets", () => {
    const problems = problemsOf(VALID.replace("/run/holt/agent.sock", "/run/holt/web.sock"));
    expect(problems).toEqual(["listen.agent_socket: must differ from listen.web_socket"]);
  });

  it("leaves other spellings of one path to the filesystem check, which alone knows what a '..' names", () => {
    // With a symlink, `link/../web.sock` need not be `web.sock`, so the config
    // check must not decide by collapsing `..` (see assertDistinctSocketFiles).
    for (const other of [
      "/run/holt//web.sock",
      "/run/holt/./web.sock",
      "/run/holt/sub/../web.sock",
    ]) {
      expect(() => accepted(VALID.replace("/run/holt/agent.sock", other))).not.toThrow();
    }
  });

  it("rejects a socket path longer than the platform's Unix limit, and accepts one of exactly the limit", () => {
    const prefix = "/run/holt/";
    const atLimit = `${prefix}${"a".repeat(MAX_SOCKET_PATH_BYTES - prefix.length)}`;
    expect(Buffer.byteLength(atLimit)).toBe(MAX_SOCKET_PATH_BYTES);
    expect(() => accepted(VALID.replace("/run/holt/web.sock", atLimit))).not.toThrow();
    expect(() => accepted(VALID.replace("/run/holt/agent.sock", atLimit))).not.toThrow();

    for (const key of ["web", "agent"]) {
      const problems = problemsOf(VALID.replace(`/run/holt/${key}.sock`, `${atLimit}a`));
      expect(problems).toEqual([
        `listen.${key}_socket: must be at most ${String(MAX_SOCKET_PATH_BYTES)} bytes (the Unix socket path limit)`,
      ]);
    }
  });

  it("counts the limit in bytes, not characters", () => {
    const multibyte = `/run/holt/${"é".repeat(Math.ceil(MAX_SOCKET_PATH_BYTES / 2))}`;
    expect(multibyte.length).toBeLessThanOrEqual(MAX_SOCKET_PATH_BYTES);
    expect(problemsOf(VALID.replace("/run/holt/web.sock", multibyte))[0]).toMatch(
      /^listen\.web_socket: must be at most/,
    );
  });

  it("rejects a socket that is the other socket's lock file", () => {
    expect(problemsOf(VALID.replace("/run/holt/agent.sock", "/run/holt/web.sock.lock"))).toEqual([
      "listen.agent_socket: must differ from the lock file of listen.web_socket (listen.web_socket + .lock)",
    ]);
    expect(problemsOf(VALID.replace("/run/holt/web.sock", "/run/holt/agent.sock.lock"))).toEqual([
      "listen.web_socket: must differ from the lock file of listen.agent_socket (listen.agent_socket + .lock)",
    ]);
  });

  it("leaves a lock-file collision through another spelling to the filesystem check", () => {
    for (const spelling of [
      "/run/holt//web.sock.lock",
      "/run/holt/./web.sock.lock",
      "/run/holt/sub/../web.sock.lock",
    ]) {
      expect(() => accepted(VALID.replace("/run/holt/agent.sock", spelling))).not.toThrow();
    }
  });

  it("accepts sockets whose names only start like each other's lock files", () => {
    for (const agent of ["/run/holt/web.sock.lock2", "/run/holt/other/web.sock.lock"]) {
      expect(() => accepted(VALID.replace("/run/holt/agent.sock", agent))).not.toThrow();
    }
  });

  it("reports invalid TOML without echoing the file content", () => {
    const problems = problemsOf('public_origin = "https://x.example\nsecret = "hunter2');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^not valid TOML \(line \d+, column \d+\)$/);
  });
});

describe("listen.dev_tcp", () => {
  const withDevTcp = (address: string): string =>
    VALID.replace('dev_tcp = ""', `dev_tcp = "${address}"`);

  it("is refused without HOLT_DEV=1", () => {
    expect(problemsOf(withDevTcp("127.0.0.1:8787"), {})).toEqual([
      "listen.dev_tcp is refused unless HOLT_DEV=1 is set (development only)",
    ]);
    expect(problemsOf(withDevTcp("127.0.0.1:8787"), { HOLT_DEV: "0" })).toHaveLength(1);
    expect(problemsOf(withDevTcp("127.0.0.1:8787"), { HOLT_DEV: "true" })).toHaveLength(1);
  });

  it("is refused for 0.0.0.0:8787, even with HOLT_DEV=1", () => {
    const problems = problemsOf(withDevTcp("0.0.0.0:8787"), { HOLT_DEV: "1" });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^listen\.dev_tcp: must be empty or "127\.0\.0\.1:<port>"/);
  });

  it.each([
    "localhost:8787",
    "[::1]:8787",
    "127.0.0.2:8787",
    "127.0.0.1",
    "127.0.0.1:0",
    "127.0.0.1:70000",
    "127.0.0.1:8787/x",
    "127.0.0.1:8787@evil.example",
    "10.0.0.5:8787",
    ":8787",
  ])("is refused for %j", (address) => {
    expect(problemsOf(withDevTcp(address), { HOLT_DEV: "1" })).toHaveLength(1);
  });

  it("is refused under NODE_ENV=production, even with HOLT_DEV=1", () => {
    expect(
      problemsOf(withDevTcp("127.0.0.1:8787"), { HOLT_DEV: "1", NODE_ENV: "production" }),
    ).toEqual(["listen.dev_tcp is refused when NODE_ENV=production"]);
  });

  it("is allowed on 127.0.0.1 with HOLT_DEV=1 and no production mode", () => {
    const config = parseConfig(withDevTcp("127.0.0.1:8787"), { HOLT_DEV: "1" });
    expect(config.listen.dev_tcp).toBe("127.0.0.1:8787");
  });

  it("does not matter when dev_tcp is empty", () => {
    expect(parseConfig(VALID, { NODE_ENV: "production" }).listen.dev_tcp).toBe("");
  });
});

describe("loadConfig", () => {
  it("reads the file named by $HOLT_CONFIG", () => {
    const dir = makeTempDir();
    const path = join(dir, "config.toml");
    writeFileSync(path, VALID);
    expect(resolveConfigPath({ HOLT_CONFIG: path })).toBe(path);
    expect(loadConfig(path, {}).public_origin).toBe("https://holt.example.ts.net");
  });

  it("defaults to /etc/holt/config.toml", () => {
    expect(resolveConfigPath({})).toBe(DEFAULT_CONFIG_PATH);
    expect(resolveConfigPath({ HOLT_CONFIG: "" })).toBe(DEFAULT_CONFIG_PATH);
  });

  it("reports an unreadable file as a config problem", () => {
    const path = join(makeTempDir(), "missing.toml");
    expect(() => loadConfig(path, {})).toThrow(ConfigError);
    try {
      loadConfig(path, {});
    } catch (error) {
      expect((error as ConfigError).problems).toEqual([`cannot read ${path} (ENOENT)`]);
    }
  });
});

describe("MAX_SOCKET_PATH_BYTES", () => {
  it("is 107 on Linux and 103 on macOS, the BSDs and any other platform", () => {
    expect(maxSocketPathBytes("linux")).toBe(107);
    for (const platform of [
      "darwin",
      "freebsd",
      "openbsd",
      "netbsd",
      "sunos",
      "aix",
      "win32",
    ] as const) {
      expect(maxSocketPathBytes(platform)).toBe(103);
    }
  });

  it("is the limit of the platform the tests run on", () => {
    expect(MAX_SOCKET_PATH_BYTES).toBe(maxSocketPathBytes(process.platform));
  });
});

describe("[scout]", () => {
  const BASE_SCOUT = 'public_origin = "https://holt.example.ts.net"';
  const scout = (line: string) => parseConfig(`${BASE_SCOUT}\n[scout]\n${line}\n`, {}).scout;

  it("names no repository by default, with or without the section", () => {
    const defaults = {
      data_repo: "",
      data_branch: "",
      tool_repo: "",
      sync_interval_seconds: 120,
    };
    expect(parseConfig(BASE_SCOUT, {}).scout).toEqual(defaults);
    expect(scout("")).toEqual(defaults);
  });

  it("takes valid values", () => {
    expect(scout('data_repo = "A-1/b_.c-d"').data_repo).toBe("A-1/b_.c-d");
    expect(scout('tool_repo = "o/r"').tool_repo).toBe("o/r");
    for (const branch of ["main", "scout/data", "v1.2", "a-b_c/d", "x.locked"]) {
      expect(scout(`data_branch = "${branch}"`).data_branch).toBe(branch);
    }
    expect(scout("sync_interval_seconds = 10").sync_interval_seconds).toBe(10);
    expect(scout("sync_interval_seconds = 86400").sync_interval_seconds).toBe(86400);
  });

  it.each(["data_repo", "tool_repo"])("refuses a bad %s", (key) => {
    for (const value of [
      "owner",
      "o/r/s",
      "o/",
      "/r",
      "-o/r",
      "o/-r",
      "./r",
      "../r",
      "o/.",
      "o/..",
      "o/r name",
      "https://github.com/o/r",
      "o/r\\n",
      "o@x/r",
    ]) {
      expect(() => scout(`${key} = "${value}"`), value).toThrow(
        `scout.${key}: must be a GitHub repository as "owner/repo"`,
      );
    }
    expect(() => scout(`${key} = 1`)).toThrow(`scout.${key}: must be a string`);
  });

  it("refuses a branch name that is unsafe to pass to git", () => {
    for (const value of [
      "-x",
      "--upload-pack=x",
      "+main",
      "/main",
      "main/",
      "main.lock",
      "a.lock/b",
      "a..b",
      "a//b",
      ".hidden",
      "a/.b",
      "a.",
      "@",
      "a b",
      "a\\tb",
      "a\\nb",
      "a\\u0001b",
      "a\\u007fb",
      "a~1",
      "a^",
      "a:b",
      "a?",
      "a*",
      "a[0]",
      "a\\\\b",
      "a@{1}",
    ]) {
      expect(() => scout(`data_branch = "${value}"`), JSON.stringify(value)).toThrow(
        "scout.data_branch: must be a safe git branch name",
      );
    }
  });

  it.each(["9", "86401", "0", "-120", "10.5", '"120"', "true"])(
    "refuses sync_interval_seconds = %s",
    (value) => {
      expect(() => scout(`sync_interval_seconds = ${value}`)).toThrow(
        "scout.sync_interval_seconds: must be a whole number of seconds from 10 to 86400",
      );
    },
  );

  it("is a source only when all three keys are set", () => {
    const keys = ["data_repo", "data_branch", "tool_repo"] as const;
    const lines = ['data_repo = "o/data"', 'data_branch = "main"', 'tool_repo = "o/tool"'];
    const whole = scout(lines.join("\n"));
    expect(scoutSource(whole)).toEqual(whole);
    expect(missingScoutKeys(whole)).toEqual([]);

    expect(scoutSource(scout(""))).toBeUndefined();
    expect(missingScoutKeys(scout(""))).toEqual(keys);
    for (const [index, key] of keys.entries()) {
      const partial = scout(lines.with(index, `${key} = ""`).join("\n"));
      expect(scoutSource(partial), key).toBeUndefined();
      expect(missingScoutKeys(partial)).toEqual([key]);
    }
  });

  it("refuses an unknown key", () => {
    expect(() => scout('token = "x"')).toThrow("scout.token: unknown key");
  });

  it("matches the example file", () => {
    const example = readFileSync(new URL("../config.example.toml", import.meta.url), "utf8");
    expect(example).toContain("[scout]");
    expect(parseConfig(example, {}).scout).toEqual(parseConfig(BASE_SCOUT, {}).scout);
  });
});

describe("[local_browser]", () => {
  const enabled = `public_origin = "https://holt.example.ts.net"
[local_browser]
enabled = true`;

  it("requires an existing owner login setting when enabled", () => {
    expect(problemsOf(enabled)).toEqual([
      "local_browser.enabled: requires the owner login in publish.unix_user or owner_shell.unix_user",
    ]);
    for (const table of ["publish", "owner_shell"]) {
      expect(accepted(`${enabled}\n[${table}]\nunix_user = "owner"`).local_browser.enabled).toBe(
        true,
      );
    }
  });

  it("keeps the local cookie host separate from public_origin", () => {
    expect(
      problemsOf(
        `${enabled.replace("holt.example.ts.net", "holt.internal:8443")}\n[publish]\nunix_user = "owner"`,
      ),
    ).toEqual(["public_origin: must use a different hostname from the local browser"]);
  });

  it("requires one owner login when both settings name a user", () => {
    expect(
      problemsOf(
        `${enabled}\n[publish]\nunix_user = "publisher"\n[owner_shell]\nunix_user = "owner"`,
      ),
    ).toEqual([
      "local_browser.enabled: publish.unix_user and owner_shell.unix_user must agree when both are set",
    ]);
  });
});

describe("[owner_shell]", () => {
  const withTable = (lines: string): string =>
    `public_origin = "https://holt.example.ts.net"\n[owner_shell]\n${lines}`;

  it("is off by default, with or without the section", () => {
    const defaults = {
      enabled: false,
      unix_user: "",
      max_session_age_hours: 12,
      socket_dir: "/srv/holt/owner-tmux",
    };
    expect(accepted('public_origin = "https://holt.example.ts.net"').owner_shell).toEqual(defaults);
    expect(accepted(withTable("")).owner_shell).toEqual(defaults);
  });

  it("takes an owner user and another age", () => {
    const config = accepted(
      withTable('enabled = true\nunix_user = "aadi_d-1"\nmax_session_age_hours = 1'),
    );
    expect(config.owner_shell).toMatchObject({
      enabled: true,
      unix_user: "aadi_d-1",
      max_session_age_hours: 1,
    });
  });

  it("needs a user when enabled", () => {
    expect(problemsOf(withTable("enabled = true"))).toEqual([
      "owner_shell.unix_user: is required when the owner shell is enabled",
    ]);
  });

  it.each(["root", "holt", "agent"])("never runs as %s", (user) => {
    for (const enabled of [true, false]) {
      expect(problemsOf(withTable(`enabled = ${enabled}\nunix_user = "${user}"`))).toContain(
        "owner_shell.unix_user: must be your own login user, not root, holt or agent",
      );
    }
  });

  it.each([
    "Aadi",
    "1user",
    "-n",
    "a b",
    "a;id",
    "ALL",
    "a,b",
    "#0",
    "%sudo",
    "a)",
    "../x",
    "a".repeat(33),
  ])("refuses the user name %j", (user) => {
    expect(problemsOf(withTable(`unix_user = "${user}"`))).toEqual([
      'owner_shell.unix_user: must be a Linux user name: lower case letters, digits, "_" and "-"',
    ]);
  });

  it.each(["0", "0.5", "169", "-1", "inf", "nan", '"12"'])(
    "refuses a max_session_age_hours of %s",
    (value) => {
      expect(problemsOf(withTable(`max_session_age_hours = ${value}`))).toEqual([
        "owner_shell.max_session_age_hours: must be a number of hours from 1 to 168",
      ]);
    },
  );

  it.each(["/home/aadi/owner-tmux", "relative", "/srv/holt/tmux", "/srv/holt/owner-tmux/.."])(
    "refuses the socket folder %s, which ownerctl does not use",
    (dir) => {
      expect(problemsOf(withTable(`socket_dir = "${dir}"`))).toEqual([
        "owner_shell.socket_dir: must be /srv/holt/owner-tmux, which ownerctl and its unit use",
      ]);
    },
  );

  it("refuses an unknown key and a wrong type", () => {
    expect(problemsOf(withTable("command = 'sh'"))).toEqual(["owner_shell.command: unknown key"]);
    expect(problemsOf(withTable('enabled = "yes"'))).toEqual([
      "owner_shell.enabled: must be true or false",
    ]);
  });

  it("is off in the example file", () => {
    const text = readFileSync(new URL("../config.example.toml", import.meta.url), "utf8");
    expect(parseConfig(text, {}).owner_shell).toEqual({
      enabled: false,
      unix_user: "",
      max_session_age_hours: 12,
      socket_dir: "/srv/holt/owner-tmux",
    });
  });
});

describe("[publish]", () => {
  const withTable = (lines: string): string =>
    `public_origin = "https://holt.example.ts.net"\n[publish]\n${lines}`;

  it("is empty by default, so it follows [owner_shell]", () => {
    const config = accepted('public_origin = "https://holt.example.ts.net"');
    expect(config.publish).toEqual({
      unix_user: "",
      oss_scout_dir: "/opt/oss-scout",
      ownerctl_path: "/usr/local/libexec/holt/ownerctl",
    });
    expect(publishOwnerUser(config)).toBe("");
    expect(publishMaxSessionAgeHours(config)).toBe(12);
  });

  it("takes the owner shell's user and age when it has none of its own", () => {
    const config = accepted(
      'public_origin = "https://holt.example.ts.net"\n' +
        '[owner_shell]\nunix_user = "aadi"\nmax_session_age_hours = 6',
    );
    expect(publishOwnerUser(config)).toBe("aadi");
    expect(publishMaxSessionAgeHours(config)).toBe(6);
  });

  it("works with the owner shell off", () => {
    const config = accepted(withTable('unix_user = "aadi"\nmax_session_age_hours = 2'));
    expect(config.owner_shell.enabled).toBe(false);
    expect(publishOwnerUser(config)).toBe("aadi");
    expect(publishMaxSessionAgeHours(config)).toBe(2);
  });

  it.each(["root", "holt", "agent"])("never runs as %s", (user) => {
    expect(problemsOf(withTable(`unix_user = "${user}"`))).toEqual([
      "publish.unix_user: must be your own login user, not root, holt or agent",
    ]);
  });

  it.each(["Aadi", "a b", "a;id", "../x", "ALL"])("refuses the user name %j", (user) => {
    expect(problemsOf(withTable(`unix_user = "${user}"`))).toEqual([
      'publish.unix_user: must be a Linux user name: lower case letters, digits, "_" and "-"',
    ]);
  });

  it.each(["0", "169", "inf"])("refuses a max_session_age_hours of %s", (value) => {
    expect(problemsOf(withTable(`max_session_age_hours = ${value}`))).toEqual([
      "publish.max_session_age_hours: must be a number of hours from 1 to 168",
    ]);
  });

  it.each(["relative", "scout"])("refuses the folder %s", (dir) => {
    expect(problemsOf(withTable(`oss_scout_dir = "${dir}"`))).toHaveLength(1);
  });
});

describe("[sessions] briefings_dir", () => {
  it.each([
    "/srv/holt/briefings",
    "/srv/holt",
    "/srv/holt/sub/../briefings",
    "/var/lib/holt/briefings",
    "/etc/holt/briefings",
    "/run/holt/briefings",
    "/var/run/holt/briefings",
    "/run/credentials/briefings",
  ])("refuses guarded Holt folder %s", (dir) => {
    expect(
      problemsOf(
        `public_origin = "https://holt.example.ts.net"\n[sessions]\nbriefings_dir = "${dir}"`,
      ),
    ).toEqual([
      "sessions.briefings_dir: must not be inside Holt's guarded folders (the agent guard blocks reads there); use /srv/agent/briefings",
    ]);
  });

  it("accepts /srv/agent/briefings", () => {
    const config = accepted(
      'public_origin = "https://holt.example.ts.net"\n[sessions]\nbriefings_dir = "/srv/agent/briefings"',
    );
    expect(config.sessions.briefings_dir).toBe("/srv/agent/briefings");
  });
});

describe("evaluation task kinds", () => {
  it("accepts a configured list and rejects duplicates and unsafe names", () => {
    const config = (values: string[]) => `${VALID}
[evaluations]
task_kinds = ${JSON.stringify(values)}
`;
    expect(accepted(config(["support", "qa"])).evaluations.task_kinds).toEqual(["support", "qa"]);
    for (const values of [[], ["qa", "qa"], ["QA"], [["sk", "example"].join("-")]]) {
      expect(problemsOf(config(values)).join(" ")).toContain("evaluations.task_kinds");
    }
  });
});
