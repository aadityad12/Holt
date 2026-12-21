import { describe, expect, it, vi } from "vitest";
import {
  CAPTURE_TIMEOUT_MS,
  CONTROL_TIMEOUT_MS,
  createSessionRunner,
  START_TIMEOUT_MS,
  type SessionExecFn,
} from "../src/sessions/runner.js";
import { AGENTCTL_PATH, AgentctlError, SUDO_PATH } from "../src/workspaces/agentctl.js";

const ID = "holt-0123abcd";

function runnerWith(stdout: string | Error) {
  const exec = vi.fn<SessionExecFn>(async () => {
    if (stdout instanceof Error) {
      throw stdout;
    }
    return { stdout };
  });
  return { exec, runner: createSessionRunner({ execFile: exec }) };
}

describe("createSessionRunner", () => {
  it("starts a session through sudo as agent, with the command on standard input", async () => {
    const { exec, runner } = runnerWith("");
    await runner.start({
      id: ID,
      dir: "/srv/agent/oss-contrib/o__r",
      provider: "claude",
      argv: ["claude", "--", "/contribute o/r#7"],
      env: { OSS_HOLT_MODE: "1" },
    });
    expect(exec).toHaveBeenCalledTimes(1);
    const [file, args, options] = exec.mock.calls[0]!;
    expect(file).toBe(SUDO_PATH);
    expect(args).toEqual([
      "-n",
      "-u",
      "agent",
      AGENTCTL_PATH,
      "start",
      ID,
      "/srv/agent/oss-contrib/o__r",
      "claude",
    ]);
    expect(JSON.parse(options.input!)).toEqual({
      argv: ["claude", "--", "/contribute o/r#7"],
      env: { OSS_HOLT_MODE: "1" },
    });
    expect(options.timeout).toBe(START_TIMEOUT_MS);
    // Nothing of Holt's own environment goes along.
    expect(options.env).toEqual({ PATH: "/usr/bin:/bin" });
    // And nothing the agent runs is on the command line.
    expect(args.join(" ")).not.toContain("contribute");
  });

  it("stops a session", async () => {
    const { exec, runner } = runnerWith("");
    await runner.stop(ID);
    expect(exec.mock.calls[0]![1]).toEqual(["-n", "-u", "agent", AGENTCTL_PATH, "stop", ID]);
    expect(exec.mock.calls[0]![2].timeout).toBe(CONTROL_TIMEOUT_MS);
  });

  it("lists sessions and refuses output that is not a list", async () => {
    const listed = runnerWith(
      JSON.stringify({ sessions: [{ name: ID, state: "dead", exit_code: 3 }] }),
    );
    await expect(listed.runner.list()).resolves.toEqual([
      { name: ID, state: "dead", exit_code: 3 },
    ]);
    for (const text of ["not json", "{}", JSON.stringify({ sessions: [{ name: "x" }] })]) {
      await expect(runnerWith(text).runner.list()).rejects.toBeInstanceOf(AgentctlError);
    }
    // `missing` is only an answer of `status`.
    await expect(
      runnerWith(
        JSON.stringify({ sessions: [{ name: ID, state: "missing", exit_code: null }] }),
      ).runner.list(),
    ).rejects.toBeInstanceOf(AgentctlError);
  });

  it("reads the status of a session, and only of the one asked for", async () => {
    const answer = JSON.stringify({ name: ID, state: "missing", exit_code: null });
    const { exec, runner } = runnerWith(answer);
    await expect(runner.status(ID)).resolves.toEqual({
      name: ID,
      state: "missing",
      exit_code: null,
    });
    expect(exec.mock.calls[0]![1].slice(-2)).toEqual(["status", ID]);
    const other = runnerWith(
      JSON.stringify({ name: "holt-ffffffff", state: "running", exit_code: null }),
    );
    await expect(other.runner.status(ID)).rejects.toThrow("did not print a session");
    await expect(runnerWith("{").runner.status(ID)).rejects.toThrow("did not print JSON");
  });

  it("captures the pane with its own timeout", async () => {
    const { exec, runner } = runnerWith("\u001b[31mhi\u001b[0m");
    await expect(runner.capture(ID)).resolves.toBe("\u001b[31mhi\u001b[0m");
    expect(exec.mock.calls[0]![2].timeout).toBe(CAPTURE_TIMEOUT_MS);
  });

  it.each(["", "nope", "holt-0123ABCD", "holt-0123abcd\n", "../x", "holt-0123abcde"])(
    "never runs a command for the session name %j",
    async (name) => {
      const { exec, runner } = runnerWith("");
      await expect(runner.stop(name)).rejects.toThrow("bad session name");
      await expect(runner.status(name)).rejects.toThrow("bad session name");
      await expect(() => runner.capture(name)).toThrow("bad session name");
      await expect(
        runner.start({ id: name, dir: "/d", provider: "p", argv: ["x"], env: {} }),
      ).rejects.toThrow("bad session name");
      expect(exec).not.toHaveBeenCalled();
    },
  );

  it("says what agentctl said went wrong, without secrets or control characters", async () => {
    // Built at run time, so no token-shaped literal is in the file.
    const token = ["ghp", "a".repeat(36)].join("_");
    const failure = Object.assign(new Error("Command failed"), {
      stderr: `usage: agentctl start\nagentctl: no tmux\u0007 ${token}\n`,
    });
    const { runner } = runnerWith(failure);
    const error = await runner.stop(ID).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentctlError);
    const message = (error as Error).message;
    expect(message).toContain("agentctl stop failed: agentctl: no tmux?");
    expect(message).not.toContain(token);
    expect(message).not.toContain("usage:");
  });

  it("says a command that timed out did not finish in time", async () => {
    const { runner } = runnerWith(Object.assign(new Error("x"), { killed: true }));
    await expect(runner.stop(ID)).rejects.toThrow("it did not finish in time");
  });

  it("falls back to the error's own message when agentctl wrote nothing", async () => {
    const { runner } = runnerWith(new Error("spawn sudo ENOENT"));
    await expect(runner.stop(ID)).rejects.toThrow("spawn sudo ENOENT");
  });
});
