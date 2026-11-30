import { describe, expect, it } from "vitest";
import { sanitizeReferer, sanitizeUrlPath, UNPARSEABLE_URL } from "../src/safe-url.js";

describe("sanitizeUrlPath", () => {
  it.each([
    ["/a/b", "/a/b"],
    ["/a/b?token=x#frag", "/a/b"],
    ["/a%ZZ?token=x", "/a%ZZ"],
    ["/", "/"],
    ["*", "*"],
    ["http://user:pass@host:8080/x/y?token=x#f", "/x/y"],
    ["https://host", "/"],
    ["//user:pass@host/x?q=1", "/x"],
    ["ftp://user:pass@host/file", "/file"],
  ])("%s gives %s", (target, expected) => {
    expect(sanitizeUrlPath(target)).toBe(expected);
  });

  it.each([
    ["user:pass@host:443"],
    ["host:443"],
    ["a/b"],
    [""],
    ["http://[bad"],
    [undefined],
    [null],
    [42],
  ])("gives the unparseable marker for %s, without echoing it", (target) => {
    expect(sanitizeUrlPath(target)).toBe(UNPARSEABLE_URL);
  });
});

describe("sanitizeReferer", () => {
  it("keeps the origin and path of an http or https URL", () => {
    expect(sanitizeReferer("https://u:p@holt.example.ts.net:8443/page?code=1#f")).toBe(
      "https://holt.example.ts.net:8443/page",
    );
    expect(sanitizeReferer("http://host")).toBe("http://host/");
  });

  it.each([["not a url"], ["/relative?x=1"], ["javascript:alert(1)"], ["ftp://host/x"], [42]])(
    "drops %s",
    (value) => {
      expect(sanitizeReferer(value)).toBeUndefined();
    },
  );
});
