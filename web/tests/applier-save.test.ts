// @vitest-environment jsdom
import { APPLIER_DOCUMENT_BYTES } from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bookmarkFor, savedPosting } from "../src/applier/save.js";

const HOLT = "https://holt.example";

/** Runs the bookmark on a made-up page, and gives the address it opens. */
function press(body: string, selected = ""): { url: URL; args: unknown[] } {
  document.title = "Tide Keeper | Glass Orchard";
  document.body.innerHTML = body;
  // jsdom has no layout, so no innerText.
  Object.defineProperty(HTMLElement.prototype, "innerText", {
    configurable: true,
    get(this: HTMLElement) {
      return this.textContent;
    },
  });
  const open = vi.fn();
  const code = decodeURIComponent(bookmarkFor(HOLT).replace(/^javascript:/, ""));
  new Function("open", "getSelection", code)(open, () => selected);
  expect(open).toHaveBeenCalledTimes(1);
  const [url, ...args] = open.mock.calls[0] as [string, ...unknown[]];
  return { url: new URL(url), args };
}
afterEach(() => vi.unstubAllGlobals());

describe("Save to Holt", () => {
  it("opens Holt with the posting behind the #, and nothing the server would see", () => {
    const { url, args } = press("<nav>Home</nav><main>We need a tide keeper — 50% “now”.</main>");
    expect(url.origin + url.pathname + url.search).toBe(`${HOLT}/applier`);
    // Holt gets no handle on the page, and the page none on Holt.
    expect(args).toEqual(["_blank", "noopener"]);
    expect(savedPosting(url.hash)).toEqual({
      link: window.location.href,
      posting: "Tide Keeper | Glass Orchard\n\nWe need a tide keeper — 50% “now”.",
    });
  });

  it("prefers what is selected, then LinkedIn's posting, then the main part", () => {
    const linkedIn = "<main>Other jobs<div id='job-details'>The posting</div></main>";
    const text = (body: string, selected?: string) =>
      savedPosting(press(body, selected).url.hash)?.posting.split("\n\n")[1];
    expect(text(linkedIn, " Only this ")).toBe("Only this");
    expect(text(linkedIn)).toBe("The posting");
    expect(text("<p>Just a page</p>")).toBe("Just a page");
  });

  it("holds Holt's address and no key, and sends nothing itself", () => {
    const code = decodeURIComponent(bookmarkFor(HOLT));
    expect(code).not.toMatch(/fetch|XMLHttp|cookie|token|localStorage|sendBeacon|<form/i);
    expect(code.match(/https?:[^'"]*/g)).toEqual([`${HOLT}/applier#save=`]);
  });

  it("sends one character more than fits, so that Holt can say it is too long", () => {
    const { url } = press(`<main>${"é".repeat(200_000)}</main>`);
    expect(savedPosting(url.hash)?.posting).toHaveLength(APPLIER_DOCUMENT_BYTES + 1);
  });

  it("gives a job in LinkedIn's search its own link", () => {
    const at = (link: string) =>
      savedPosting(`#save=${encodeURIComponent(JSON.stringify({ link, text: "a" }))}`)?.link;
    expect(at("https://www.linkedin.com/jobs/search/?currentJobId=42&keywords=tide")).toBe(
      "https://www.linkedin.com/jobs/view/42/",
    );
    expect(at("https://www.linkedin.com/jobs/view/42/")).toBe(
      "https://www.linkedin.com/jobs/view/42/",
    );
    expect(at("https://jobs.example/?currentJobId=42")).toBe(
      "https://jobs.example/?currentJobId=42",
    );
    // Only a web address becomes a link.
    expect(at("javascript:alert(1)")).toBe("");
  });

  it("takes nothing from any other address", () => {
    const wrong = [
      "",
      "#top",
      "#save=",
      "#save=%",
      "#save=1",
      "#save=%7B%7D",
      `#save=${encodeURIComponent(JSON.stringify({ link: "https://a.example", text: "" }))}`,
      `#save=${encodeURIComponent(JSON.stringify({ text: "a".repeat(70_000) }))}`,
    ];
    for (const hash of wrong) expect(savedPosting(hash), hash.slice(0, 40)).toBeUndefined();
  });
});
