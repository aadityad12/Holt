// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { HistoryEntryDto } from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CleanupConfirm } from "../src/components/CleanupConfirm.js";
import { HistoryPage } from "../src/components/HistoryPage.js";

const ENTRY: HistoryEntryDto = {
  id: 1,
  session_id: "holt-0123abcd",
  title: null,
  key: "o/r#7",
  repo: "o/r",
  mode: "draft",
  provider: "claude",
  started_at: "2026-12-01T00:00:00.000Z",
  ended_at: "2026-12-01T00:05:00.000Z",
  exit_code: 0,
  duration_seconds: 300,
  outcome_note: "cleaned up",
  transcript_available: true,
  created_at: "2026-12-01T00:05:01.000Z",
};

describe("history transcript", () => {
  afterEach(() => {
    cleanup();
  });

  it("says how a session went before the rest, without the word for its mode", () => {
    render(
      <HistoryPage
        onRetry={() => undefined}
        entries={[{ ...ENTRY, outcome_note: "Pull request #8 opened." }]}
        transcript={null}
        onView={() => undefined}
      />,
    );
    const note = screen.getByText("Pull request #8 opened.");
    expect(note.nextElementSibling?.textContent).toMatch(/· Claude · 5m/);
    expect(screen.queryByText(/draft/)).toBeNull();
  });

  it("renders a transcript containing a script tag as escaped text", () => {
    const hostile = "<script>alert(1)</script>";
    const { container } = render(
      <HistoryPage
        onRetry={() => undefined}
        entries={[ENTRY]}
        transcript={hostile}
        onView={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "View transcript" }));
    expect(container.querySelector("script")).toBeNull();
    const block = container.querySelector("pre.transcript");
    expect(block).not.toBeNull();
    expect(block?.textContent).toBe(hostile);
    expect(block?.innerHTML).toContain("&lt;script&gt;");
    expect(block?.innerHTML).not.toContain("<script>");
  });
});

describe("history list", () => {
  afterEach(() => {
    cleanup();
  });

  it("says it is loading, not that there is no history, until the entries arrive", () => {
    const view = render(
      <HistoryPage onRetry={() => undefined} entries={null} onView={() => undefined} />,
    );
    expect(screen.getByText("Loading history…")).toBeTruthy();
    expect(screen.queryByText("No history yet")).toBeNull();
    view.rerender(
      <HistoryPage
        onRetry={() => undefined}
        entries={null}
        error="Unable to load history."
        onView={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe("Unable to load history.");
    expect(screen.queryByText("Loading history…")).toBeNull();
    view.rerender(<HistoryPage onRetry={() => undefined} entries={[]} onView={() => undefined} />);
    expect(screen.getByText("No history yet")).toBeTruthy();
  });

  it("asks again for the list, or for the open transcript, after a failure", () => {
    const onRetry = vi.fn();
    const onView = vi.fn();
    const view = render(
      <HistoryPage entries={null} error="Unable to load." onView={onView} onRetry={onRetry} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
    view.rerender(<HistoryPage entries={[ENTRY]} onView={onView} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole("button", { name: "View transcript" }));
    view.rerender(
      <HistoryPage entries={[ENTRY]} error="Unable to load." onView={onView} onRetry={onRetry} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onView.mock.calls).toEqual([[1], [1]]);
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("finds an entry by the words of its title, issue or outcome", () => {
    const entries: HistoryEntryDto[] = [
      ENTRY,
      { ...ENTRY, id: 2, key: null, title: "Plan the balcony garden", outcome_note: "" },
      { ...ENTRY, id: 3, key: "acme/widget#42", outcome_note: "Opened a pull request" },
    ];
    render(<HistoryPage onRetry={() => undefined} entries={entries} onView={vi.fn()} />);
    const titles = () =>
      screen.queryAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    const search = (value: string) =>
      fireEvent.change(screen.getByRole("searchbox", { name: "Search history" }), {
        target: { value },
      });
    expect(titles()).toHaveLength(3);
    search("garden PLAN");
    expect(titles()).toEqual(["Plan the balcony garden"]);
    search("widget#42");
    expect(titles()).toEqual(["acme/widget#42"]);
    search("pull request");
    expect(titles()).toEqual(["acme/widget#42"]);
    search("garden widget");
    expect(titles()).toEqual([]);
    expect(screen.getByRole("status").textContent).toContain("garden widget");
    search(" ");
    expect(titles()).toHaveLength(3);
  });

  it("finds an entry by the provider name as it is shown", () => {
    const entries = [ENTRY, { ...ENTRY, id: 2, key: "o/r#8", provider: "open-code-chat" }];
    render(<HistoryPage onRetry={() => undefined} entries={entries} onView={vi.fn()} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search history" }), {
      target: { value: "open code" },
    });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "o/r#8",
    ]);
  });

  it("narrows to entries with a transcript, counts them, and clears when none match", () => {
    const entries = [ENTRY, { ...ENTRY, id: 2, key: "o/r#8", transcript_available: false }];
    render(<HistoryPage onRetry={() => undefined} entries={entries} onView={vi.fn()} />);
    const toggle = screen.getByRole("button", { name: "With transcript 1" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("heading", { name: "o/r#8" })).toBeNull();
    const box = screen.getByRole("searchbox", { name: "Search history" });
    fireEvent.change(box, { target: { value: "o/r#8" } });
    expect(toggle.textContent).toBe("With transcript 0");
    expect(screen.getByRole("status").textContent).toContain("with a transcript");
    fireEvent.click(screen.getByRole("button", { name: "Clear search and filter" }));
    expect((box as HTMLInputElement).value).toBe("");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(2);
  });

  it("marks a session that failed", () => {
    render(
      <HistoryPage
        onRetry={() => undefined}
        entries={[{ ...ENTRY, exit_code: 2 }]}
        onView={vi.fn()}
      />,
    );
    expect(screen.getByText(/ended with an error \(code 2\)/).className).toBe("history-error");
  });

  it("shows the transcript's own loading and error state, and hides it again", () => {
    const onView = vi.fn();
    const view = render(
      <HistoryPage onRetry={() => undefined} entries={[ENTRY]} onView={onView} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "View transcript" }));
    expect(screen.getByRole("status").textContent).toBe("Loading transcript…");
    view.rerender(
      <HistoryPage
        onRetry={() => undefined}
        entries={[ENTRY]}
        error="Unable to load it."
        onView={onView}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe("Unable to load it.");
    view.rerender(
      <HistoryPage
        onRetry={() => undefined}
        entries={[ENTRY]}
        transcript="hello"
        onView={onView}
      />,
    );
    expect(screen.getByText("hello")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide transcript" }));
    expect(screen.queryByText("hello")).toBeNull();
    expect(onView.mock.calls).toEqual([[1]]);
  });
});

describe("clean up confirmation", () => {
  afterEach(() => {
    cleanup();
  });

  const click = (name: string): void => {
    fireEvent.click(screen.getByRole("button", { name }));
  };

  it.each([
    ["Clean up", "Confirm clean up", {}],
    ["Stop and clean up", "Confirm stop and clean up", { stopFirst: true }],
  ])("asks before it sends %s", (first, confirm, body) => {
    const onCleanup = vi.fn();
    render(<CleanupConfirm onCancelAttachments={vi.fn()} itemKey="o/r#7" onCleanup={onCleanup} />);
    click(first);
    expect(onCleanup).not.toHaveBeenCalled();
    click("Cancel");
    expect(onCleanup).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: confirm })).toBeNull();
    click(first);
    click(confirm);
    expect(onCleanup.mock.calls).toEqual([[body]]);
    expect(screen.queryByRole("button", { name: confirm })).toBeNull();
  });

  it("sends the chosen test result and configured task kind with stop and cleanup", () => {
    const onCleanup = vi.fn();
    render(
      <CleanupConfirm
        onCancelAttachments={vi.fn()}
        itemKey="o/r#7"
        taskKinds={["qa"]}
        onCleanup={onCleanup}
      />,
    );
    expect(screen.getByText("Unknown", { selector: "span" })).toBeDefined();
    click("Passed");
    expect(screen.getByRole("button", { name: "Passed" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.change(screen.getByLabelText("Task kind"), { target: { value: "qa" } });
    click("Stop and clean up");
    click("Confirm stop and clean up");
    expect(onCleanup).toHaveBeenCalledWith({
      stopFirst: true,
      tests_result: "passed",
      task_kind: "qa",
    });
  });

  it("requires the exact key before force clean up", () => {
    const onCleanup = vi.fn();
    render(<CleanupConfirm onCancelAttachments={vi.fn()} itemKey="o/r#7" onCleanup={onCleanup} />);
    const force = screen.getByRole("button", { name: "Force clean up" });
    expect(force.hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText(/Force clean up/), { target: { value: "o/r#7 " } });
    expect(force.hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText(/Force clean up/), { target: { value: "o/r#7" } });
    expect(force.hasAttribute("disabled")).toBe(false);
    fireEvent.click(force);
    expect(onCleanup.mock.calls).toEqual([[{ force: true, confirmKey: "o/r#7" }]]);
  });
});
