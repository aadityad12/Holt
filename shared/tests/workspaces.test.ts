import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  auditFindingSchema,
  workspacesResponseSchema,
  workspaceStatusSchema,
} from "../src/index.js";

const status = {
  exists: true,
  branch: null,
  dirty: false,
  unpushed_branches: ["fix/1"],
  default_branch: "main",
  size_kb: 12,
};

const summary = {
  repo: "o/r",
  dir: "/home/agent/oss-contrib/o__r",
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
