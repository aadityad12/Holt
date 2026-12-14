import { describe, expect, it } from "vitest";
import { TerminalRing } from "../src/terminal/ring.js";

describe("terminal history", () => {
  it("keeps exactly the latest bytes, independent of character boundaries", () => {
    const ring = new TerminalRing(4);
    ring.append(Buffer.from([0, 1, 2, 3]));
    expect(ring.wrapped).toBe(false);
    ring.append(Buffer.from([4, 5]));
    expect([...ring.snapshot()]).toEqual([2, 3, 4, 5]);
    expect(ring.seq).toBe(6);
    expect(ring.wrapped).toBe(true);
    ring.append(Buffer.from([6, 7, 8, 9, 10]));
    expect([...ring.snapshot()]).toEqual([7, 8, 9, 10]);
    expect(ring.seq).toBe(11);
  });

  it("returns independent snapshots", () => {
    const ring = new TerminalRing(2);
    ring.append(Buffer.from("ab"));
    const snapshot = ring.snapshot();
    ring.append(Buffer.from("c"));
    expect(snapshot.toString()).toBe("ab");
    expect(ring.snapshot().toString()).toBe("bc");
  });
});
