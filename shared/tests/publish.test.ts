import { describe, expect, it } from "vitest";
import {
  publishRequestSchema,
  publishResponseSchema,
  publishTextRequestSchema,
} from "../src/index.js";

describe("publish contracts", () => {
  const request = { session_id: "holt-12345678", title: "Title", body: "Body" };

  it("accepts empty text for live checking and rejects unsafe or oversized input", () => {
    expect(publishTextRequestSchema.safeParse({ ...request, title: "", body: "" }).success).toBe(
      true,
    );
    expect(publishTextRequestSchema.safeParse({ ...request, title: "one\ntwo" }).success).toBe(
      false,
    );
    for (const bad of ["a\tb", "a\x7fb", "a\u0085b", "a\u2028b", "a\u2029b", "a\0b", "a\rb"]) {
      expect(publishTextRequestSchema.safeParse({ ...request, title: bad }).success).toBe(false);
    }
    expect(
      publishTextRequestSchema.safeParse({ ...request, body: "x".repeat(60_001) }).success,
    ).toBe(false);
    const head = "a".repeat(40);
    expect(publishRequestSchema.safeParse({ ...request, head }).success).toBe(true);
    expect(publishRequestSchema.safeParse({ ...request, head: "main" }).success).toBe(false);
    expect(publishRequestSchema.safeParse({ ...request }).success).toBe(false);
    expect(publishRequestSchema.safeParse({ ...request, head, unexpected: true }).success).toBe(
      false,
    );
  });

  it("accepts only a secure GitHub URL in a successful response", () => {
    const result = {
      ok: true,
      pr_url: "https://github.com/a/b/pull/1",
      branch: "topic",
      base: "main",
      key: "a/b#1",
    };
    expect(publishResponseSchema.safeParse(result).success).toBe(true);
    expect(
      publishResponseSchema.safeParse({ ...result, pr_url: "javascript:alert(1)" }).success,
    ).toBe(false);
    expect(
      publishResponseSchema.safeParse({ ...result, pr_url: "https://github.com.example/pull/1" })
        .success,
    ).toBe(false);
  });
});
