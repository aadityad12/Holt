import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACT_CONTRACT } from "../src/dispatch/contract.js";
import { DEFAULT_ENABLED_ACTIONS } from "../src/config.js";
import {
  DISCLOSURE_PROBLEM,
  inspectActionText,
  TEXT_LENGTH_PROBLEM,
} from "../src/dispatch/text-gate.js";
import { checkPublishText } from "../src/publish/text-check.js";
import { TEXT_TOO_LONG } from "../src/dispatch/validate.js";
import { ORIGIN, withActions } from "./dispatch-helpers.js";
import { makeTempDir } from "./helpers.js";

const CHECKOUT = "/home/aadi/oss-scout";
const scoutPresent = await access(`${CHECKOUT}/scout/act.py`).then(
  () => true,
  () => false,
);

const sentUrl = (h: { github: { mock: { calls: unknown[][] } } }): string =>
  String(h.github.mock.calls.at(-1)?.[0]);

describe("worker parity actions", () => {
  it("enables the whole contract unless the config drops a name", () => {
    expect([...DEFAULT_ENABLED_ACTIONS]).toEqual([...ACT_CONTRACT.actions]);
  });

  it("dispatches every contract action through act.yml and writes an audit row", async () => {
    await withActions(async (h) => {
      for (const [index, action] of ACT_CONTRACT.actions.entries()) {
        const key = `o/r#${index + 1}`;
        const textual = !ACT_CONTRACT.no_text_actions.includes(action) && action !== "summary";
        const response = await h.post({
          key,
          action,
          ...(textual ? { title: "Title", body: "A fix." } : {}),
          ...(action === "summary" ? { body: "Stops the crash" } : {}),
        });
        expect(response.statusCode, action).toBe(200);
        const inputs = (
          JSON.parse(String((h.github.mock.calls.at(-1)?.[1] as { body?: string }).body)) as {
            inputs: Record<string, string>;
          }
        ).inputs;
        expect(Object.keys(inputs), action).toEqual([...ACT_CONTRACT.inputs]);
        expect(inputs["action"], action).toBe(action);
        expect(inputs["key"], action).toBe(key);
        expect(inputs["dry_run"], action).toBe("false");
        expect(sentUrl(h), action).toBe(
          "https://api.github.com/repos/aadityad12/oss-scout-data/actions/workflows/act.yml/dispatches",
        );
        expect(sentUrl(h), action).not.toMatch(/\/(issues|pulls|contents)\b/);
      }
      const rows = h.rows();
      expect(rows.filter((row) => row.result === "ok").length).toBe(ACT_CONTRACT.actions.length);
      const again = await h.post({
        key: "o/r#1",
        action: "submit",
        title: "Title",
        body: "A fix.",
      });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toEqual({
        ok: false,
        error: "an action is already running for this item",
      });
    });
  });

  it("refuses a 50,000-character body with the worker sentence, and a missing disclosure", async () => {
    await withActions(async (h) => {
      const long = await h.post({ key: "o/r#7", action: "submit", body: "b".repeat(50_000) });
      expect(long.statusCode).toBe(400);
      expect(long.json()).toEqual({ ok: false, error: TEXT_TOO_LONG });
      expect(h.github).not.toHaveBeenCalled();

      const checked = await h.request({
        method: "POST",
        url: "/api/actions/check-text",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: JSON.stringify({
          action: "submit",
          body: "b".repeat(50_000),
        }),
      });
      expect(checked.statusCode).toBe(200);
      expect(checked.json()).toEqual({ ok: false, problems: [TEXT_TOO_LONG] });

      const missing = await h.request({
        method: "POST",
        url: "/api/actions/check-text",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: JSON.stringify({
          action: "submit",
          title: "Fix",
          body: "The description without the sentence.",
          disclosure: "Assisted by a tool.",
        }),
      });
      expect(missing.json()).toEqual({ ok: false, problems: [DISCLOSURE_PROBLEM] });
    });
  });

  it("refuses check-text without a cookie and from the wrong origin", async () => {
    await withActions(async (h) => {
      const signedOut = await h.app.inject({
        method: "POST",
        url: "/api/actions/check-text",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: JSON.stringify({ action: "submit", body: "A fix." }),
      });
      expect(signedOut.statusCode).toBe(401);
      const foreign = await h.request({
        method: "POST",
        url: "/api/actions/check-text",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        payload: JSON.stringify({ action: "submit", body: "A fix." }),
      });
      expect(foreign.statusCode).toBe(403);
    });
  });

  it("blocks a send when the synced item's disclosure was removed", async () => {
    await withActions(
      async (h) => {
        const response = await h.post({
          key: "o/r#7",
          action: "submit",
          title: "Fix",
          body: "No sentence here.",
        });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ ok: false, error: DISCLOSURE_PROBLEM });
        expect(h.github).not.toHaveBeenCalled();
        expect(h.rows().some((row) => row.result === "refused")).toBe(true);
      },
      {
        textCheck: {
          directory: "",
          disclosureOf: () => "Assisted by a tool.",
        },
      },
    );
  });

  it("refuses text when the scout checkout is not root's", async () => {
    const dir = makeTempDir();
    await mkdir(join(dir, "scout"));
    writeFileSync(join(dir, "scout", "marker"), "x");
    const result = await inspectActionText(
      { directory: dir },
      { action: "submit", title: "Fix", body: "A fix." },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("the text checker could not be run");
    }
  });

  it.skipIf(!scoutPresent)("reports the scout's marker message for Generated with", async () => {
    const result = await inspectActionText(
      {
        directory: CHECKOUT,
        trust: async () => "ok",
        check: checkPublishText,
      },
      { action: "post", body: "Generated with a tool" },
    );
    expect(result.ok).toBe(false);
    expect(result.problems).toContain("the text contains an AI marker");
  });

  it("does not send mail or start track.yml", () => {
    const root = join(import.meta.dirname, "../src");
    const files = readdirSync(root, { recursive: true }) as string[];
    const text = files
      .filter((name) => name.endsWith(".ts"))
      .map((name) => readFileSync(join(root, name), "utf8"))
      .join("\n");
    expect(text.toLowerCase()).not.toContain("resend");
    expect(text).not.toContain("track.yml");
  });
});

describe("text gate messages", () => {
  it("uses the scout's length sentence for an empty submit", () => {
    expect(TEXT_LENGTH_PROBLEM.startsWith("the text must be 1-")).toBe(true);
  });
});
