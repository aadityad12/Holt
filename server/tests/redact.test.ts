import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { redact, redactText } from "../src/redact.js";
import { createLogCapture } from "./helpers.js";

/** Built at run time, so no source file holds a credential-shaped string. */
const tokenLike = (prefix: string, body = "Ab3".repeat(8)): string => `${prefix}_${body}`;

describe("redactText", () => {
  it.each([
    tokenLike(["github", "pat"].join("_"), `${"Ab3".repeat(7)}_${"Zz9".repeat(10)}`),
    tokenLike("ghp"),
    tokenLike("gho"),
    tokenLike("ghu"),
    tokenLike("ghs"),
    tokenLike("ghr"),
    tokenLike("tk"),
  ])("replaces %s wherever it appears", (token) => {
    expect(redactText(`Bearer ${token}`)).toBe("Bearer [Redacted]");
    expect(redactText(`https://x/${token}/y and ${token}`)).toBe(
      "https://x/[Redacted]/y and [Redacted]",
    );
  });

  it("leaves short or unrelated values alone", () => {
    for (const text of [tokenLike("ghp", "short"), "ghx_" + "a".repeat(30), "github", "tk_"]) {
      expect(redactText(text)).toBe(text);
    }
  });
});

describe("redact", () => {
  it("redacts secret keys and token-looking strings at any depth, without changing the input", () => {
    const token = tokenLike("ghs");
    const input = { list: [`x ${token}`], nested: { Password: "p", note: token }, n: 1 };
    expect(redact(input)).toEqual({
      list: ["x [Redacted]"],
      nested: { Password: "[Redacted]", note: "[Redacted]" },
      n: 1,
    });
    expect(input.nested.note).toBe(token);
    expect(redact(token)).toBe("[Redacted]");
  });

  it("redacts tokens from plain and formatted log messages", () => {
    const token = tokenLike("ghp");
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    logger.info(`plain ${token}`);
    logger.child({ service: "child" }).info({ n: 1 }, "formatted %s", token);
    expect(capture.text().includes(token)).toBe(false);
    expect(capture.entries().map((line) => line["msg"])).toEqual([
      "plain [Redacted]",
      "formatted [Redacted]",
    ]);
  });

  it("is what the logger uses: a token-looking value never reaches a log line", () => {
    const token = tokenLike("gho");
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    logger.info({ url: `https://api.example/${token}`, deep: { a: [token] } }, "fields");
    logger.error({ err: new Error(`request failed with ${token}`) }, "error");
    logger.child({ bound: token }).info("child");
    expect(capture.text()).not.toContain(token);
    expect(capture.entries()[0]).toMatchObject({
      url: "https://api.example/[Redacted]",
      deep: { a: ["[Redacted]"] },
    });
  });
});
