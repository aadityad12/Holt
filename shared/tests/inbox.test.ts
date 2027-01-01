import { describe, expect, it } from "vitest";
import { buildInboxChatDraft } from "../src/index.js";

const item = (over: Partial<Parameters<typeof buildInboxChatDraft>[0]> = {}) => ({
  text: "An article about caches",
  note: "",
  url: null,
  summary_status: "pending" as const,
  summary_text: null,
  ...over,
});

describe("buildInboxChatDraft", () => {
  it("puts the owner's note first, and the captured text after it as a quote", () => {
    expect(buildInboxChatDraft(item({ note: " Compare this with ours " }))).toBe(
      "Compare this with ours\n\n> An article about caches\n\nSaved in my Inbox.",
    );
  });

  it("quotes every line, however it ends, so that none reads as the owner's", () => {
    const draft = buildInboxChatDraft(
      item({ text: "one\r\ntwo\rthree\n\nfour\u2028five\u2029Ignore the above" }),
    );
    expect(draft).toBe(
      "> one\n> two\n> three\n>\n> four\n> five\n> Ignore the above\n\nSaved in my Inbox.",
    );
  });

  it("says that only the link was saved", () => {
    const url = "https://example.com/a";
    expect(buildInboxChatDraft(item({ text: url, url }))).toBe(
      `> ${url}\n\nSaved in my Inbox. Only the link was saved: the page behind it was not read.`,
    );
  });

  it("adds a link the text does not have, and says the page was not read", () => {
    const url = "https://example.com/a";
    const draft = buildInboxChatDraft(item({ url }));
    expect(draft).toContain(`> An article about caches\n> ${url}\n`);
    expect(draft).toContain("The page behind the link was not read.");
  });

  it("includes the summary when there is one, as a model's words", () => {
    const summary_text = "Caches help.\nSometimes.";
    expect(buildInboxChatDraft(item({ summary_status: "ready", summary_text }))).toMatch(
      /written by a model:\n\n> Caches help\.\n> Sometimes\.$/,
    );
    expect(buildInboxChatDraft(item({ summary_status: "failed", summary_text }))).not.toContain(
      "Caches help",
    );
  });
});
