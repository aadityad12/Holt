// @vitest-environment jsdom
/** An issue and a pull request in the shape GitHub gives them. */
import type {
  IssueResponse,
  PullAbout,
  PullDetailResponse,
  PullDto,
  PullMessage,
} from "@holt/shared";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IssueView } from "../src/github/IssueView.js";
import { PullView } from "../src/github/PullView.js";

const AT = "2026-12-20T10:00:00.000Z";
const LINK = "https://github.com/octo/widgets/pull/12";
const message = (over: Partial<PullMessage> = {}): PullMessage => ({
  id: "comment-1",
  kind: "comment",
  by: "ann",
  who: "person",
  avatar: 7,
  role: "member",
  reactions: [],
  at: AT,
  body: "Please add a test.",
  cut: false,
  url: LINK,
  verdict: null,
  code: null,
  ...over,
});
const line = (id: string, thread: string): PullMessage =>
  message({
    id,
    kind: "line",
    body: `About ${id}`,
    code: {
      path: "widget.js",
      line: 2,
      side: "new",
      hunk: "@@ -1 +1,2 @@\n a\n+b",
      thread,
      state: "open",
    },
  });
const pull: PullDto = {
  key: "octo/widgets#12",
  repo: "octo/widgets",
  number: 12,
  url: LINK,
  title: "Fix the widget",
  item_key: null,
  state: "open",
  finished_at: null,
  turn: "you",
  reason: "@ann asked for changes.",
  since: AT,
  checked_at: AT,
  problem: null,
  can_settle: true,
  chats: [],
};
const about: PullAbout = {
  description: message({ id: "description", by: "me", who: "you", body: "It was broken." }),
  updated_at: AT,
  draft: false,
  base: "main",
  head: "me:fix/widget",
  labels: [{ name: "bug", color: "d73a4a" }],
  reviewers: [{ login: "ann", avatar: 7, state: "changes" }],
  checks: [
    { name: "test (windows)", state: "failed", url: "https://github.com/octo/widgets/runs/1" },
    { name: "lint", state: "passed", url: null },
  ],
  commits: 2,
  changed_files: 1,
  added: 1,
  removed: 0,
};
const detail = (over: Partial<PullDetailResponse> = {}): PullDetailResponse => ({
  pull,
  about,
  messages: [],
  messages_cut: false,
  files: [
    { path: "widget.js", old_path: null, added: 1, removed: 0, patch: "@@ -1 +1,2 @@\n a\n+b" },
  ],
  files_cut: false,
  open: [],
  followed: true,
  commit: "a".repeat(40),
  chat: null,
  ...over,
});
const show = (shown: PullDetailResponse | null, over: Partial<PullDto> = {}) => {
  const quote = vi.fn();
  const goTo = vi.fn();
  const fix = vi.fn();
  render(
    <MemoryRouter>
      <PullView
        pull={{ ...pull, ...over }}
        detail={shown}
        onQuote={quote}
        onGoTo={goTo}
        onFix={fix}
      />
    </MemoryRouter>,
  );
  return { quote, goTo, fix };
};
const tab = (name: RegExp) =>
  fireEvent.click(
    within(screen.getByRole("group", { name: "Pull request" })).getByRole("button", { name }),
  );

afterEach(cleanup);

describe("a pull request", () => {
  it("shows a review without its comment when that holds only hidden notes", () => {
    const note = message({ kind: "review", verdict: "comment", body: "<!-- for the bot -->\n" });
    const { container } = render(
      <MemoryRouter>
        <PullView
          pull={pull}
          detail={detail({ messages: [note] })}
          onQuote={vi.fn()}
          onGoTo={vi.fn()}
          onFix={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(container.querySelectorAll(".gh-event")).toHaveLength(1);
    // Only the description.
    expect(container.querySelectorAll(".gh-comment")).toHaveLength(1);
  });

  it("has the state, the branches, who reviewed it and the labels on top", () => {
    show(detail());
    expect(screen.getByText("Open")).toBeTruthy();
    expect(document.querySelector(".gh-line")!.textContent).toContain(
      "me wants to merge 2 commits into main from me:fix/widget",
    );
    const facts = document.querySelector(".gh-facts") as HTMLElement;
    expect(facts.textContent).toMatch(/ann.*requested changes.*bug/);
    expect(facts.querySelector("img")!.getAttribute("src")).toBe("/api/scout/avatars/7");
    expect(screen.getByText("It was broken.")).toBeTruthy();
  });

  it("shows an answer below the comment on the code it is for, and leads to that line", () => {
    const { goTo, quote } = show(
      detail({
        messages: [
          line("one", "one"),
          message({ id: "between", body: "Something else" }),
          line("two", "one"),
        ],
      }),
    );
    const said = [...document.querySelectorAll(".gh-comment-body")].map((body) =>
      body.textContent!.trim(),
    );
    expect(said).toEqual(["It was broken.", "About one", "About two", "Something else"]);
    fireEvent.click(screen.getByRole("button", { name: "widget.js:2" }));
    expect(goTo).toHaveBeenCalledWith({ path: "widget.js", line: 2 });
    fireEvent.click(screen.getAllByRole("button", { name: "Ask about this" })[1]!);
    expect(quote.mock.calls[0]![0]).toMatchObject({ id: "one" });
  });

  it("says what is missing for a merge, and leads to the checks", () => {
    show(detail());
    const box = within(screen.getByRole("region", { name: "Reviews and checks" }));
    expect(box.getByText("Changes requested")).toBeTruthy();
    fireEvent.click(box.getByRole("button", { name: "1 failing, 1 successful checks" }));
    const checks = screen.getAllByRole("listitem");
    expect(checks.map((check) => check.textContent)).toEqual([
      "failed: test (windows)Details",
      "passed: lint",
    ]);
    tab(/^Files changed/);
    expect(screen.getByRole("list", { name: "Changed files" })).toBeTruthy();
  });

  it("offers to fix a check that failed, where there is something to hand over", () => {
    const task = { name: "test (windows)", title: "Fix #12: test (windows)", message: "Fix it." };
    const chat = { material: "", fix: task, reply: null, reply_note: "", checks: [task] };
    const { fix } = show(detail({ chat }));
    tab(/^Checks/);
    const [failed, passed] = screen.getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(within(passed).queryByRole("button")).toBeNull();
    fireEvent.click(within(failed).getByRole("button", { name: "Fix this check" }));
    expect(fix).toHaveBeenCalledWith(task);
  });

  it("marks what has no answer yet, and what became of a discussion in the code", () => {
    const done = line("done", "done");
    const messages = [
      message({ id: "asked" }),
      { ...done, code: { ...done.code!, state: "resolved" as const } },
      line("one", "one"),
      line("two", "one"),
    ];
    show(detail({ messages, open: ["asked", "two"] }));
    const marks = [...document.querySelectorAll(".gh-comment")].map((comment) =>
      [...comment.querySelectorAll(".gh-tag")].map((tag) => tag.textContent!.trim()),
    );
    expect(marks.map((some) => some.filter((mark) => mark !== "Member"))).toEqual([
      ["Author"],
      ["No answer yet"],
      ["Resolved"],
      [],
      ["No answer yet"],
    ]);
  });

  it("does not call checks passed when none has", () => {
    show(detail({ about: { ...about, checks: [{ name: "docs", state: "skipped", url: null }] } }));
    expect(screen.queryByText("All checks have passed")).toBeNull();
    expect(screen.getByRole("button", { name: "1 skipped check" })).toBeTruthy();
  });

  it("shows what Holt knows before GitHub was read, and one that is finished", () => {
    show(detail({ about: null, files: null }));
    expect(screen.getByRole("heading", { name: "Fix the widget" })).toBeTruthy();
    cleanup();
    show(detail(), { state: "merged", finished_at: AT, turn: null });
    expect(screen.getByText("Merged")).toBeTruthy();
    expect(screen.getByText(/This was merged/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Reviews and checks" })).toBeNull();
  });
});

describe("an issue", () => {
  const issue: IssueResponse = {
    key: "octo/widgets#3",
    is_pull: false,
    url: "https://github.com/octo/widgets/issues/3",
    title: "It crashes",
    state: "closed",
    closed_as: "not_planned",
    updated_at: AT,
    labels: [{ name: "bug", color: "d73a4a" }],
    assignees: [{ login: "bo", avatar: null }],
    messages: [
      message({ id: "issue", by: "ann", body: "" }),
      message({ by: "helper[bot]", who: "bot", role: null, reactions: [{ kind: "+1", count: 3 }] }),
      message({ id: "c3", by: null, avatar: null, role: null, body: "Same here." }),
    ],
    messages_cut: false,
    read_at: AT,
  };

  it("shows who opened it, its comments and their reactions", () => {
    render(<IssueView issue={issue} onQuote={() => undefined} />);
    expect(screen.getByText("Closed")).toBeTruthy();
    expect(document.querySelector(".gh-line")!.textContent).toMatch(
      /ann opened this issue.*2 comments/,
    );
    expect(screen.getByText("No description provided.")).toBeTruthy();
    expect(screen.getByText("Author")).toBeTruthy();
    const bot = document.querySelector("[data-who='bot']") as HTMLElement;
    expect(bot.textContent).toContain("helper bot commented");
    expect(bot.textContent).toContain("👍 3");
    // An app has no page under its name, and an account that is gone has none at all.
    expect(within(bot).queryByRole("link", { name: "helper" })).toBeNull();
    expect(screen.getByText("ghost").tagName).toBe("STRONG");
  });
});
