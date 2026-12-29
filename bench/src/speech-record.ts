import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseFlags } from "./client.js";
import { readPrompts } from "./speech.js";

/** Shows each prompt and records it with ffmpeg on a Mac. Prompts already recorded are skipped. */
async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2), new Set(["out", "mic"]));
  if (flags.out === undefined) throw new Error("--out <folder outside the repository> is required");
  if (process.platform !== "darwin") throw new Error("recording works on a Mac only");
  const out = resolve(flags.out);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const left = readPrompts().filter((prompt) => !existsSync(join(out, `${prompt.id}.wav`)));
  console.log(`${left.length} prompts to read. Speak as you normally would. Ctrl+C stops.\n`);
  for (const prompt of left) {
    for (let again = true; again;) {
      console.log(`\n${prompt.id}. ${prompt.text}\n`);
      await ask.question("Press Enter, then read it aloud. ");
      const part = join(out, `${prompt.id}.part.wav`);
      const recorder = spawn(
        "ffmpeg",
        // prettier-ignore
        ["-hide_banner", "-loglevel", "error", "-y", "-f", "avfoundation", "-i", `:${flags.mic ?? "default"}`,
          "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", part],
        { stdio: ["pipe", "ignore", "inherit"] },
      );
      const ended = once(recorder, "exit");
      await ask.question("Recording… press Enter when you have finished. ");
      recorder.stdin.end("q");
      const [code] = (await ended) as [number | null];
      if (code !== 0) {
        throw new Error("ffmpeg could not record. Allow the microphone for your terminal app.");
      }
      again = (await ask.question("Enter to keep it, r to record it again. ")).trim() === "r";
      if (!again) renameSync(part, join(out, `${prompt.id}.wav`));
    }
  }
  ask.close();
  console.log(`\nDone. The recordings are in ${out}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
