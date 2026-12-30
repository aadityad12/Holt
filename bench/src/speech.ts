import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseFlags } from "./client.js";
import { joinTerms, missedTerms, readWav, toWords, wordErrors } from "./speech-score.js";
import { computeStats } from "./stats.js";

export interface Prompt {
  id: string;
  text: string;
  terms: string[];
}

interface Clip {
  id: string;
  text: string;
  seconds: number;
  ms: number;
}

interface ModelRun {
  backend: string;
  loadMs: number;
  peakMb: number;
  clips: Clip[];
}

const RATE = 16_000;
const FLAGS = new Set(["models", "recordings", "backend", "threads", "silence", "show"]);

export function readPrompts(): Prompt[] {
  return JSON.parse(
    readFileSync(new URL("../speech/prompts.json", import.meta.url), "utf8"),
  ) as Prompt[];
}

/** One model in this process, which holds nothing else, so its peak memory is the model's. */
async function runModel(
  model: string,
  recordings: string,
  backend: string,
  threads: number,
  silence: number,
): Promise<ModelRun> {
  const { TranscribeModel } = await import("transcribe-cpp");
  const audio = readPrompts()
    .map((prompt) => ({ id: prompt.id, path: join(recordings, `${prompt.id}.wav`) }))
    .filter(({ path }) => existsSync(path))
    .map(({ id, path }) => ({ id, pcm: readWav(readFileSync(path)) }));
  const started = performance.now();
  const loaded = await TranscribeModel.load(model, { backend: backend === "cpu" ? "cpu" : "auto" });
  const loadMs = performance.now() - started;
  const session = loaded.createSession({ nThreads: threads });
  // The first run also sets the model up. Holt will do that before the owner stops speaking.
  await session.run(new Float32Array(RATE));
  const clips: Clip[] = [];
  for (const { id, pcm } of audio) {
    // Without quiet at the end, a model can leave out the last word.
    const padded = new Float32Array(pcm.length + Math.round((silence / 1000) * RATE));
    padded.set(pcm);
    const from = performance.now();
    const { text } = await session.run(padded);
    clips.push({ id, text, seconds: pcm.length / RATE, ms: performance.now() - from });
  }
  const run = {
    backend: loaded.backend,
    loadMs,
    // Kilobytes, on macOS and Linux alike.
    peakMb: process.resourceUsage().maxRSS / 1024,
    clips,
  };
  session.dispose();
  loaded.dispose();
  return run;
}

export function report(prompts: readonly Prompt[], clips: readonly Clip[]) {
  const said = new Map(prompts.map((prompt) => [prompt.id, prompt]));
  let words = 0;
  let errors = 0;
  let terms = 0;
  let missed = 0;
  let seconds = 0;
  let ms = 0;
  const lines: string[] = [];
  for (const clip of clips) {
    const prompt = said.get(clip.id);
    if (prompt === undefined) continue;
    const wanted = joinTerms(toWords(prompt.text), prompt.terms);
    const wrong = wordErrors(wanted, joinTerms(toWords(clip.text), prompt.terms));
    const lost = missedTerms(prompt.terms, clip.text);
    words += wanted.length;
    errors += wrong;
    terms += prompt.terms.length;
    missed += lost.length;
    seconds += clip.seconds;
    ms += clip.ms;
    if (wrong > 0 || lost.length > 0) {
      lines.push(
        `${clip.id} (${wrong} wrong${lost.length === 0 ? "" : `, missed ${lost.join(", ")}`})`,
        `   said:  ${prompt.text}`,
        `   heard: ${clip.text.trim()}`,
      );
    }
  }
  return {
    errorPercent: words === 0 ? 0 : (100 * errors) / words,
    missed: `${missed} of ${terms}`,
    msPer10s: seconds === 0 ? 0 : (ms / seconds) * 10,
    slowestMs: computeStats(clips.map((clip) => clip.ms)).maxMs,
    lines,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "one") {
    const [, model = "", recordings = "", backend = "cpu", threads = "0", silence = "0"] = argv;
    const run = await runModel(model, recordings, backend, Number(threads), Number(silence));
    process.stdout.write(`\n${JSON.stringify(run)}\n`);
    return;
  }
  const flags = parseFlags(argv, FLAGS);
  if (flags.models === undefined || flags.recordings === undefined) {
    throw new Error("--models <folder of .gguf files> and --recordings <folder> are required");
  }
  const backend = flags.backend ?? "cpu";
  if (backend !== "cpu" && backend !== "auto") throw new Error("--backend is cpu or auto");
  const threads = Number(flags.threads ?? "0");
  if (!Number.isInteger(threads) || threads < 0) throw new Error("--threads is a whole number");
  const silence = Number(flags.silence ?? "500");
  if (!(silence >= 0 && silence <= 5000)) throw new Error("--silence is 0 to 5000 milliseconds");
  const folder = resolve(flags.models);
  const recordings = resolve(flags.recordings);
  const prompts = readPrompts();
  const recorded = prompts.filter((prompt) => existsSync(join(recordings, `${prompt.id}.wav`)));
  const models = readdirSync(folder).filter((name) => name.endsWith(".gguf"));
  if (models.length === 0) throw new Error(`no .gguf models in ${folder}`);
  if (recorded.length === 0) throw new Error(`no recordings in ${recordings}`);

  console.log(
    `${cpus()[0]?.model ?? "Unknown CPU"}, ${cpus().length} cores, ` +
      `${Math.round(totalmem() / 1024 ** 3)} GB; ${recorded.length} of ${prompts.length} recordings\n`,
  );
  console.log(
    "| Model | Runs on | Word errors | Missed terms | Per 10 s of speech (ms) | Slowest clip (ms) | Load (ms) | Peak memory (MB) |",
  );
  console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  const details: string[] = [];
  // One after the other: models that run at the same time would slow each other down.
  for (const name of models) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        ...process.execArgv,
        fileURLToPath(import.meta.url),
        "one",
        join(folder, name),
        recordings,
        backend,
        String(threads),
        String(silence),
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    const run = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as ModelRun;
    const result = report(prompts, run.clips);
    const title = basename(name, ".gguf");
    console.log(
      `| ${title} | ${run.backend} | ${result.errorPercent.toFixed(1)}% | ${result.missed} | ` +
        `${result.msPer10s.toFixed(0)} | ${result.slowestMs.toFixed(0)} | ` +
        `${run.loadMs.toFixed(0)} | ${run.peakMb.toFixed(0)} |`,
    );
    details.push(`\n## ${title}\n`, ...result.lines);
  }
  if (flags.show !== "no") console.log(details.join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
