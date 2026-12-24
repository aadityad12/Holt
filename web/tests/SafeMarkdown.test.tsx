// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { classifyHref, SafeMarkdown } from "../src/components/SafeMarkdown.js";

describe("SafeMarkdown", () => {
  it("strips javascript:, encoded/whitespace control obfuscation, and mixed-case scheme links", () => {
    const { container } = render(
      <SafeMarkdown>
        {
          "[a](javascript:alert(1)) [b](java&#x09;script:alert(1)) [c](  javascript:alert(1)) [d](JaVaScRiPt:alert(1)) [e](java%09script:alert(1))"
        }
      </SafeMarkdown>,
    );
    expect(container.querySelectorAll("a")).toHaveLength(0);
    for (const label of ["a", "b", "c", "d", "e"]) {
      expect(container.textContent).toContain(label);
    }
  });

  it("renders tables, and keeps what is inside their cells as safe as the rest", () => {
    const table =
      "| Check | Result |\n| --- | --- |\n| <img src=x onerror=alert(1)> `lint` | [x](javascript:alert(1)) ok |";
    for (const showHtml of [false, true]) {
      const { container } = render(<SafeMarkdown showHtml={showHtml}>{table}</SafeMarkdown>);
      expect(container.querySelectorAll("table th")).toHaveLength(2);
      expect(container.querySelectorAll("table td")).toHaveLength(2);
      expect(container.querySelector("td code")?.textContent).toBe("lint");
      expect(container.textContent).not.toContain("---");
      expect(container.querySelector("img, a, [onerror]")).toBeNull();
      // As text where HTML is shown, and nowhere else.
      expect(container.textContent?.includes("<img src=x onerror=alert(1)>")).toBe(showHtml);
    }
  });

  it("strikes out with two tildes and leaves one alone, as in ~5 minutes", () => {
    const { container } = render(<SafeMarkdown>{"~~old~~ takes ~5~ minutes"}</SafeMarkdown>);
    expect([...container.querySelectorAll("del")].map((part) => part.textContent)).toEqual(["old"]);
    expect(container.textContent).toContain("~5~");
  });

  it("strips data: links and renders no <a> tag", () => {
    const { container } = render(
      <SafeMarkdown>
        {"[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)"}
      </SafeMarkdown>,
    );
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("x");
  });

  it("strips http:, vbscript:, malformed https:, protocol-relative, and backslash links", () => {
    const { container } = render(
      <SafeMarkdown>
        {
          "[a](http://example.com) [b](vbscript:msgbox(1)) [c](//evil.example/path) [d](https:foo) [e](/\\evil.example) [f](https:///foo)"
        }
      </SafeMarkdown>,
    );
    expect(container.querySelectorAll("a")).toHaveLength(0);
    for (const label of ["a", "b", "c", "d", "e", "f"]) {
      expect(container.textContent).toContain(label);
    }
    expect(classifyHref("https:\\\\evil.com")).toEqual({ kind: "disallowed" });
    expect(classifyHref("/picks?q=%0d%0a")).toEqual({ kind: "disallowed" });
  });

  it("renders raw HTML script, img, picture, source, svg, math, and form clobbering inertly", () => {
    const { container } = render(
      <SafeMarkdown>
        {
          'before <script>alert(1)</script> <img src=x onerror=alert(1)> <picture><source srcset="x"></picture> <svg onload=alert(1)> <math><mi>x</mi></math> <form id="x"><input name="y"></form> after'
        }
      </SafeMarkdown>,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("picture")).toBeNull();
    expect(container.querySelector("source")).toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("math")).toBeNull();
    expect(container.querySelector("form")).toBeNull();
    expect(container.querySelector("input")).toBeNull();
    expect(container.querySelector("[onload]")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
    expect(container.textContent).toContain("before");
    expect(container.textContent).toContain("after");
  });

  it("never renders <img> for markdown images or images inside links and keeps alt text", () => {
    const { container } = render(
      <SafeMarkdown>
        {
          "![t](https://evil.example/p.png) [![alt](https://evil.example/p.png)](https://example.com)"
        }
      </SafeMarkdown>,
    );
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.textContent).toContain("t");
    const link = container.querySelector("a");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("https://example.com/");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(link?.textContent).toBe("alt");
  });

  it("renders https: and uppercase HTTPS: links with target=_blank and rel=noopener noreferrer nofollow", () => {
    const { container } = render(
      <SafeMarkdown>{"[ok](https://example.com) [upper](HTTPS://EXAMPLE.COM/path)"}</SafeMarkdown>,
    );
    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/");
    expect(links[0]?.getAttribute("target")).toBe("_blank");
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(links[0]?.textContent).toBe("ok");

    expect(links[1]?.getAttribute("href")).toBe("https://example.com/path");
    expect(links[1]?.getAttribute("target")).toBe("_blank");
    expect(links[1]?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(links[1]?.textContent).toBe("upper");
  });

  it("allows relative in-app links including bare paths and queries without target=_blank", () => {
    const { container } = render(
      <SafeMarkdown>
        {
          "[bare](picks) [query](?filter=open) [picks](/picks) [sub](./sub) [up](../up) [sec](#frag)"
        }
      </SafeMarkdown>,
    );
    const links = [...container.querySelectorAll("a")];
    expect(links.map((l) => l.getAttribute("href"))).toEqual([
      "picks",
      "?filter=open",
      "/picks",
      "./sub",
      "../up",
      "#frag",
    ]);
    for (const link of links) {
      expect(link.getAttribute("target")).toBeNull();
    }
  });

  it.each([
    "https://github.com@evil.example",
    "https://user:password@github.com/o/r",
    "https://:password@github.com",
    "https://@github.com",
    "HTTPS://@github.com/o/r",
    "https://@github.com?x=1",
  ])("rejects credentials in %s", (href) => {
    expect(classifyHref(href)).toEqual({ kind: "disallowed" });
    const { container } = render(<SafeMarkdown>{`[label](${href}) <${href}>`}</SafeMarkdown>);
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("label");
  });

  it("keeps an @ that is outside the authority", () => {
    for (const href of ["https://github.com/@octocat", "https://example.com/?to=a@b.c#@x"]) {
      expect(classifyHref(href)).toEqual({ kind: "external", href });
    }
  });
});
