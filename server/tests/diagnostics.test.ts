import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { withDeadline } from "./child-helper.js";
import { writeDiagnostics } from "../src/index.js";

/** How long a test waits for writeDiagnostics before failing instead of hanging. */
const DEADLINE_MS = 2_000;

/** A stream whose `write` does what the test says, and which never calls back on its own. */
function fakeStream(write: (text: string, callback: () => void) => void) {
  const stream = new EventEmitter() as EventEmitter & { write: typeof write };
  stream.write = write;
  return stream;
}

function settle(stream: ReturnType<typeof fakeStream>, timeoutMs = 60_000): Promise<void> {
  return withDeadline(
    writeDiagnostics("problem\n", stream as unknown as NodeJS.WritableStream, timeoutMs),
    DEADLINE_MS,
    "writeDiagnostics did not settle",
  );
}

describe("writeDiagnostics", () => {
  it("resolves once the write calls back", async () => {
    const written: string[] = [];
    const stream = fakeStream((text, callback) => {
      written.push(text);
      setImmediate(callback);
    });
    await settle(stream);
    expect(written).toEqual(["problem\n"]);
  });

  it("resolves when write throws synchronously", async () => {
    const stream = fakeStream(() => {
      throw new Error("write after end");
    });
    await expect(settle(stream)).resolves.toBeUndefined();
  });

  it("resolves after timeoutMs when the write never calls back", async () => {
    const stream = fakeStream(() => {});
    const started = Date.now();
    await settle(stream, 50);
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
  });

  it("resolves on an error event, and keeps its listener so a later error does not throw", async () => {
    const stream = fakeStream(() => {});
    const done = settle(stream);
    stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await done;
    expect(stream.listenerCount("error")).toBe(1);
    expect(() =>
      stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" })),
    ).not.toThrow();
  });
});
