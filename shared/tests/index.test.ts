import { describe, expect, it, vi } from "vitest";
import { apiErrorSchema, auditResponseSchema, statusResponseSchema } from "../src/index.js";

describe("shared schemas", () => {
  it("validates status responses", () => {
    expect(
      statusResponseSchema.parse({
        version: "0.1.0",
        uptime_seconds: 42,
        database: { state: "ok", schema_version: 3 },
      }),
    ).toEqual({
      version: "0.1.0",
      uptime_seconds: 42,
      database: { state: "ok", schema_version: 3 },
    });

    expect(
      statusResponseSchema.parse({
        version: "0.1.0",
        uptime_seconds: 0,
        database: { state: "error" },
      }),
    ).toEqual({
      version: "0.1.0",
      uptime_seconds: 0,
      database: { state: "error" },
    });

    expect(() =>
      statusResponseSchema.parse({
        version: "0.1.0",
        uptime_seconds: -1,
        database: { state: "ok", schema_version: 1 },
      }),
    ).toThrow();
  });

  it("validates audit responses and API errors", () => {
    expect(
      auditResponseSchema.parse({
        entries: [
          {
            id: 1,
            ts: "2026-12-01T00:00:00.000Z",
            actor: "system",
            peer: "",
            action: "server.start",
            target: "",
            result: "ok",
            detail: { version: "0.1.0" },
            prev_hash: "0".repeat(64),
            hash: "a".repeat(64),
          },
        ],
        next_before: null,
      }).entries,
    ).toHaveLength(1);

    expect(apiErrorSchema.parse({ error: "unauthorized" })).toEqual({ error: "unauthorized" });
  });

  it("enables zod jitless mode and never invokes Function on import or parse", async () => {
    vi.resetModules();
    const originalFunction = globalThis.Function;
    const functionSpy = vi.fn((...args: string[]) => {
      throw new Error(`Unexpected Function() call: ${args.join(", ")}`);
    });
    globalThis.Function = functionSpy as unknown as FunctionConstructor;
    try {
      const [{ z }, schemas] = await Promise.all([import("zod"), import("../src/schemas.js")]);
      expect(z.config().jitless).toBe(true);
      expect(
        schemas.statusResponseSchema.parse({
          version: "0.1.0",
          uptime_seconds: 42,
          database: { state: "ok", schema_version: 3 },
        }),
      ).toEqual({
        version: "0.1.0",
        uptime_seconds: 42,
        database: { state: "ok", schema_version: 3 },
      });
      expect(
        schemas.auditResponseSchema.parse({
          entries: [
            {
              id: 1,
              ts: "2026-12-01T00:00:00.000Z",
              actor: "system",
              peer: "",
              action: "server.start",
              target: "",
              result: "ok",
              detail: { version: "0.1.0" },
              prev_hash: "0".repeat(64),
              hash: "a".repeat(64),
            },
          ],
          next_before: null,
        }).entries,
      ).toHaveLength(1);
      expect(schemas.apiErrorSchema.parse({ error: "unauthorized" })).toEqual({
        error: "unauthorized",
      });
      expect(functionSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.Function = originalFunction;
    }
  });
});
