// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GithubMarkdown } from "../src/github/GithubMarkdown.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = (text: string) =>
  render(<GithubMarkdown repo="acme/app">{text}</GithubMarkdown>).container;
const hrefs = (root: Element) => [...root.querySelectorAll("a")].map((a) => a.getAttribute("href"));
const links = (root: Element) =>
  [...root.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
const sources = (root: Element) =>
  [...root.querySelectorAll("img")].map((img) => img.getAttribute("src"));
const through = (url: string) => `/api/scout/images?url=${encodeURIComponent(url)}`;
const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("GithubMarkdown", () => {
  it("renders GitHub Markdown and keeps the line breaks of a comment", () => {
    const root = show("one\ntwo\n\n~~old~~ ~5~ minutes\n\n| a |\n| :-: |\n| b |\n\n```\nx\ny\n```");
    expect(root.querySelector("p br")).not.toBeNull();
    expect(root.querySelector("del")?.textContent).toBe("old");
    expect(root.querySelector("th")?.style.textAlign).toBe("center");
    expect(root.querySelector("pre br")).toBeNull();
  });

  it("keeps the HTML that GitHub keeps and drops what styles, names or comments", () => {
    const root = show(
      '<details open><summary>More</summary>\n\n<details><summary>In</summary><kbd>K</kbd></details>\n\n</details>\n\n<h2 align="center" id="root" class="x" style="color:red">T</h2>\n\nH<sub>2</sub>O x<sup>2</sup> <ins>new</ins><br><hr><!-- secret -->',
    );
    expect(root.querySelectorAll("details details kbd")).toHaveLength(1);
    expect(root.querySelector("h2")?.getAttribute("align")).toBe("center");
    expect(root.querySelector("[id], [style], .x")).toBeNull();
    expect(root.querySelector("sub, sup, ins, hr")).not.toBeNull();
    expect(root.innerHTML).not.toContain("secret");
  });

  it("removes everything that could run, submit or embed", () => {
    const root = show(
      [
        "<script>alert(1)</script><style>body{display:none}</style>",
        '<form action="/api"><button>go</button></form><iframe src="/work">frame</iframe>',
        '<svg onload=alert(1)><a href="/work">s</a></svg><video src=x autoplay></video>',
        '<img src=x onerror=alert(1)> <div onclick="alert(1)">d</div> <object data="/x"></object>',
        '<input type="text" name="token"> <base href="/"> <meta http-equiv="refresh" content="0">',
        '<picture><source srcset="/work/x"><img src="https://evil.example/a.png"></picture>',
        "<b>unclosed <i>tags",
      ].join("\n\n"),
    );
    expect(
      root.querySelector(
        "script, style, form, button, iframe, svg, video, object, base, meta, source, [srcset]",
      ),
    ).toBeNull();
    expect(root.querySelector("[onerror], [onclick], [onload], [name]")).toBeNull();
    expect(root.querySelector("input:not([type=checkbox][disabled])")).toBeNull();
    expect(root.textContent).not.toMatch(/alert|display|frame/);
    expect(sources(root)).toEqual([through("https://github.com/acme/app/raw/HEAD/x")]);
  });

  it("opens every link on GitHub or elsewhere, never in Holt", () => {
    const root = show(
      '[a](/work/x) <a href="/work/y">b</a> [c](docs/a.md) [d](../../../../e) [e](https://example.com) [f](?q=1)',
    );
    expect(hrefs(root)).toEqual([
      "https://github.com/work/x",
      "https://github.com/work/y",
      "https://github.com/acme/app/blob/HEAD/docs/a.md",
      "https://github.com/e",
      "https://example.com/",
      "https://github.com/acme/app/blob/HEAD/?q=1",
    ]);
    for (const a of root.querySelectorAll("a")) {
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    }
  });

  it("makes plain text of addresses that are not safe", () => {
    const root = show(
      [
        "[a](javascript:alert(1)) [b](data:text/html,x) [c](//evil.example) [d](#top)",
        '<a href="java&#x09;script:alert(1)">e</a> <a href="//evil.example">f</a> <a href="/\\evil">g</a>',
        '<a href="%2F%2Fevil%5C">h</a> [i](http://plain.example) a@b.com',
        `[j](${window.location.origin}/work) <a href="${window.location.origin}/work">k</a>`,
      ].join("\n\n"),
    );
    expect(root.querySelectorAll("a")).toHaveLength(0);
    expect(root.textContent).toContain("a b c d");
  });

  it("links issues, people and commits, and shortens issue addresses", () => {
    const root = show(
      `(#12) other/lib#3 @octo-cat. ${SHA} https://github.com/acme/app/pull/4 https://github.com/o/r/issues/5#issuecomment-9`,
    );
    expect(links(root)).toEqual([
      ["#12", "https://github.com/acme/app/issues/12"],
      ["other/lib#3", "https://github.com/other/lib/issues/3"],
      ["@octo-cat", "https://github.com/octo-cat"],
      ["0123456", `https://github.com/acme/app/commit/${SHA}`],
      ["#4", "https://github.com/acme/app/pull/4"],
      ["o/r#5 (comment)", "https://github.com/o/r/issues/5#issuecomment-9"],
    ]);
  });

  it("leaves alone what only looks like a reference", () => {
    const root = show(
      `foo#1 a@b.com #123abc me@x ü@y @types/node @__init__ \`#1 @a ${SHA}\` a/b/c#2 #000000 ${SHA}f\n\n\`\`\`\n#3 @b :tada:\n\`\`\``,
    );
    expect(root.querySelectorAll("a")).toHaveLength(0);
    expect(root.textContent).toContain(":tada:");
    const linked = show("[see #1 @a](https://example.com)");
    expect(links(linked)).toEqual([["see #1 @a", "https://example.com/"]]);
  });

  it("shows known emoji and leaves the rest as text", () => {
    expect(show(":tada: :+1: :nope:rocket: :unknown: 10:30:00").textContent).toBe(
      "🎉 👍 :nope🚀 :unknown: 10:30:00",
    );
  });

  it("shows alerts, and only where the marker stands alone", () => {
    const root = show(
      "> [!NOTE]\n> a\n\n> [!TIP]\n>\n> b\n\n> [!IMPORTANT]\n> c\n\n> [!WARNING]\n> d\n\n> [!caution]\n> e\n\n> [!NOTE] same line\n\n<blockquote data-alert='tip'>typed</blockquote>",
    );
    expect([...root.querySelectorAll("[data-alert]")].map((q) => q.textContent?.trim())).toEqual([
      "Note\n\na",
      "Tip\n\nb",
      "Important\n\nc",
      "Warning\n\nd",
      "Caution\n\ne",
    ]);
    expect(root.textContent).toContain("[!NOTE] same line");
  });

  it("shows images of GitHub through this host, with their size", () => {
    const allowed = [
      "https://user-images.githubusercontent.com/1/a.png",
      "https://raw.githubusercontent.com/o/r/main/a.png",
      "https://private-user-images.githubusercontent.com/a.png?jwt=x&y=1",
      "https://camo.githubusercontent.com/abc",
      "https://avatars.githubusercontent.com/u/1",
      "https://github.com/user-attachments/assets/abc",
      "https://github.com/o/r/assets/1/abc",
      "https://github.com/o/r/raw/main/a.png",
    ];
    const root = show(allowed.map((url) => `![x](${url})`).join(" "));
    expect(sources(root)).toEqual(allowed.map(through));
    const sized = show(`<img src="${allowed[0]}" alt="s" width="200" height="50%">`);
    const img = sized.querySelector("img")!;
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("width")).toBe("200");
    expect(img.hasAttribute("height")).toBe(false);
  });

  it("puts no other address in src", () => {
    const root = show(
      [
        "https://evil.example/a.png",
        "https://raw.githubusercontent.com.evil.example/a",
        "https://raw.githubusercontent.com%2Eevil.example/a",
        "https://raw.githubusercontent.com:8443/a",
        "https://x@raw.githubusercontent.com/a",
        "https://github.com/login",
        "https://github.com/o/r/assets/%2e%2e/%2e%2e/%2e%2e/login",
        "https://github.com/o/r/assets/..%2F..%2Flogin",
        "//raw.githubusercontent.com/a",
        "http://raw.githubusercontent.com/a",
        "data:image/png;base64,AAAA",
        "javascript:alert(1)",
        "/work/a.png/../../../../login",
      ]
        .map((url) => `<img src="${url}" alt="pic">`)
        .join("\n\n"),
    );
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent?.match(/pic/g)).toHaveLength(13);
    expect(hrefs(root)[0]).toBe("https://evil.example/a.png");
  });

  it("offers the original where an image cannot be shown, without a link in a link", () => {
    const url = "https://camo.githubusercontent.com/abc";
    const root = show(`![](${url}) [![badge](${url})](https://example.com)`);
    for (const img of root.querySelectorAll("img")) fireEvent.error(img);
    expect(links(root)).toEqual([
      ["Image", url],
      ["badge", "https://example.com/"],
    ]);
    expect(root.querySelector("a a")).toBeNull();
  });

  it("leaves out a small icon without words that it cannot show, and nothing else", () => {
    const icon = "https://example.com/icon.svg";
    const root = show(
      `<img src="${icon}" width="16" alt=""> Prompt <img src="${icon}" width="16" alt="Passed"> ` +
        `<img src="${icon}" width="600" alt=""> ![](${icon})`,
    );
    expect(links(root)).toEqual([
      ["Passed", icon],
      ["Image", icon],
      ["Image", icon],
    ]);
  });

  it("copies code, and marks diffs and suggestions", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const root = show("```diff\n@@ -1 +1 @@\n-a\n+b\n```\n\n```suggestion\nnew line\n```");
    const kinds = [...root.querySelectorAll("[data-kind]")].map((n) => n.getAttribute("data-kind"));
    expect(kinds).toEqual(["hunk", "remove", "add", "add"]);
    expect(screen.getByText("Suggested change")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Copy code" })[0]!);
    expect(writeText).toHaveBeenCalledWith("@@ -1 +1 @@\n-a\n+b");
    expect(await screen.findByRole("button", { name: "Copied code" })).toBeTruthy();
  });

  it("colours code with the highlighter of the Changes view", async () => {
    const posted: { path: string; whole: string }[] = [];
    class FakeWorker {
      onmessage?: (event: unknown) => void;
      postMessage(job: { id: number; path: string; whole: string }) {
        posted.push(job);
        const colours = [[{ name: "hljs-keyword", pieces: ["const"] }, " a"]];
        queueMicrotask(() => this.onmessage?.({ data: { id: job.id, colours } }));
      }
    }
    vi.stubGlobal("Worker", FakeWorker);
    const root = show("```TypeScript\nconst a\n```");
    await vi.waitFor(() => expect(root.querySelector(".hljs-keyword")).not.toBeNull());
    expect(posted[0]).toMatchObject({ path: "code.ts", whole: "const a" });
    expect(root.querySelector("pre")?.textContent).toBe("const a");
  });

  it("shows task boxes and footnotes", () => {
    const root = show("- [x] done\n- [ ] open\n\nsee[^1]\n\n[^1]: the note");
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: "Completed task" }),
    ).toMatchObject({ checked: true, disabled: true });
    expect(screen.getByRole("checkbox", { name: "Incomplete task" })).toBeTruthy();
    expect(root.querySelectorAll("li.task-list-item")).toHaveLength(2);
    expect(root.querySelector("[data-footnotes] li")?.textContent?.trim()).toBe("the note");
    expect(root.querySelector("a, [id]")).toBeNull();
  });

  it("follows a change of text", () => {
    const view = render(<GithubMarkdown repo="acme/app">one</GithubMarkdown>);
    view.rerender(<GithubMarkdown repo="acme/app">two</GithubMarkdown>);
    expect(view.container.textContent).toBe("two");
  });

  it.each([">".repeat(20_000), "intro\n  " + "> ".repeat(200)])(
    "preserves extremely deep quotes as plain text (%#)",
    (prefix) => {
      const text = prefix + "<b>quoted</b>";
      expect(show(text).querySelector(".gh-md-raw")?.textContent).toBe(text);
    },
  );

  it("still formats ordinary nested quotes", () => {
    expect(show("> > reply").querySelector("blockquote blockquote")?.textContent).toContain(
      "reply",
    );
  });

  it("shows deeply nested elements without throwing", () => {
    const text = "<div>".repeat(4_000);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => show(text)).not.toThrow();
    vi.restoreAllMocks();
  });

  it.each([
    "a".repeat(20_000),
    "@a-".repeat(6_000),
    "a-".repeat(10_000) + "/b#",
    "#1".repeat(10_000),
    ":+1".repeat(6_000),
    "0".repeat(20_000),
    "[".repeat(20_000),
    "*a_ ".repeat(1_000),
    "<".repeat(20_000),
    "<!--".repeat(5_000),
    "word #12 @someone :tada: `code` https://github.com/a/b/issues/1\n".repeat(300),
  ])("renders a long hostile text quickly (%#)", (text) => {
    const start = performance.now();
    show(text);
    expect(performance.now() - start).toBeLessThan(4_000);
  });
});
