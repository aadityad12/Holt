// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SafeMarkdown } from "../src/components/SafeMarkdown.js";

describe("SafeMarkdown", () => {
  it("strips javascript: links and renders no <a> tag", () => {
    const { container } = render(<SafeMarkdown>{"[x](javascript:alert(1))"}</SafeMarkdown>);
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("x");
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

  it("strips http:, vbscript:, and protocol-relative links", () => {
    const { container } = render(
      <SafeMarkdown>
        {"[a](http://example.com) [b](vbscript:msgbox(1)) [c](//evil.example/path)"}
      </SafeMarkdown>,
    );
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("a");
    expect(container.textContent).toContain("b");
    expect(container.textContent).toContain("c");
  });

  it("renders raw HTML script and img tags as inert text or nothing", () => {
    const { container } = render(
      <SafeMarkdown>
        {"before <script>alert(1)</script> <img src=x onerror=alert(1)> after"}
      </SafeMarkdown>,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).not.toContain("<script");
    expect(container.innerHTML).not.toContain("onerror=");
    expect(container.textContent).toContain("before");
    expect(container.textContent).toContain("after");
  });

  it("never renders <img> for markdown images and keeps alt text", () => {
    const { container } = render(<SafeMarkdown>{"![t](https://evil.example/p.png)"}</SafeMarkdown>);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.textContent).toContain("t");
  });

  it("renders https: links with target=_blank and rel=noopener noreferrer nofollow", () => {
    const { container } = render(<SafeMarkdown>{"[ok](https://example.com)"}</SafeMarkdown>);
    const link = container.querySelector("a");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("https://example.com/");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(link?.textContent).toBe("ok");
  });

  it("allows relative in-app links without target=_blank", () => {
    const { container } = render(
      <SafeMarkdown>{"[picks](/picks) [sub](./sub) [up](../up) [sec](#frag)"}</SafeMarkdown>,
    );
    const links = [...container.querySelectorAll("a")];
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["/picks", "./sub", "../up", "#frag"]);
    for (const link of links) {
      expect(link.getAttribute("target")).toBeNull();
    }
  });
});
