import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, EXIT_CONFIG } from "../src/config.js";
import { runServer, type RunServerOptions } from "../src/index.js";
import type { RunningServer } from "../src/runtime.js";

/** A server that records what the signal handling does to it. */
function fakeServer(close: () => Promise<void> = () => Promise.resolve()) {
  const info = vi.fn();
  const error = vi.fn();
  const closeSpy = vi.fn(close);
  const server = { app: { log: { info, error } }, close: closeSpy } as unknown as RunningServer;
  return { server, info, error, close: closeSpy };
}

/** A promise that is settled by hand, so a test decides when start-up ends. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets pending promise callbacks and I/O callbacks run, as a real event-loop turn does. */
function turn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function setup(startServer: RunServerOptions["startServer"]) {
  const signals = new EventEmitter();
  const exit = vi.fn<(code: number) => void>();
  const reportStartFailure = vi.fn<(error: unknown) => number>(() => 1);
  const done = runServer({ startServer, exit, reportStartFailure, signals });
  return { signals, exit, reportStartFailure, done };
}

describe("runServer", () => {
  it("shuts down once and exits 0 when a signal arrives before start-up finishes", async () => {
    const starting = deferred<RunningServer>();
    const { server, close, info } = fakeServer();
    const { signals, exit, done } = setup(() => starting.promise);

    // Several event-loop turns pass with start-up still pending.
    await turn();
    await turn();
    signals.emit("SIGTERM");
    await turn();
    // Nothing can be stopped yet: there is no server.
    expect(close).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    starting.resolve(server);
    await done;
    await turn();

    expect(close).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith({ signal: "SIGTERM" }, "shutting down");
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("remembers the first early signal only, and a second one does not close twice", async () => {
    const starting = deferred<RunningServer>();
    const { server, close, info } = fakeServer();
    const { signals, exit, done } = setup(() => starting.promise);

    await turn();
    signals.emit("SIGINT");
    signals.emit("SIGTERM");
    starting.resolve(server);
    await done;
    signals.emit("SIGTERM");
    await turn();

    expect(close).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith({ signal: "SIGINT" }, "shutting down");
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits with the start-up error status, not 0, when start-up fails after an early signal", async () => {
    const starting = deferred<RunningServer>();
    const failure = new ConfigError(["data_dir: nope"]);
    const { signals, exit, reportStartFailure, done } = setup(() => starting.promise);
    reportStartFailure.mockReturnValue(EXIT_CONFIG);

    await turn();
    signals.emit("SIGTERM");
    await turn();
    starting.reject(failure);
    await done;

    expect(reportStartFailure).toHaveBeenCalledWith(failure);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(EXIT_CONFIG);
  });

  it("treats a startServer that throws at once as a start-up failure", async () => {
    const { exit, reportStartFailure, done } = setup(() => {
      throw new Error("boom");
    });
    await done;
    expect(reportStartFailure).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("shuts down at once on a signal after start-up and exits 0", async () => {
    const { server, close } = fakeServer();
    const { signals, exit, done } = setup(() => Promise.resolve(server));
    await done;
    expect(close).not.toHaveBeenCalled();

    signals.emit("SIGTERM");
    await turn();
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits 1 when shutdown fails, and logs it", async () => {
    const { server, error } = fakeServer(() => Promise.reject(new Error("close failed")));
    const { signals, exit, done } = setup(() => Promise.resolve(server));
    await done;
    signals.emit("SIGTERM");
    await turn();
    expect(error).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("keeps ignoring signals while shutting down, and removes its listeners just before exit", async () => {
    const closing = deferred<void>();
    const { server, close } = fakeServer(() => closing.promise);
    const { signals, exit, done } = setup(() => Promise.resolve(server));
    await done;
    expect(signals.listenerCount("SIGTERM")).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(1);

    signals.emit("SIGTERM");
    await turn();
    // Still shutting down: a second signal changes nothing, and the handlers stay.
    signals.emit("SIGINT");
    expect(close).toHaveBeenCalledTimes(1);
    expect(signals.listenerCount("SIGTERM")).toBe(1);
    expect(exit).not.toHaveBeenCalled();

    closing.resolve();
    await turn();
    expect(exit).toHaveBeenCalledWith(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
    expect(signals.listenerCount("SIGINT")).toBe(0);
  });

  it("removes its listeners after a start-up failure", async () => {
    const { signals, exit, done } = setup(() => Promise.reject(new Error("nope")));
    await done;
    expect(exit).toHaveBeenCalledWith(1);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
    expect(signals.listenerCount("SIGINT")).toBe(0);
  });

  it("uses the real process signals by default and leaves no listener behind", async () => {
    const before = [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
    const starting = deferred<RunningServer>();
    const { server, close } = fakeServer();
    const exit = vi.fn<(code: number) => void>();
    const done = runServer({
      startServer: () => starting.promise,
      exit,
      reportStartFailure: () => 1,
    });
    expect(process.listenerCount("SIGTERM")).toBe(before[0]! + 1);

    // emit() runs the listeners without sending a signal to the test process.
    process.emit("SIGTERM");
    starting.resolve(server);
    await done;
    await turn();

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")]).toEqual(before);
  });
});
