// @vitest-environment jsdom
import type { ScoutSummaryResponse } from "@holt/shared";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityFeed } from "../src/components/ActivityFeed.js";

function makeScout(overrides: Partial<ScoutSummaryResponse> = {}): ScoutSummaryResponse {
  return {
    generated_at: "2026-12-03T00:00:00Z",
    to_do: 0,
    note: "",
    login: "owner",
    submit_url: "https://me.aadityad.dev",
    inbox: [],
    in_flight: [],
    limits: { featured: 3, summary: 200 },
    portfolio: {
      merged_prs: 0,
      open_prs: 0,
      projects_with_merged_pr: 0,
      total_projects: 0,
    },
    log: { actions: [], runs: [] },
    sync: {
      last_ok_at: "2026-12-03T00:00:00Z",
      last_error: null,
      commit: "abc123",
      schema: "ok",
    },
    ...overrides,
  };
}

describe("ActivityFeed", () => {
  afterEach(() => {
    cleanup();
    window.location.hash = "";
    vi.restoreAllMocks();
  });

  it("renders all 5 sections in exact order, deduplicates failures, and preserves unique DOM ids", () => {
    const scout = makeScout({
      in_flight: [
        {
          key: "owner/repo#42",
          slug: "owner__repo__42",
          headline: "Failed PR dispatch",
          repo: "owner/repo",
          failure: {
            code: "branch_conflict",
            plain: "Could not push branch",
            why: "Remote ref diverged",
            fix_action: "refresh",
            refresh_by: "2026-12-10",
            at: "2026-12-02T10:00:00Z",
          },
        },
      ],
      inbox: [
        {
          id: "waiting",
          label: "Waiting on you",
          items: [
            {
              key: "owner/wait#1",
              slug: "owner__wait__1",
              pr_title: "Waiting PR",
              repo: "owner/wait",
              since: "2026-11-28T00:00:00Z",
              overdue: false,
              followup_kind: "small",
              lines: { problem: "Minor lint tweak requested" },
              pr_url: "https://github.com/owner/wait/pull/1",
              comments: [
                { author: "maintainer", body: "Please rename variable", state: "COMMENTED" },
              ],
            },
          ],
        },
        {
          id: "ready",
          label: "Ready to send",
          items: [
            {
              // Same slug as the in_flight failure: failure card keeps the DOM id, and failure section dedupes.
              key: "owner/repo#42",
              slug: "owner__repo__42",
              headline: "Failed PR dispatch",
              repo: "owner/repo",
              failure: {
                code: "branch_conflict",
                plain: "Could not push branch",
                why: "Remote ref diverged",
                fix: "refresh",
              },
              lines: {
                problem: "Null deref in parser",
                sending: "PR adding null check",
                your_part: "Approve and send",
              },
            },
          ],
        },
        {
          id: "briefings",
          label: "New briefings",
          items: [
            {
              key: "owner/brief#9",
              slug: "owner__brief__9",
              headline: "Explore caching bug",
              repo: "owner/brief",
              suggested_at: "2026-12-02T12:00:00Z",
              project_intro: "Fast key-value store",
              field: { label: "Storage" },
              lines: { problem: "Eviction skips expired keys" },
            },
          ],
        },
      ],
      log: {
        actions: [
          { action: "send", key: "owner/sent#3", at: "2026-12-02T09:00:00Z", result: "ok" },
        ],
        runs: [{ at: "2026-12-02T03:00:00Z", raw: 50, eligible: 12, candidates: 3 }],
      },
    });

    const { container } = render(<ActivityFeed scout={scout} />);

    const headings = [...container.querySelectorAll("h2.feed-section-title")].map(
      (el) => el.textContent,
    );
    expect(headings).toEqual([
      "Couldn't send",
      "Waiting on you",
      "Ready to send",
      "New briefings",
      "Recent activity",
    ]);

    // Failed item appears only once in Couldn't send even though it was in both in_flight and inbox.
    const failureCards = container.querySelectorAll(".feed-card--failure");
    expect(failureCards).toHaveLength(1);
    expect(screen.getByText("Could not push branch")).toBeTruthy();
    expect(screen.getByText("Remote ref diverged")).toBeTruthy();
    expect(screen.getByText("Refresh by 2026-12-10")).toBeTruthy();
    expect(screen.getByText("Fix: refresh")).toBeTruthy();

    // DOM id is unique across the whole document.
    expect(container.querySelectorAll('[id="owner__repo__42"]')).toHaveLength(1);
    expect(failureCards[0]?.getAttribute("id")).toBe("owner__repo__42");

    // Ready & failure links point to submit_url/#slug with safe rel attributes.
    const workerLinks = screen
      .getAllByRole("link")
      .filter((a) => a.getAttribute("href")?.startsWith("https://me.aadityad.dev/#"));
    expect(workerLinks.length).toBeGreaterThanOrEqual(2);
    for (const link of workerLinks) {
      expect(link.getAttribute("href")).toBe("https://me.aadityad.dev/#owner__repo__42");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    }

    // Briefing fields & Ready lines render cleanly.
    expect(screen.getByText("Fast key-value store")).toBeTruthy();
    expect(screen.getByText("Storage")).toBeTruthy();
    expect(screen.getByText("Eviction skips expired keys")).toBeTruthy();
    expect(screen.getByText("PR adding null check")).toBeTruthy();
    expect(screen.getByText("Approve and send")).toBeTruthy();
    expect(screen.getByText(/raw: 50 · eligible: 12 · candidates: 3/)).toBeTruthy();
  });

  it("hides empty sections and renders a single 'Nothing needs you' empty state when all 5 are empty", () => {
    const partial = makeScout({
      inbox: [
        {
          id: "briefings",
          label: "New briefings",
          items: [
            {
              key: "o/b#1",
              slug: "o__b__1",
              headline: "Only briefing",
              repo: "o/b",
            },
          ],
        },
      ],
    });
    const { container, rerender } = render(<ActivityFeed scout={partial} />);
    const partialHeadings = [...container.querySelectorAll("h2.feed-section-title")].map(
      (el) => el.textContent,
    );
    expect(partialHeadings).toEqual(["New briefings"]);

    rerender(<ActivityFeed scout={makeScout()} />);
    expect(container.querySelectorAll("h2.feed-section-title")).toHaveLength(0);
    expect(screen.getByText("Nothing needs you")).toBeTruthy();
  });

  it("sorts waiting items overdue-first then longest-waiting, and shows Small/Discuss labels", () => {
    const scout = makeScout({
      inbox: [
        {
          id: "waiting",
          label: "Waiting on you",
          items: [
            {
              key: "o/r#1",
              slug: "o__r__1",
              pr_title: "Recent non-overdue",
              repo: "o/r",
              since: "2026-12-01T00:00:00Z",
              overdue: false,
              followup: { kind: "small" },
            },
            {
              key: "o/r#2",
              slug: "o__r__2",
              pr_title: "Newer overdue",
              repo: "o/r",
              since: "2026-11-29T00:00:00Z",
              overdue: true,
              followup_kind: "discuss",
            },
            {
              key: "o/r#3",
              slug: "o__r__3",
              pr_title: "Oldest non-overdue",
              repo: "o/r",
              since: "2026-11-25T00:00:00Z",
              overdue: false,
            },
            {
              key: "o/r#4",
              slug: "o__r__4",
              pr_title: "Oldest overdue",
              repo: "o/r",
              since: "2026-11-20T00:00:00Z",
              overdue: true,
            },
          ],
        },
      ],
    });

    const { container } = render(<ActivityFeed scout={scout} />);
    const titles = [...container.querySelectorAll(".feed-card-title")].map((el) => el.textContent);
    expect(titles).toEqual([
      "Oldest overdue",
      "Newer overdue",
      "Oldest non-overdue",
      "Recent non-overdue",
    ]);
    expect(screen.getByText("Small")).toBeTruthy();
    expect(screen.getByText("Discuss")).toBeTruthy();
    expect(screen.getByText(/take this to a work session/)).toBeTruthy();
  });

  it("sorts new briefings newest first and caps recent actions at the last 10", () => {
    const actions = Array.from({ length: 15 }, (_, idx) => ({
      action: "tap",
      key: `o/r#${idx + 1}`,
      at: `2026-12-01T00:${String(idx).padStart(2, "0")}:00Z`,
      result: "ok",
    }));

    const scout = makeScout({
      inbox: [
        {
          id: "briefings",
          label: "New briefings",
          items: [
            {
              key: "o/b#1",
              slug: "o__b__1",
              headline: "Older briefing",
              suggested_at: "2026-12-01T08:00:00Z",
            },
            {
              key: "o/b#2",
              slug: "o__b__2",
              headline: "Newest briefing",
              suggested_at: "2026-12-03T08:00:00Z",
            },
            {
              key: "o/b#3",
              slug: "o__b__3",
              headline: "Middle briefing",
              suggested_at: "2026-12-02T08:00:00Z",
            },
          ],
        },
      ],
      log: { actions, runs: [] },
    });

    const { container } = render(<ActivityFeed scout={scout} />);
    const briefingTitles = [...container.querySelectorAll(".feed-card-title")].map(
      (el) => el.textContent,
    );
    expect(briefingTitles).toEqual(["Newest briefing", "Middle briefing", "Older briefing"]);

    const actionRows = [...container.querySelectorAll(".feed-recent-row")];
    expect(actionRows).toHaveLength(10);
    // Last 10 items are #6..#15; #1..#5 should not appear.
    expect(container.textContent).toContain("o/r#15");
    expect(container.textContent).toContain("o/r#6");
    expect(container.textContent).not.toContain("o/r#5 ·");
    expect(container.textContent).not.toContain("o/r#1 ·");
  });

  it("renders failure.why literally, strips unsafe Markdown links via SafeMarkdown, and blocks unsafe URLs", () => {
    const scout = makeScout({
      submit_url: "http://evil.example",
      in_flight: [
        {
          key: "o/fail#1",
          slug: "o__fail__1",
          headline: "XSS test",
          failure: {
            plain: "Failed",
            why: "<script>alert(1)</script>",
            fix: "edit",
          },
        },
      ],
      inbox: [
        {
          id: "waiting",
          label: "Waiting",
          items: [
            {
              key: "o/wait#2",
              slug: "o__wait__2",
              pr_title: "Malicious comment PR",
              pr_url: "javascript:alert(1)",
              comments: [
                "Plain string comment with [bad](javascript:alert(1))",
                {
                  user: { login: "reviewer" },
                  body: "[click](javascript:alert(1)) and [safe](https://github.com/o/r)",
                  path: "src/app.ts",
                  created_at: "2026-12-02T00:00:00Z",
                },
              ],
            },
            {
              key: "o/wait#3",
              slug: "o__wait__3",
              pr_title: "HTTP PR link",
              pr_url: "http://evil.example/pr/3",
              comments: [],
            },
          ],
        },
        {
          id: "ready",
          label: "Ready",
          items: [
            {
              key: "o/ready#4",
              slug: "o__ready__4",
              headline: "Ready item",
            },
          ],
        },
      ],
    });

    const { container } = render(<ActivityFeed scout={scout} />);

    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByText("<script>alert(1)</script>")).toBeTruthy();

    // Only the safe https:// link inside the SafeMarkdown comment should exist.
    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://github.com/o/r");
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(screen.getByText("click")).toBeTruthy();
    expect(screen.getByText("reviewer")).toBeTruthy();
    expect(screen.getByText("src/app.ts")).toBeTruthy();
  });

  it("suppresses Worker link when failure fix is 'none'", () => {
    const scout = makeScout({
      in_flight: [
        {
          key: "o/fail#1",
          slug: "o__fail__1",
          headline: "Unrecoverable",
          failure: {
            plain: "Closed upstream",
            why: "PR was closed",
            fix_action: "none",
          },
        },
      ],
    });

    const { container } = render(<ActivityFeed scout={scout} />);
    expect(screen.getByText("Fix: none")).toBeTruthy();
    expect(container.querySelectorAll("a")).toHaveLength(0);
  });

  it("deep-links to /#<slug> on mount and hashchange, calling scrollIntoView and highlighting", () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    window.location.hash = "#owner__repo__42";

    const scout = makeScout({
      inbox: [
        {
          id: "ready",
          label: "Ready to send",
          items: [
            { key: "owner/repo#42", slug: "owner__repo__42", headline: "Target card" },
            { key: "owner/other#7", slug: "owner__other__7", headline: "Other card" },
          ],
        },
      ],
    });

    const { container } = render(<ActivityFeed scout={scout} />);
    const targetCard = container.querySelector("#owner__repo__42");
    const otherCard = container.querySelector("#owner__other__7");
    expect(targetCard).not.toBeNull();
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    expect(targetCard?.classList.contains("feed-card--highlighted")).toBe(true);
    expect(otherCard?.classList.contains("feed-card--highlighted")).toBe(false);

    scrollSpy.mockClear();
    act(() => {
      window.location.hash = "#owner__other__7";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });

    expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    expect(targetCard?.classList.contains("feed-card--highlighted")).toBe(false);
    expect(otherCard?.classList.contains("feed-card--highlighted")).toBe(true);
  });

  it("renders 'waiting for GitHub' tag when item key matches pendingKeys or pendingByKey", () => {
    const scout = makeScout({
      inbox: [
        {
          id: "waiting",
          label: "Waiting",
          items: [
            { key: "owner/repo#1", slug: "owner__repo__1", pr_title: "Pending PR" },
            { key: "owner/repo#2", slug: "owner__repo__2", pr_title: "Idle PR" },
          ],
        },
        {
          id: "ready",
          label: "Ready",
          items: [{ key: "owner/repo#3", slug: "owner__repo__3", headline: "Pending Ready" }],
        },
      ],
    });

    render(
      <ActivityFeed
        scout={scout}
        pendingKeys={new Set(["owner/repo#1"])}
        pendingByKey={new Map([["owner/repo#3", { action: "send", status: "queued" }]])}
      />,
    );

    const tags = screen.getAllByText("waiting for GitHub");
    expect(tags).toHaveLength(2);
  });
});
