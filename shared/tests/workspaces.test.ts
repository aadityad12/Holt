import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  auditFindingSchema,
  sanitizeWorkspaceStatus,
  workspacesResponseSchema,
  workspaceStatusSchema,
} from "../src/index.js";

const status = {
  exists: true,
  origin_url: "https://github.com/o/r",
  branch: null,
  dirty: false,
  unpushed_branches: ["fix/1"],
  default_branch: "main",
  size_kb: 12,
};

const summary = {
  repo: "o/r",
  dir: "/srv/agent/oss-contrib/o__r",
  created_at: "2026-12-01T00:00:00.000Z",
  last_used_at: "2026-12-01T00:00:00.000Z",
  status,
  active_session: { id: "work-0a1b2c3d", key: "o/r#7" },
  size_kb: 12,
  audit_findings: [{ kind: "config", path: "/p", key: "core.pager", detail: "d" }],
};

describe("workspace schemas", () => {
  it("accepts what agentctl prints, and nothing short of it", () => {
    expect(workspaceStatusSchema.parse(status)).toEqual(status);
    for (const key of Object.keys(status)) {
      expect(workspaceStatusSchema.safeParse({ ...status, [key]: undefined }).success).toBe(false);
    }
    expect(workspaceStatusSchema.safeParse({ ...status, size_kb: -1 }).success).toBe(false);
  });

  it("preserves exact branch names on parse and cleans them for display", () => {
    const hostile = "fix/\u001b[2J\u202e\u2066\u200b\u2028\u009b\ud800";
    const cleaned = `fix/\ufffd[2J${"\ufffd".repeat(6)}`;
    const raw = workspaceStatusSchema.parse({
      ...status,
      branch: hostile,
      default_branch: "m".repeat(300),
      unpushed_branches: [hostile, "fix/1\u200b", "m".repeat(255), "é/topic."],
    });
    expect(raw.branch).toBe(hostile);
    expect(raw.default_branch).toBe("m".repeat(300));
    const display = sanitizeWorkspaceStatus(raw);
    expect(display.branch).toBe(cleaned);
    expect(display.default_branch).toBe(`${"m".repeat(254)}…`);
    // Replaced, so it does not read as the branch "fix/1".
    expect(display.unpushed_branches).toEqual([
      cleaned,
      "fix/1\ufffd",
      "m".repeat(255),
      "é/topic.",
    ]);
    // The web client parses what the server already cleaned.
    expect(workspaceStatusSchema.parse(display)).toEqual(display);
  });

  it("accepts a clone with no usable origin, and only an ASCII folder name", () => {
    expect(workspaceStatusSchema.safeParse({ ...status, origin_url: null }).success).toBe(true);
    expect(workspaceStatusSchema.safeParse({ ...status, dir_name: "O__r.js-x" }).success).toBe(
      true,
    );
    // U+212A, the Kelvin sign, lowers to an ASCII "k".
    for (const dir_name of ["\u212a__r", "o__r/..", "o r", ""]) {
      expect(workspaceStatusSchema.safeParse({ ...status, dir_name }).success).toBe(false);
    }
  });

  it("accepts a workspace list, with nulls where nothing is known", () => {
    const unknown = {
      ...summary,
      status: null,
      active_session: null,
      size_kb: null,
      audit_findings: null,
    };
    const response = { workspaces: [summary, unknown] };
    expect(workspacesResponseSchema.parse(response)).toEqual(response);
    expect(
      workspacesResponseSchema.safeParse({ workspaces: [{ ...summary, repo: 7 }] }).success,
    ).toBe(false);
  });

  it("knows the kinds of finding", () => {
    expect(auditFindingSchema.safeParse({ kind: "hook", path: "p", detail: "d" }).success).toBe(
      true,
    );
    expect(auditFindingSchema.safeParse({ kind: "other", path: "p", detail: "d" }).success).toBe(
      false,
    );
  });

  it("builds schemas without code generation, for the browser's CSP", () => {
    expect(z.config().jitless).toBe(true);
  });
});
