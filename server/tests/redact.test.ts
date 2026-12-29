import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import {
  forgetSecret,
  redact,
  redactText,
  rememberSecret,
  setExactSecrets,
} from "../src/redact.js";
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
    expect(redactText(`Bearer ${token}`)).toBe("Bearer [redacted]");
    expect(redactText(`https://x/${token}/y and ${token}`)).toBe(
      "https://x/[redacted]/y and [redacted]",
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
      list: ["x [redacted]"],
      nested: { Password: "[redacted]", note: "[redacted]" },
      n: 1,
    });
    expect(input.nested.note).toBe(token);
    expect(redact(token)).toBe("[redacted]");
  });

  it("redacts tokens from plain and formatted log messages", () => {
    const token = tokenLike("ghp");
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    logger.info(`plain ${token}`);
    logger.child({ service: "child" }).info({ n: 1 }, "formatted %s", token);
    expect(capture.text().includes(token)).toBe(false);
    expect(capture.entries().map((line) => line["msg"])).toEqual([
      "plain [redacted]",
      "formatted [redacted]",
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
      url: "https://api.example/[redacted]",
      deep: { a: ["[redacted]"] },
    });
  });
});

describe("redaction of object keys", () => {
  it("redacts a loaded secret used as a key, at any depth", () => {
    setExactSecrets(["literal-secret-value"]);
    try {
      const output = redact({
        "literal-secret-value": 1,
        nested: [{ "x-literal-secret-value": 2 }],
      });
      expect(JSON.stringify(output)).not.toContain("literal-secret-value");
      expect(output).toEqual({ "[redacted]": 1, nested: [{ "x-[redacted]": 2 }] });
    } finally {
      setExactSecrets([]);
    }
  });

  it("can forget a previously remembered secret without leaving it in exactSecrets", () => {
    setExactSecrets([]);
    rememberSecret("ephemeral-secret");
    expect(redactText("contains ephemeral-secret")).toBe("contains [redacted]");
    forgetSecret("ephemeral-secret");
    expect(redactText("contains ephemeral-secret")).toBe("contains ephemeral-secret");
  });

  it("redacts provider API key patterns and sensitive header keys", () => {
    const ant = "sk-ant-" + "a".repeat(24);
    const oai = "sk-proj-" + "b".repeat(24);
    const goo = "AIza" + "c".repeat(35);
    expect(redactText(`keys: ${ant} ${oai} ${goo}`)).toBe("keys: [redacted] [redacted] [redacted]");
    expect(redact({ authorization: "Bearer x", cookie: "sid=1", api_key: "k" })).toEqual({
      authorization: "[redacted]",
      cookie: "[redacted]",
      api_key: "[redacted]",
    });
  });
});
