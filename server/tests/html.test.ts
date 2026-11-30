import { describe, expect, it } from "vitest";
import { escapeHtml, markup } from "../src/html.js";

describe("markup", () => {
  it("escapes every interpolated value", () => {
    const value = `<a href="x" onclick='y'>&</a>`;
    expect(markup`<p title="${value}">${value}</p>`.text).toBe(
      '<p title="&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;">' +
        "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;</p>",
    );
  });

  it("inserts nested markup as it is, and escapes array items one by one", () => {
    const inner = markup`<b>${"<i>"}</b>`;
    expect(markup`<div>${inner}${["<x>", inner]}</div>`.text).toBe(
      "<div><b>&lt;i&gt;</b>&lt;x&gt;<b>&lt;i&gt;</b></div>",
    );
  });

  it("writes nothing for undefined, null and false, and text for numbers", () => {
    expect(markup`[${undefined}${null}${false}${0}${true}]`.text).toBe("[0true]");
  });

  it("does not trust an object that only looks like markup", () => {
    const fake = { text: "<script>alert(1)</script>" };
    expect(markup`${fake}`.text).toBe("[object Object]");
    expect(escapeHtml("plain")).toBe("plain");
  });
});
