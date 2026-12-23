// @vitest-environment jsdom
import type { ScoutSummaryResponse } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityFeed, ActivityLog } from "../src/components/ActivityFeed.js";
import { openRows } from "./rows.js";

function makeScout(overrides: Partial<ScoutSummaryResponse> = {}): ScoutSummaryResponse {
  return {
    generated_at: "2026-12-03T00:00:00Z",
    to_do: 0,
    note: "",
    login: "owner",
    submit_url: "https://scout.example.com",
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

function renderOpen(ui: React.ReactElement): ReturnType<typeof render> {
  const result = render(ui);
  openRows(result.container);
  return result;
}

describe("ActivityFeed", () => {
  afterEach(() => {
    cleanup();
    window.location.hash = "";
    vi.restoreAllMocks();
  });

  it("renders the sections in exact order, deduplicates failures, and preserves unique DOM ids", () => {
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
                refresh_by: "2026-12-10",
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

    const { container } = renderOpen(<ActivityFeed scout={scout} />);

    const headings = [...container.querySelectorAll("h2.feed-section-title")].map(
      (el) => el.textContent,
    );
    expect(headings).toEqual(["Couldn't send", "Waiting on you", "Ready to send"]);

    // Failed item appears only once in Couldn't send even though it was in both in_flight and inbox.
    const failureCards = container.querySelectorAll(".feed-card--failure");
    expect(failureCards).toHaveLength(1);
    expect(screen.getAllByText("Could not push branch").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Remote ref diverged").length).toBeGreaterThan(0);
    expect(
      screen.getByText("Refresh by 2026-12-10, or it becomes a laptop briefing."),
    ).toBeTruthy();
    expect(screen.getByText("Refresh draft")).toBeTruthy();

    // DOM id is unique across the whole document.
    expect(container.querySelectorAll('[id="owner__repo__42"]')).toHaveLength(1);
    expect(failureCards[0]?.getAttribute("id")).toBe("owner__repo__42");

    // Ready & failure links point to submit_url/#slug with safe rel attributes.
    const workerLinks = screen
      .getAllByRole("link")
      .filter((a) => a.getAttribute("href")?.startsWith("https://scout.example.com/#"));
    expect(workerLinks.length).toBeGreaterThanOrEqual(2);
    for (const link of workerLinks) {
      expect(link.getAttribute("href")).toBe("https://scout.example.com/#owner__repo__42");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    }

    expect(screen.getByText("PR adding null check")).toBeTruthy();
    expect(screen.getByText("Approve and send")).toBeTruthy();

    // New briefings are on Picks.
    expect(screen.queryByText("Explore caching bug")).toBeNull();
  });

  it("says 'Nothing needs you' when only briefings are left", () => {
    const { container } = render(
      <ActivityFeed
        scout={makeScout({
          inbox: [
            {
              id: "briefings",
              label: "New briefings",
              items: [{ key: "o/b#1", slug: "o__b__1", headline: "Only briefing", repo: "o/b" }],
            },
          ],
        })}
      />,
    );
    expect(container.querySelectorAll("h2.feed-section-title")).toHaveLength(0);
    expect(screen.getByText("Nothing needs you")).toBeTruthy();
  });

  it("shows a briefing that a link points at, opened", () => {
    Element.prototype.scrollIntoView = vi.fn();
    render(
      <ActivityFeed
        hash="#o__b__1"
        scout={makeScout({
          inbox: [
            {
              id: "briefings",
              label: "New briefings",
              items: [
                {
                  key: "o/b#1",
                  slug: "o__b__1",
                  headline: "Linked briefing",
                  project_intro: "Fast key-value store",
                  lines: { problem: "Eviction skips expired keys" },
                },
                { key: "o/b#2", slug: "o__b__2", headline: "Other briefing" },
              ],
            },
          ],
        })}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Linked briefing" }).getAttribute("aria-expanded"),
    ).toBe("true");
    expect(screen.getByText("Fast key-value store")).toBeTruthy();
    expect(screen.getByText("Eviction skips expired keys")).toBeTruthy();
    expect(screen.queryByText("Other briefing")).toBeNull();
  });

  it("keeps a row closed, and reads nothing for it, until the owner opens it", () => {
    const loadItem = vi.fn(() => new Promise<never>(() => undefined));
    render(
      <ActivityFeed
        loadItem={loadItem}
        scout={makeScout({
          enabled_actions: ["followup"],
          inbox: [
            {
              id: "waiting",
              label: "Waiting",
              items: [
                {
                  key: "o/r#1",
                  slug: "o__r__1",
                  pr_title: "Row",
                  followup: { kind: "small", reply: "Thanks." },
                },
              ],
            },
          ],
        })}
      />,
    );
    const toggle = screen.getByRole("button", { name: "Row" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(loadItem).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    expect(loadItem).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "Half a reply" } });

    // Closing the row keeps the draft.
    fireEvent.click(toggle);
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(toggle);
    expect((screen.getByLabelText("Reply") as HTMLTextAreaElement).value).toBe("Half a reply");
    expect(loadItem).toHaveBeenCalledOnce();
  });

  it("sorts waiting items overdue-first then longest-waiting, and says which are small", () => {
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

    const { container } = renderOpen(<ActivityFeed scout={scout} />);
    const titles = [...container.querySelectorAll(".feed-card-title")].map((el) => el.textContent);
    expect(titles).toEqual([
      "Oldest overdue",
      "Newer overdue",
      "Oldest non-overdue",
      "Recent non-overdue",
    ]);
    expect(screen.getByText("Small fix")).toBeTruthy();
    expect(screen.getByText("Needs discussion")).toBeTruthy();
  });

  it("shows the 10 newest actions and runs", () => {
    // Newest first, as scout/render.py writes both lists: entry 15 is the latest.
    const actions = Array.from({ length: 15 }, (_, idx) => ({
      action: "later",
      key: `o/r#${15 - idx}`,
      at: `2026-12-01T00:${String(15 - idx).padStart(2, "0")}:00Z`,
      result: "ok",
    }));
    const runs = Array.from({ length: 12 }, (_, idx) => ({
      at: `2026-11-${String(12 - idx).padStart(2, "0")}T03:00:00Z`,
      raw: 112 - idx,
    }));

    const scout = makeScout({
      log: { actions, runs },
    });

    const { container } = render(<ActivityLog scout={scout} />);
    const [actionList, runList] = [...container.querySelectorAll(".feed-recent-list")];
    const actionRows = [...(actionList?.children ?? [])].map((row) => row.textContent ?? "");
    expect(actionRows).toHaveLength(10);
    expect(actionRows[0]).toContain("Snoozed · o/r#15");
    expect(actionRows[9]).toContain("o/r#6");
    expect(actionRows.join("\n")).not.toMatch(/o\/r#[1-5](?!\d)/);

    const runRows = [...(runList?.children ?? [])].map((row) => row.textContent ?? "");
    expect(runRows).toHaveLength(10);
    expect(runRows[0]).toContain("Checked 112 issues");
    expect(runRows[9]).toContain("Checked 103 issues");
    expect(runRows.join("\n")).not.toMatch(/Checked 10[12]\b/);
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

    const { container } = renderOpen(<ActivityFeed scout={scout} />);

    expect(container.querySelector("script")).toBeNull();
    expect(screen.getAllByText("<script>alert(1)</script>").length).toBeGreaterThan(0);

    // Only the safe https:// link inside the SafeMarkdown comment should exist.
    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://github.com/o/r");
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(screen.getByText("click")).toBeTruthy();
    expect(screen.getByText("reviewer")).toBeTruthy();
    expect(screen.getByText("src/app.ts")).toBeTruthy();
  });

  it("suppresses the submit link when failure fix is 'none'", () => {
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
    expect(screen.getByText("No quick fix")).toBeTruthy();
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
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(targetCard?.classList.contains("feed-card--highlighted")).toBe(true);
    expect(otherCard?.classList.contains("feed-card--highlighted")).toBe(false);

    scrollSpy.mockClear();
    act(() => {
      window.location.hash = "#owner__other__7";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });

    expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(targetCard?.classList.contains("feed-card--highlighted")).toBe(false);
    expect(otherCard?.classList.contains("feed-card--highlighted")).toBe(true);
  });

  it("renders 'waiting for GitHub' tag when item key matches pendingKeys", () => {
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

    render(<ActivityFeed scout={scout} pendingKeys={new Set(["owner/repo#1", "owner/repo#3"])} />);

    const tags = screen.getAllByText("waiting for GitHub");
    expect(tags).toHaveLength(2);
  });
});

type Items = ScoutSummaryResponse["inbox"][number]["items"];

function group(id: string, items: Items): ScoutSummaryResponse["inbox"][number] {
  return { id, label: id, items };
}

function titles(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll(".feed-card-title")].map((el) => el.textContent);
}

function hrefs(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
}

describe("ActivityFeed failures and ready drafts", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const failure = (fix: string) => ({ plain: `Plain ${fix}`, why: "why", fix_action: fix });

  it("shows a failure that exists only in in_flight", () => {
    const { container } = render(
      <ActivityFeed
        scout={makeScout({
          in_flight: [
            { key: "o/r#1", slug: "o__r__1", title: "Flight only", failure: failure("edit") },
          ],
        })}
      />,
    );
    expect(titles(container)).toEqual(["Flight only"]);
    expect(container.querySelectorAll(".feed-card--failure")).toHaveLength(1);
  });

  it("shows a failure that exists only in the inbox, but not a snoozed one", () => {
    const { container } = render(
      <ActivityFeed
        scout={makeScout({
          inbox: [
            group("briefings", [
              { key: "o/r#2", slug: "o__r__2", headline: "Inbox only", failure: failure("skip") },
            ]),
            group("snoozed", [
              { key: "o/r#3", slug: "o__r__3", headline: "Snoozed", failure: failure("edit") },
            ]),
          ],
        })}
      />,
    );
    const cards = [...container.querySelectorAll(".feed-card--failure")];
    expect(cards).toHaveLength(1);
    expect(cards[0]?.textContent).toContain("Inbox only");
    expect(container.textContent).not.toContain("Snoozed");
  });

  it("prefers the inbox row over the in_flight row, matching by slug or by key", () => {
    const { container } = render(
      <ActivityFeed
        scout={makeScout({
          inbox: [
            group("ready", [
              {
                key: "o/r#1",
                slug: "o__r__1",
                headline: "Inbox by slug",
                failure: failure("edit"),
              },
              { key: "o/r#2", slug: "o__r__2", headline: "Inbox by key", failure: failure("edit") },
            ]),
          ],
          in_flight: [
            { key: "other#1", slug: "o__r__1", title: "Flight 1", failure: failure("edit") },
            { key: "o/r#2", slug: "o__r__22", title: "Flight 2", failure: failure("edit") },
          ],
        })}
      />,
    );
    const failureTitles = [
      ...container.querySelectorAll(".feed-card--failure .feed-card-title"),
    ].map((el) => el.textContent);
    expect(failureTitles).toEqual(["Inbox by slug", "Inbox by key"]);
  });

  it("labels each fix action for people", () => {
    const fixes = ["refresh", "edit", "token", "skip", "none"];
    const { container } = render(
      <ActivityFeed
        scout={makeScout({
          in_flight: fixes.map((fix, idx) => ({
            key: `o/r#${idx}`,
            slug: `o__r__${idx}`,
            failure: failure(fix),
          })),
        })}
      />,
    );
    expect([...container.querySelectorAll(".badge--failure")].map((el) => el.textContent)).toEqual([
      "Refresh draft",
      "Edit text",
      "Check token",
      "Skip item",
      "No quick fix",
    ]);
  });

  it.each(["fix_action", "fix"])(
    "offers no Submit link on a ready draft whose %s is none",
    (field) => {
      const { container } = renderOpen(
        <ActivityFeed
          scout={makeScout({
            inbox: [
              group("ready", [
                {
                  key: "o/r#1",
                  slug: "o__r__1",
                  headline: "Stuck draft",
                  failure: { plain: "Files missing", [field]: "none" },
                },
              ]),
            ],
          })}
        />,
      );
      expect(screen.queryByText("Submit on scout.example.com")).toBeNull();
      expect(hrefs(container)).toEqual([]);
      expect(screen.getByText(/no quick fix\. See .Couldn't send. above/)).toBeTruthy();
    },
  );
});

describe("ActivityFeed waiting items", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each([
    ["2026-11-30T12:00:00Z", "Waiting 3 days"],
    ["2026-12-02T12:00:00Z", "Waiting 1 day"],
    ["2026-12-03T07:00:00Z", "Waiting 5 hours"],
    ["2026-12-03T11:15:00Z", "Waiting 45 minutes"],
    ["2026-12-03T11:59:30Z", "Started waiting just now"],
  ])("shows the time waited since %s", (since, expected) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-03T12:00:00Z"));
    render(
      <ActivityFeed
        scout={makeScout({
          inbox: [group("waiting", [{ key: "o/r#1", slug: "o__r__1", since }])],
        })}
      />,
    );
    expect(screen.getByText(expected).getAttribute("title")).toBe(since);
  });

  it("shows an unparseable since value as written", () => {
    render(
      <ActivityFeed
        scout={makeScout({
          inbox: [group("waiting", [{ key: "o/r#1", slug: "o__r__1", since: "a while" }])],
        })}
      />,
    );
    expect(screen.getByText("Waiting since a while")).toBeTruthy();
  });

  it("shows comment times from at or created_at and skips empty bodies", () => {
    const { container } = renderOpen(
      <ActivityFeed
        scout={makeScout({
          inbox: [
            group("waiting", [
              {
                key: "o/r#1",
                slug: "o__r__1",
                comments: [
                  { author: "a", at: "2026-12-01T01:00:00Z", body: "First" },
                  { author: "b", created_at: "2026-12-01T02:00:00Z", body: "  \n " },
                  { author: "c", state: "CHANGES_REQUESTED", body: "" },
                  "   ",
                ],
              },
            ]),
          ],
        })}
      />,
    );
    expect(screen.getByTitle("2026-12-01T01:00:00Z")).toBeTruthy();
    expect(screen.getByTitle("2026-12-01T02:00:00Z")).toBeTruthy();
    expect(container.querySelectorAll(".feed-comment")).toHaveLength(3);
    expect(container.querySelectorAll(".safe-markdown")).toHaveLength(1);
  });
});

describe("ActivityFeed links and ids", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
  });

  const ready = (slug: string) =>
    group("ready", [{ key: "o/r#1", slug, headline: "Readable card" }]);

  it.each([
    "https://scout.example.com/",
    "https://scout.example.com/path",
    "https://scout.example.com/?",
    "https://scout.example.com/#",
    "https://@scout.example.com",
    "https://user@scout.example.com",
    "https://user:pw@scout.example.com",
    "http://scout.example.com",
    "not a url",
  ])("builds no submit link from submit_url %s", (submitUrl) => {
    const { container } = render(
      <ActivityFeed scout={makeScout({ submit_url: submitUrl, inbox: [ready("o__r__1")] })} />,
    );
    expect(screen.getByText("Readable card")).toBeTruthy();
    expect(hrefs(container)).toEqual([]);
  });

  it.each([
    "https://github.com@evil.example/pr/1",
    "https://user:pw@github.com/pr/1",
    "https://@github.com/pr/1",
    "https://github.com/%5Cevil.example",
    "https://github.com/%5c%5cevil.example",
    "https://github.com\\@evil.example",
  ])("drops the unsafe URL %s from pr_url and from comment Markdown", (url) => {
    const { container } = renderOpen(
      <ActivityFeed
        scout={makeScout({
          inbox: [
            group("waiting", [
              { key: "o/r#1", slug: "o__r__1", pr_url: url, comments: [`[reply](<${url}>)`] },
            ]),
          ],
        })}
      />,
    );
    expect(hrefs(container)).toEqual([]);
    expect(screen.getByText("reply")).toBeTruthy();
  });

  it.each(["o__r__1\uD800", "dashboard-heading", "root", "..__r__1", "o/r#1"])(
    "keeps a card with the invalid slug %j readable, without an id or submit link",
    (slug) => {
      const { container } = render(
        <ActivityFeed
          scout={makeScout({
            inbox: [ready(slug)],
            in_flight: [{ key: "o/r#9", slug, failure: { plain: "Broke", fix_action: "edit" } }],
          })}
        />,
      );
      expect(screen.getByText("Readable card")).toBeTruthy();
      expect(screen.getAllByText("Broke").length).toBeGreaterThan(0);
      expect(container.querySelectorAll("article[id]")).toHaveLength(0);
      expect(container.querySelectorAll("[data-feed-card]")).toHaveLength(0);
      expect(hrefs(container)).toEqual([]);
    },
  );

  it("labels each section by its own generated heading id", () => {
    const { container } = render(<ActivityFeed scout={makeScout({ inbox: [ready("o__r__1")] })} />);
    const section = container.querySelector("section");
    const heading = container.querySelector("h2");
    expect(heading?.id).toBeTruthy();
    expect(section?.getAttribute("aria-labelledby")).toBe(heading?.id);
    expect(container.querySelector("article")?.getAttribute("data-feed-card")).toBe("true");
  });

  it("only scrolls to feed cards, never to headings or outer elements", () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    const scout = makeScout({ inbox: [ready("o__r__1")] });
    const { container, rerender } = render(<ActivityFeed scout={scout} hash="" />);
    const headingId = container.querySelector("h2")?.id ?? "";

    rerender(<ActivityFeed scout={scout} hash={`#${headingId}`} />);
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(container.querySelector(".feed-card--highlighted")).toBeNull();
  });

  it("tolerates a malformed percent escape in the hash", () => {
    window.history.replaceState(null, "", "/#%E0%A4%A");
    const { container } = render(<ActivityFeed scout={makeScout({ inbox: [ready("o__r__1")] })} />);
    expect(screen.getByText("Readable card")).toBeTruthy();
    expect(container.querySelector(".feed-card--highlighted")).toBeNull();
  });

  it("treats an empty hash prop as no target, even if the window still has one", () => {
    Element.prototype.scrollIntoView = vi.fn();
    window.history.replaceState(null, "", "/#o__r__1");
    const scout = makeScout({ inbox: [ready("o__r__1")] });
    const { container, rerender } = render(<ActivityFeed scout={scout} hash="#o__r__1" />);
    expect(container.querySelector(".feed-card--highlighted")).not.toBeNull();

    rerender(<ActivityFeed scout={scout} hash="" />);
    expect(container.querySelector(".feed-card--highlighted")).toBeNull();
  });

  it("scrolls without animation when reduced motion is preferred", () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    const matchMedia = vi.fn((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
    }));
    vi.stubGlobal("matchMedia", matchMedia);
    try {
      render(<ActivityFeed scout={makeScout({ inbox: [ready("o__r__1")] })} hash="#o__r__1" />);
      expect(scrollSpy).toHaveBeenCalledWith({ behavior: "auto", block: "start" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ActivityFeed sync states", () => {
  afterEach(() => {
    cleanup();
  });

  const sync = makeScout().sync;

  it.each(["missing", "invalid", "schema_too_new"] as const)(
    "says data is unavailable, not that nothing needs you, when schema is %s",
    (schema) => {
      render(
        <ActivityFeed
          scout={makeScout({ generated_at: null, sync: { ...sync, last_ok_at: null, schema } })}
        />,
      );
      expect(screen.getByText("Scout data is not available yet.")).toBeTruthy();
      expect(screen.queryByText("Nothing needs you")).toBeNull();
      expect(screen.getByRole("status").textContent).toBeTruthy();
    },
  );

  it("shows the sync error above an earlier synced feed", () => {
    render(
      <ActivityFeed
        scout={makeScout({
          sync: { ...sync, last_error: "fetch failed" },
          inbox: [group("ready", [{ key: "o/r#1", slug: "o__r__1", headline: "Kept item" }])],
        })}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("may be out of date");
    expect(screen.getByRole("status").textContent).toContain("Last sync error: fetch failed");
    expect(screen.getByText("Kept item")).toBeTruthy();
  });

  it("shows a notice for a newer schema even without a last_error", () => {
    render(<ActivityFeed scout={makeScout({ sync: { ...sync, schema: "schema_too_new" } })} />);
    expect(screen.getByRole("status").textContent).toContain("Update Holt");
    expect(screen.getByText("Nothing needs you")).toBeTruthy();
  });

  it("shows no notice after a good sync", () => {
    render(<ActivityFeed scout={makeScout()} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows a stale-feed notice when schema is missing above cached data", () => {
    render(
      <ActivityFeed
        scout={makeScout({
          sync: { ...sync, schema: "missing", last_error: "dashboard.json is missing" },
          inbox: [group("ready", [{ key: "o/r#1", slug: "o__r__1", headline: "Cached draft" }])],
        })}
      />,
    );
    const notice = screen.getByRole("status").textContent ?? "";
    expect(notice).toContain("showing the last synced feed");
    expect(notice).not.toContain("No scout data has been synced yet");
    expect(screen.getByText("Cached draft")).toBeTruthy();
  });

  it("handles prototype property names in failure fix_action safely", () => {
    render(
      <ActivityFeed
        scout={makeScout({
          in_flight: [
            {
              key: "o/r#90",
              slug: "o__r__90",
              title: "Proto fix item",
              failure: { plain: "Failed", fix_action: "__proto__" },
            },
            {
              key: "o/r#91",
              slug: "o__r__91",
              title: "Constructor fix item",
              failure: { plain: "Failed", fix_action: "constructor" },
            },
          ],
        })}
      />,
    );
    expect(screen.getByText("__proto__")).toBeTruthy();
    expect(screen.getByText("constructor")).toBeTruthy();
  });

  it("excludes snoozed failures even when echoed in in_flight", () => {
    render(
      <ActivityFeed
        scout={makeScout({
          inbox: [
            group("snoozed", [
              {
                key: "o/r#55",
                slug: "o__r__55",
                headline: "Snoozed draft",
                failure: { plain: "Paused", fix_action: "refresh" },
              },
            ]),
          ],
          in_flight: [
            {
              key: "o/r#55",
              slug: "o__r__55",
              title: "Snoozed draft",
              failure: { plain: "Paused", fix_action: "refresh" },
            },
          ],
        })}
      />,
    );
    expect(screen.queryByRole("heading", { name: "Couldn't send" })).toBeNull();
    expect(screen.getByText("Nothing needs you")).toBeTruthy();
  });

  it("suppresses the submit link for ready drafts whose failure lives only in in_flight", () => {
    renderOpen(
      <ActivityFeed
        scout={makeScout({
          inbox: [group("ready", [{ key: "o/r#77", slug: "o__r__77", headline: "Blocked draft" }])],
          in_flight: [
            {
              key: "o/r#77",
              slug: "o__r__77",
              title: "Blocked draft",
              failure: { plain: "WIP limit reached", fix_action: "none" },
            },
          ],
        })}
      />,
    );
    expect(screen.queryByRole("link", { name: "Submit on scout.example.com" })).toBeNull();
    expect(screen.getByText(/Sending failed with no quick fix/i)).toBeTruthy();
  });

  it("offers Push fix & reply and Refresh & send when those actions are enabled", () => {
    renderOpen(
      <ActivityFeed
        scout={makeScout({
          enabled_actions: ["followup", "refresh"],
          inbox: [
            {
              id: "waiting",
              label: "Waiting on you",
              items: [
                {
                  key: "o/r#3",
                  slug: "o__r__3",
                  repo: "o/r",
                  followup: { kind: "small", reply: "Renamed, thanks.", patch: "+ok" },
                },
              ],
            },
          ],
          in_flight: [
            {
              key: "o/r#4",
              slug: "o__r__4",
              failure: {
                plain: "Couldn't send.",
                fix_action: "refresh",
                refresh_by: "2999-01-01",
              },
            },
          ],
        })}
      />,
    );
    expect(screen.getByRole("button", { name: "Push fix & reply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh & send" })).toBeTruthy();
    expect(screen.getByText("+ok")).toBeTruthy();
  });
});
