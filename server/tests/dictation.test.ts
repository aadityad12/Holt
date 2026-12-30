import { once } from "node:events";
import type { Server } from "node:net";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { WebSocket } from "ws";
import {
  DICTATION_MAX_BYTES,
  DICTATION_MAX_FRAME_BYTES,
  dictationServerMessageSchema,
  TERMINAL_CLOSE_SIGNED_OUT,
  type DictationServerMessage,
} from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { revokeAllSessions } from "../src/auth/sessions.js";
import { removeFillers } from "../src/dictation/clean.js";
import {
  recognizeInPieces,
  type Recognition,
  type Recognizer,
} from "../src/dictation/recognizer.js";
import { Splitter } from "../src/dictation/splitter.js";
import { createSpeechClient } from "../src/dictation/speech-client.js";
import { createSpeechServer } from "../src/dictation/speech-server.js";
import { startFullApp, type FullApp } from "./boundaries/full-app.js";
import { makeTempDir } from "./helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const PHONE = "100.64.0.2";
const SAID = "um, change the private launch date";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A model that "hears" the number of samples, or a fixed text. */
class FakeRecognizer implements Recognizer {
  samples: number[] = [];
  started = 0;
  closed = 0;
  text: string | undefined;
  /** Set to hold the model up until it is called. */
  gate: Promise<void> | undefined;
  breaks: "feed" | "finish" | undefined;

  async start(): Promise<Recognition> {
    this.started += 1;
    let heard = 0;
    return {
      feed: async (samples) => {
        await this.gate;
        if (this.breaks === "feed") throw new Error(SAID);
        heard += samples.length;
        this.samples.push(...samples.slice(0, 4));
      },
      finish: async () => {
        await this.gate;
        if (this.breaks === "finish") throw new Error(SAID);
        return this.text ?? `heard ${heard}`;
      },
      close: () => {
        this.closed += 1;
      },
    };
  }
}

interface Service {
  server: Server;
  model: FakeRecognizer;
  log: string[];
  onIdle: ReturnType<typeof vi.fn<() => void>>;
  load: ReturnType<typeof vi.fn<() => Promise<Recognizer>>>;
}

async function startService(path: string, idleMs = 60_000): Promise<Service> {
  const model = new FakeRecognizer();
  const log: string[] = [];
  const onIdle = vi.fn<() => void>();
  const load = vi.fn<() => Promise<Recognizer>>(async () => model);
  const server = createSpeechServer({ load, idleMs, onIdle, log: (line) => log.push(line) });
  server.listen(path);
  await once(server, "listening");
  cleanups.push(() => server.close());
  return { server, model, log, onIdle, load };
}

const sound = (samples: number): Buffer => Buffer.alloc(samples * 2, 1);
const socketIn = (app: FullApp): string => join(dirname(app.webSocket), "speech.sock");

interface Client {
  ws: WebSocket;
  got: DictationServerMessage[];
  closed: Promise<{ code: number; reason: string }>;
  ready: () => Promise<void>;
  stop: () => void;
}

function dictate(app: FullApp, cookie: string): Client {
  const ws = new WebSocket(`ws+unix://${app.webSocket}:/ws/dictation`, {
    headers: { cookie, origin: ORIGIN, "x-forwarded-for": PHONE },
  });
  const got: DictationServerMessage[] = [];
  ws.on("message", (data: Buffer) => {
    got.push(dictationServerMessageSchema.parse(JSON.parse(data.toString("utf8"))));
  });
  ws.on("error", () => undefined);
  cleanups.push(() => {
    ws.terminate();
  });
  return {
    ws,
    got,
    closed: new Promise((resolve) => {
      ws.on("close", (code, reason) => {
        resolve({ code, reason: reason.toString() });
      });
    }),
    ready: () =>
      vi.waitFor(() => {
        expect(got[0]).toEqual({ type: "ready" });
      }),
    stop: () => {
      ws.send(JSON.stringify({ type: "stop" }));
    },
  };
}

describe("removeFillers", () => {
  it.each([
    ["Um, open the file.", "Open the file."],
    ["um uh open the file", "Open the file"],
    ["Open the, um, file.", "Open the file."],
    ["Open the uh file.", "Open the file."],
    ["It is done. Um, next one.", "It is done. Next one."],
    ["It is done um. Next one.", "It is done. Next one."],
    ["It is done, uh...", "It is done"],
    ["Um.", ""],
    ["Uhm, erm, yes", "Yes"],
  ])("%s", (said, text) => {
    expect(removeFillers(said)).toBe(text);
  });

  it.each([
    "The umbrella and the album",
    "Uh-huh, that works",
    "She studies at UM in Michigan",
    "Run it, then stop.",
    "Wait... what?",
    "",
  ])("leaves alone: %s", (text) => {
    expect(removeFillers(text)).toBe(text);
  });
});

/** Seconds of a voice (a loud tone), or of a quiet room. */
function tone(seconds: number, level: number): Float32Array {
  return Float32Array.from(
    { length: Math.round(seconds * 16_000) },
    (_, i) => level * Math.sin(i / 7) * (0.8 + 0.2 * Math.sin(i / 900)),
  );
}
const voice = (seconds: number) => tone(seconds, 0.3);
const room = (seconds: number) => tone(seconds, 0.004);

/** The lengths of the pieces, in seconds, of sound that arrives 100 ms at a time. */
function split(...parts: Float32Array[]): number[] {
  const all = parts.flatMap((part) => [...part]);
  const splitter = new Splitter();
  const pieces: Float32Array[] = [];
  for (let i = 0; i < all.length; i += 1600) {
    pieces.push(...splitter.push(Float32Array.from(all.slice(i, i + 1600))));
  }
  pieces.push(splitter.rest());
  // Every sample is in exactly one piece, in order.
  expect(pieces.flatMap((piece) => [...piece])).toEqual(all.map((sample) => Math.fround(sample)));
  return pieces.map((piece) => piece.length / 16_000);
}

describe("Splitter", () => {
  it("keeps a short recording whole, pauses included", () => {
    expect(split(voice(2), room(0.8), voice(2))).toHaveLength(1);
  });

  it("cuts in the middle of a pause once there is enough", () => {
    const pieces = split(voice(7), room(1), voice(3));
    expect(pieces).toHaveLength(2);
    expect(pieces[0]).toBeGreaterThan(7.1);
    expect(pieces[0]).toBeLessThan(7.9);
  });

  it("takes a shorter pause when the piece is longer", () => {
    expect(split(voice(8), room(0.3), voice(3))).toHaveLength(1);
    const pieces = split(voice(13), room(0.3), voice(3));
    expect(pieces).toHaveLength(2);
    expect(pieces[0]).toBeGreaterThan(13);
    expect(pieces[0]).toBeLessThan(13.3);
  });

  it("cuts somewhere when nobody pauses, at the quietest place", () => {
    const pieces = split(voice(17), tone(0.12, 0.1), voice(12));
    expect(pieces).toHaveLength(2);
    expect(pieces[0]).toBeGreaterThan(16.95);
    expect(pieces[0]).toBeLessThan(17.17);
  });

  it("copes with silence only, and with nothing", () => {
    expect(Math.max(...split(new Float32Array(16_000 * 30)))).toBeLessThanOrEqual(24);
    expect(split()).toEqual([0]);
  });
});

describe("recognizeInPieces", () => {
  it("joins the texts in order, adds quiet to each piece, and skips empty ones", async () => {
    const lengths: number[] = [];
    const answers = ["One.", " ", "Three "];
    const recognition = recognizeInPieces(async (samples) => {
      lengths.push(samples.length);
      expect(samples.slice(-8000).every((sample) => sample === 0)).toBe(true);
      return answers[lengths.length - 1] ?? "";
    });
    await recognition.feed(voice(7));
    await recognition.feed(room(1));
    expect(lengths).toHaveLength(1);
    await recognition.feed(voice(7));
    await recognition.feed(room(1));
    await recognition.feed(voice(1));
    expect(await recognition.finish()).toBe("One. Three");
    expect(lengths.reduce((sum, length) => sum + length - 8000, 0)).toBe(17 * 16_000);
  });

  it("gives no text for no sound", async () => {
    expect(await recognizeInPieces(async () => "no").finish()).toBe("");
  });
});

describe("the speech service", () => {
  it("answers with the text of all the sound, also when pieces are cut inside a sample", async () => {
    const path = join(makeTempDir(), "s.sock");
    const { model } = await startService(path);
    const job = await createSpeechClient({ socketPath: path }).open();
    const samples = Buffer.alloc(4000 * 2);
    samples.writeInt16LE(-32768, 0);
    samples.writeInt16LE(16384, 2);
    job.write(samples.subarray(0, 3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    job.write(samples.subarray(3, 5001));
    job.write(samples.subarray(5001));
    job.finish();
    expect(await job.text).toBe("heard 4000");
    expect(model.samples.slice(0, 2)).toEqual([-1, 0.5]);
    expect(model.closed).toBe(1);
  });

  it("does one recording after the other and loads the model once", async () => {
    const path = join(makeTempDir(), "s.sock");
    const { model, load } = await startService(path);
    const client = createSpeechClient({ socketPath: path });
    const first = await client.open();
    first.write(sound(2000));
    await vi.waitFor(() => {
      expect(model.started).toBe(1);
    });
    const second = await client.open();
    second.write(sound(3000));
    second.finish();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(model.started).toBe(1);
    first.finish();
    expect(await first.text).toBe("heard 2000");
    expect(await second.text).toBe("heard 3000");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("frees a discarded recording and goes on with the next", async () => {
    const path = join(makeTempDir(), "s.sock");
    const { model } = await startService(path);
    const client = createSpeechClient({ socketPath: path });
    const dropped = await client.open();
    dropped.write(sound(2000));
    await vi.waitFor(() => {
      expect(model.started).toBe(1);
    });
    dropped.discard();
    await expect(dropped.text).rejects.toThrow();
    const next = await client.open();
    next.finish();
    expect(await next.text).toBe("heard 0");
    expect(model.closed).toBe(2);
  });

  it.each(["feed", "finish"] as const)("survives a model that breaks in %s", async (where) => {
    const path = join(makeTempDir(), "s.sock");
    const { model, log } = await startService(path);
    model.breaks = where;
    const client = createSpeechClient({ socketPath: path });
    const job = await client.open();
    job.write(sound(2000));
    job.finish();
    await expect(job.text).rejects.toThrow();
    expect(model.closed).toBe(1);
    expect(log).toEqual(["a recording could not be turned into text"]);
    model.breaks = undefined;
    const next = await client.open();
    next.finish();
    expect(await next.text).toBe("heard 0");
  });

  it("tries to load the model again after it failed", async () => {
    const path = join(makeTempDir(), "s.sock");
    const { load, log } = await startService(path);
    load.mockRejectedValueOnce(new Error("no memory"));
    const client = createSpeechClient({ socketPath: path });
    const job = await client.open();
    job.finish();
    await expect(job.text).rejects.toThrow("could not do it");
    expect(log).toEqual(["the speech model could not be loaded"]);
    const next = await client.open();
    next.finish();
    expect(await next.text).toBe("heard 0");
  });

  it("refuses more sound than the limit", async () => {
    const path = join(makeTempDir(), "s.sock");
    const { model } = await startService(path);
    const job = await createSpeechClient({ socketPath: path }).open();
    job.write(Buffer.alloc(DICTATION_MAX_BYTES + 2));
    job.finish();
    await expect(job.text).rejects.toThrow();
    await vi.waitFor(() => {
      expect(model.closed).toBe(1);
    });
  });

  it("is idle only when nothing is connected", async () => {
    const path = join(makeTempDir(), "s.sock");
    const { onIdle } = await startService(path, 60);
    const socket = connect(path);
    await once(socket, "connect");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(onIdle).not.toHaveBeenCalled();
    socket.destroy();
    await vi.waitFor(() => {
      expect(onIdle).toHaveBeenCalledTimes(1);
    });
  });
});

describe("/ws/dictation", () => {
  it("turns a recording into text, and keeps it out of the log and the audit", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    const { model } = await startService(socketIn(app));
    model.text = SAID;
    expect((await app.inject({ method: "GET", url: "/api/dictation" }, cookie)).json()).toEqual({
      available: true,
    });
    const client = dictate(app, cookie);
    await client.ready();
    client.ws.send(sound(1600));
    client.ws.send(sound(1600));
    client.stop();
    expect((await client.closed).code).toBe(1000);
    expect(client.got).toEqual([
      { type: "ready" },
      { type: "text", text: "Change the private launch date" },
    ]);
    const kept = app.logs() + JSON.stringify(app.audit());
    expect(kept).not.toContain("private launch");
    const metrics = await app.inject({ method: "GET", url: "/metrics" }, cookie);
    expect(metrics.body).toContain("holt_dictation_stop_to_text_seconds_count 1");
  });

  it("says when speech is not installed, or its socket is dead", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    expect((await app.inject({ method: "GET", url: "/api/dictation" }, cookie)).json()).toEqual({
      available: false,
    });
    const client = dictate(app, cookie);
    await client.closed;
    expect(client.got).toEqual([{ type: "error", reason: "unavailable" }]);
  });

  it("takes a whole recording at once while the model is slow, without losing any", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    const { model } = await startService(socketIn(app));
    let release = (): void => undefined;
    model.gate = new Promise((resolve) => {
      release = resolve;
    });
    const client = dictate(app, cookie);
    await client.ready();
    const frames = 200;
    for (let i = 0; i < frames; i += 1) client.ws.send(Buffer.alloc(DICTATION_MAX_FRAME_BYTES, 1));
    client.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // It waits in the browser, not in Holt's memory.
    expect(client.ws.bufferedAmount).toBeGreaterThan(0);
    release();
    await client.closed;
    expect(client.got.at(-1)).toEqual({
      type: "text",
      text: `heard ${(frames * DICTATION_MAX_FRAME_BYTES) / 2}`,
    });
  });

  it.each([
    ["an odd number of bytes", Buffer.alloc(3)],
    ["an empty frame", Buffer.alloc(0)],
    ["another message", '{"type":"start"}'],
    ["text that is not JSON", "stop"],
  ])("refuses %s", async (_name, frame) => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    const { model } = await startService(socketIn(app));
    const client = dictate(app, cookie);
    await client.ready();
    client.ws.send(frame);
    await client.closed;
    expect(client.got.at(-1)).toEqual({ type: "error", reason: "bad_message" });
    await vi.waitFor(() => {
      expect(model.closed).toBe(model.started);
    });
  });

  it("cuts the connection on a frame that is too big", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    const { model } = await startService(socketIn(app));
    const client = dictate(app, cookie);
    await client.ready();
    client.ws.send(Buffer.alloc(DICTATION_MAX_FRAME_BYTES + 2));
    // 1009 if the close frame arrives before the socket is destroyed, 1006 if not.
    expect([1006, 1009]).toContain((await client.closed).code);
    await vi.waitFor(() => {
      expect(model.closed).toBe(model.started);
    });
  });

  it("answers a second recording at once with busy, and has room again after the first ends", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    await startService(socketIn(app));
    const first = dictate(app, cookie);
    await first.ready();
    const second = dictate(app, cookie);
    await second.closed;
    expect(second.got).toEqual([{ type: "error", reason: "busy" }]);
    first.ws.close();
    await first.closed;
    await vi.waitFor(async () => {
      const again = dictate(app, cookie);
      await again.ready();
    });
  });

  it("tells the browser when the service stops in the middle", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    const { model } = await startService(socketIn(app));
    model.breaks = "feed";
    const client = dictate(app, cookie);
    await client.ready();
    client.ws.send(sound(3200));
    await client.closed;
    expect(client.got.at(-1)).toEqual({ type: "error", reason: "failed" });
  });

  it("ends when the device is signed out", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    await startService(socketIn(app));
    const client = dictate(app, cookie);
    await client.ready();
    revokeAllSessions(app.server.db, Date.now());
    expect((await client.closed).code).toBe(TERMINAL_CLOSE_SIGNED_OUT);
  });
});
