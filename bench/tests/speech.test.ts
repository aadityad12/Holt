import { describe, expect, it } from "vitest";
import { readPrompts, report } from "../src/speech.js";
import { joinTerms, missedTerms, readWav, toWords, wordErrors } from "../src/speech-score.js";

function wav(samples: readonly number[], rate = 16_000, extra = Buffer.alloc(0)): Buffer {
  const format = Buffer.alloc(24);
  format.write("fmt ", 0, "latin1");
  format.writeUInt32LE(16, 4);
  format.writeUInt16LE(1, 8);
  format.writeUInt16LE(1, 10);
  format.writeUInt32LE(rate, 12);
  format.writeUInt32LE(rate * 2, 16);
  format.writeUInt16LE(2, 20);
  format.writeUInt16LE(16, 22);
  const data = Buffer.alloc(8 + samples.length * 2);
  data.write("data", 0, "latin1");
  data.writeUInt32LE(samples.length * 2, 4);
  samples.forEach((sample, index) => data.writeInt16LE(sample, 8 + index * 2));
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.write("WAVE", 8, "latin1");
  return Buffer.concat([head, format, extra, data]);
}

describe("speech scores", () => {
  it("ignores capitals, punctuation and apostrophes", () => {
    expect(toWords("Don’t push, yet!")).toEqual(["dont", "push", "yet"]);
  });

  it("counts changed, missing and added words", () => {
    const said = toWords("run the type check");
    expect(wordErrors(said, said)).toBe(0);
    expect(wordErrors(said, toWords("run a type check"))).toBe(1);
    expect(wordErrors(said, toWords("run type check"))).toBe(1);
    expect(wordErrors(said, toWords("run the the type check"))).toBe(1);
    expect(wordErrors(said, [])).toBe(4);
    expect(wordErrors([], said)).toBe(4);
  });

  it("finds a term split into words, but not inside another word", () => {
    expect(missedTerms(["TypeScript"], "Open the type script config")).toEqual([]);
    expect(missedTerms(["Claude Code"], "Ask cloud code to check")).toEqual(["Claude Code"]);
    expect(missedTerms(["Git"], "A digital clock")).toEqual(["Git"]);
    expect(missedTerms(["Git"], "Use GitHub")).toEqual(["Git"]);
  });

  it("joins a split term and leaves other words alone", () => {
    expect(joinTerms(toWords("the type script config, type it"), ["TypeScript"])).toEqual([
      "the",
      "typescript",
      "config",
      "type",
      "it",
    ]);
    expect(joinTerms(["a", "b"], [])).toEqual(["a", "b"]);
  });

  it("reports totals over all clips", () => {
    const prompts = [{ id: "01", text: "Use Zod here now", terms: ["Zod"] }];
    const result = report(prompts, [{ id: "01", text: "Use sod here now.", seconds: 2, ms: 100 }]);
    expect(result).toMatchObject({ errorPercent: 25, missed: "1 of 1", msPer10s: 500 });
    expect(result.lines.join("\n")).toContain("missed Zod");
  });

  it("has a different id and its own terms in every prompt", () => {
    const prompts = readPrompts();
    expect(new Set(prompts.map((prompt) => prompt.id)).size).toBe(prompts.length);
    for (const prompt of prompts) expect(missedTerms(prompt.terms, prompt.text)).toEqual([]);
  });
});

describe("readWav", () => {
  it("reads the samples and skips other chunks", () => {
    const list = Buffer.from("LIST\u0003\0\0\0abc\0", "latin1");
    expect([...readWav(wav([0, 16384, -32768], 16_000, list))]).toEqual([0, 0.5, -1]);
  });

  it("refuses other rates and other files", () => {
    expect(() => readWav(wav([1], 44_100))).toThrow("16 kHz");
    expect(() => readWav(Buffer.from("hello, this is text"))).toThrow("not a WAV");
    expect(() => readWav(wav([]).subarray(0, 36))).toThrow("no sound");
  });
});
