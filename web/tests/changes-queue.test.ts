import { describe, expect, it } from "vitest";
import { createQueue } from "../src/changes/queue.js";

describe("createQueue", () => {
  it("runs a few at a time, skips what is not ready and lets a job be taken back", async () => {
    const queue = createQueue(2);
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    let visible = false;
    const add = (name: string, ready = () => true) =>
      queue.add(() => {
        started.push(name);
        return new Promise<void>((resolve) => finish.set(name, resolve));
      }, ready);
    add("a");
    add("hidden", () => visible);
    add("b");
    add("c");
    const cancel = add("d");
    add("e");
    expect(started).toEqual(["a", "b"]);
    cancel();
    finish.get("a")!();
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["a", "b", "c"]);
    visible = true;
    queue.pump();
    expect(started).toEqual(["a", "b", "c"]);
    finish.get("b")!();
    finish.get("c")!();
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["a", "b", "c", "hidden", "e"]);
  });
});
