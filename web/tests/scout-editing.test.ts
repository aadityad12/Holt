import type { FileContent, SaveFileResponse } from "@holt/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileBuffer, SAVE_AFTER_MS } from "../src/scout/file-buffer.js";
import { edits, merge } from "../src/scout/merge.js";

const apply = (text: string, changes: ReturnType<typeof edits>) =>
  [...changes]
    .reverse()
    .reduce((now, { from, to, insert }) => now.slice(0, from) + insert + now.slice(to), text);

describe("merge", () => {
  const base = "a\nb\nc\nd\ne\n";

  it("keeps what both sides changed in different places", () => {
    expect(merge(base, "A\nb\nc\nd\ne\n", "a\nb\nc\nd\nE\n")).toBe("A\nb\nc\nd\nE\n");
    expect(merge(base, "a\nc\nd\ne\n", "a\nb\nc\nd\ne\nf\n")).toBe("a\nc\nd\ne\nf\n");
  });

  it("takes the side that changed, and a change that both made only once", () => {
    expect(merge(base, base, "x\n")).toBe("x\n");
    expect(merge(base, "x\n", base)).toBe("x\n");
    expect(merge(base, "a\nB\nc\nd\ne\n", "a\nB\nc\nd\nE\n")).toBe("a\nB\nc\nd\nE\n");
  });

  it("does not guess when both changed the same lines or wrote in the same place", () => {
    expect(merge(base, "a\nmine\nc\nd\ne\n", "a\ntheirs\nc\nd\ne\n")).toBeNull();
    expect(merge(base, "a\nmine\nb\nc\nd\ne\n", "a\ntheirs\nb\nc\nd\ne\n")).toBeNull();
  });

  it("tells a last line without a line break from one with it", () => {
    expect(merge("a\nx\nb", "a\nx\nb\n", "A\nx\nb")).toBe("A\nx\nb\n");
  });
});

describe("edits", () => {
  it.each([
    ["a\nb\nc\n", "a\nB\nc\nd\n"],
    ["", "new\n"],
    ["gone\n", ""],
    ["a\nb", "b"],
  ])("makes %j into %j", (before, after) => {
    expect(apply(before, edits(before, after))).toBe(after);
  });

  it("leaves the lines that stay alone", () => {
    expect(edits("a\nb\nc\n", "a\nB\nc\n")).toEqual([{ from: 2, to: 4, insert: "B\n" }]);
  });
});

/** A disk that the agent writes too. Versions count up. */
function disk(text: string) {
  const file = { text, version: 1, readOnly: null as string | null };
  const saves: string[] = [];
  let fail = "";
  const read = vi.fn(async (): Promise<FileContent> => ({
    state: "ok",
    version: String(file.version),
    text: file.text,
    read_only: file.readOnly,
  }));
  const buffer = new FileBuffer({
    read,
    save: async (version, next): Promise<SaveFileResponse> => {
      if (fail !== "") throw new Error(fail);
      if (version !== String(file.version)) return { state: "conflict" };
      saves.push(next);
      file.text = next;
      file.version += 1;
      return { state: "saved", version: String(file.version) };
    },
    messageOf: (error) => (error as Error).message,
  });
  return {
    file,
    saves,
    read,
    buffer,
    failWith: (message: string) => (fail = message),
    agentWrites: (next: string) => {
      file.text = next;
      file.version += 1;
    },
  };
}

describe("FileBuffer", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const wait = () => vi.advanceTimersByTimeAsync(SAVE_AFTER_MS + 10);

  it("saves once the owner pauses, with the text as it is then", async () => {
    const { buffer, saves } = disk("a\n");
    await buffer.refresh();
    buffer.edit("ab\n");
    buffer.edit("abc\n");
    expect(buffer.dirty).toBe(true);
    expect(saves).toEqual([]);
    await wait();
    expect(saves).toEqual(["abc\n"]);
    expect([buffer.saveState, buffer.dirty]).toEqual(["saved", false]);
  });

  it("shows what the agent wrote, and says that it was not the owner", async () => {
    const { buffer, agentWrites } = disk("a\n");
    await buffer.refresh();
    agentWrites("a\nagent\n");
    await buffer.refresh();
    expect([buffer.text, buffer.remoteChanges, buffer.dirty]).toEqual(["a\nagent\n", 1, false]);
  });

  it("brings both together when the agent wrote meanwhile, and saves the result", async () => {
    const { buffer, file, agentWrites } = disk("a\nb\nc\nd\n");
    await buffer.refresh();
    buffer.edit("mine\nb\nc\nd\n");
    agentWrites("a\nb\nc\nagent\n");
    // The save is refused, reads the file, merges, and saves again.
    await wait();
    await wait();
    expect(file.text).toBe("mine\nb\nc\nagent\n");
    expect(buffer.text).toBe(file.text);
    expect(buffer.saveState).toBe("saved");
  });

  it.each([
    ["mine", "mine\n"],
    ["theirs", "agent\n"],
  ] as const)("asks when both changed the same line, and keeps %s", async (keep, left) => {
    const { buffer, file, saves, agentWrites } = disk("a\n");
    await buffer.refresh();
    buffer.edit("mine\n");
    agentWrites("agent\n");
    await buffer.refresh();
    await wait();
    expect(buffer.saveState).toBe("conflict");
    expect([buffer.text, file.text, saves.length]).toEqual(["mine\n", "agent\n", 0]);
    buffer.resolve(keep);
    await wait();
    expect([buffer.text, file.text, buffer.saveState]).toEqual([left, left, "saved"]);
  });

  it("keeps the text when it cannot be saved, and saves it when asked again", async () => {
    const { buffer, file, failWith } = disk("a\n");
    await buffer.refresh();
    failWith("The box is offline.");
    buffer.edit("b\n");
    await wait();
    expect([buffer.saveState, buffer.saveError, buffer.text]).toEqual([
      "failed",
      "The box is offline.",
      "b\n",
    ]);
    failWith("");
    await buffer.save();
    expect(file.text).toBe("b\n");
  });

  it("does not take a reading that began before a save for a newer text", async () => {
    const { buffer, read } = disk("a\n");
    await buffer.refresh();
    let answer: (found: FileContent) => void = () => undefined;
    read.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const reading = buffer.refresh();
    buffer.edit("b\n");
    await buffer.save();
    answer({ state: "ok", version: "1", text: "a\n", read_only: null });
    await reading;
    expect(buffer.text).toBe("b\n");
  });

  it("gives a file its own line breaks back", async () => {
    const { buffer, saves } = disk("a\r\nb\r\n");
    await buffer.refresh();
    expect(buffer.text).toBe("a\nb\n");
    buffer.edit("a\nB\n");
    await wait();
    expect(saves).toEqual(["a\r\nB\r\n"]);
  });

  it("does not change a file whose lines end in two ways, or one it may not", async () => {
    for (const text of ["a\r\nb\n", "a\rb\n"]) {
      const { buffer } = disk(text);
      await buffer.refresh();
      expect(buffer.readOnly).toMatch(/two different ways/);
    }
    const { buffer, file, saves } = disk("secret\n");
    file.readOnly = "It holds a secret.";
    await buffer.refresh();
    buffer.edit("changed\n");
    await wait();
    expect([buffer.text, saves.length]).toEqual(["secret\n", 0]);
  });

  it("does not drop text that is not saved when the file is gone", async () => {
    const { buffer, read } = disk("a\n");
    await buffer.refresh();
    buffer.edit("b\n");
    read.mockResolvedValue({ state: "missing" });
    await buffer.refresh();
    expect([buffer.state.kind, buffer.text]).toEqual(["ready", "b\n"]);
  });

  it("says why a file cannot be opened", async () => {
    const { buffer, read } = disk("");
    read.mockResolvedValueOnce({ state: "binary" });
    await buffer.refresh();
    expect(buffer.state).toEqual({ kind: "unavailable", reason: "binary" });
    const other = disk("");
    other.read.mockRejectedValueOnce(new Error("offline"));
    await other.buffer.refresh();
    expect(other.buffer.state).toEqual({ kind: "failed", message: "offline" });
  });
});
