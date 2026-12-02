import { describe, expect, it } from "vitest";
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
});
