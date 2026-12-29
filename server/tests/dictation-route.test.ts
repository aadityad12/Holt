import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { once } from "node:events";
import { WebSocket } from "ws";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionConnections } from "../src/auth/sessions.js";
import { registerDictationRoute, type DictationServices } from "../src/dictation/routes.js";

// The request rules have tests of their own; here the device is signed in.
vi.mock("../src/auth/rules.js", () => ({ sessionOf: () => ({ id: 1 }) }));

let app: FastifyInstance;
afterEach(async () => {
  await app.close();
});

/** What the browser gets when it sends two bytes every 10 ms and never stops. */
async function drip(
  waits: DictationServices["waits"],
): Promise<{ got: unknown[]; discards: number }> {
  const discard = vi.fn();
  const job = {
    write: () => true,
    onDrain: () => undefined,
    finish: () => undefined,
    text: new Promise<string>(() => undefined),
    discard,
  };
  app = Fastify();
  await app.register(websocket);
  await app.register(async (scope) => {
    registerDictationRoute(scope, {
      speech: { available: () => true, open: async () => job },
      connections: { track: () => () => undefined } as unknown as SessionConnections,
      ...(waits === undefined ? {} : { waits }),
    });
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const ws = new WebSocket(`${address.replace("http", "ws")}/dictation`);
  const got: unknown[] = [];
  let sending: ReturnType<typeof setInterval> | undefined;
  ws.on("message", (data) => {
    got.push(JSON.parse((data as Buffer).toString("utf8")));
    sending ??= setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.send(Buffer.alloc(2));
    }, 10);
  });
  await once(ws, "close");
  clearInterval(sending);
  return { got, discards: discard.mock.calls.length };
}

it("ends a recording that takes too long, also when sound keeps coming", async () => {
  const { got, discards } = await drip({ silentMs: 2000, recordingMs: 150 });
  expect(got).toEqual([{ type: "ready" }, { type: "error", reason: "too_long" }]);
  expect(discards).toBeGreaterThan(0);
});

it("ends a recording when no sound comes", async () => {
  const { got } = await drip({ silentMs: 5, recordingMs: 2000 });
  expect(got).toEqual([{ type: "ready" }, { type: "error", reason: "idle" }]);
});
