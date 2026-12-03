import { describe, expect, it } from "vitest";
import {
  actionDispatchResponseSchema,
  pendingActionSchema,
  pendingResponseSchema,
} from "../src/index.js";

const row = {
  id: 1,
  key: "o/r#7",
  action: "later",
  dispatched_at: "2026-12-01T00:00:00.000Z",
  run_id: null,
  run_url: null,
  status: "dispatched",
  finished_at: null,
  error: null,
};

describe("action schemas", () => {
  it("reads both answers of POST /api/actions", () => {
    expect(actionDispatchResponseSchema.parse({ ok: true, pending: row })).toMatchObject({
      pending: row,
    });
    expect(actionDispatchResponseSchema.parse({ ok: false, error: "bad action" })).toEqual({
      ok: false,
      error: "bad action",
    });
    expect(actionDispatchResponseSchema.safeParse({ ok: true }).success).toBe(false);
  });

  it("reads GET /api/pending and refuses an unknown status", () => {
    const finished = {
      ...row,
      status: "timed_out",
      run_id: 5,
      run_url: "https://github.com/o/r/actions/runs/5",
      finished_at: row.dispatched_at,
      error: "check GitHub",
    };
    expect(pendingResponseSchema.parse({ pending: [row, finished] }).pending).toHaveLength(2);
    expect(pendingActionSchema.safeParse({ ...row, status: "lost" }).success).toBe(false);
  });
});
