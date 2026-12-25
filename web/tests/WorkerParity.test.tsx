// @vitest-environment jsdom
import type { InboxItem, PublicPr } from "@holt/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEXT_TOO_LONG } from "../src/action-text.js";
import { ApiResponseError } from "../src/api.js";
import { ActivityFeed, ActivityLog } from "../src/components/ActivityFeed.js";
import { PicksList } from "../src/components/PicksList.js";
import { PublicContributions, ScoutComposer } from "../src/components/ScoutComposer.js";
import type { ScoutSummaryResponse, SessionsResponse } from "@holt/shared";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { openRows } from "./rows.js";

const DISCLOSURE = "Assisted by a tool.";
const PATCH = "+<script>alert(1)</script>";

function prItem(overrides: Record<string, unknown> = {}): InboxItem {
  return {
    key: "o/r#1",
    slug: "o__r__1",
    status: "ready",
    kind: "pr",
    repo: "o/r",
    patch: PATCH,
    briefing: { summary: "Stops a crash", risks: "Misses one path" },
    pr: {
      title: "Fix the crash",
      body: `The description.\n\n${DISCLOSURE}`,
      disclosure: DISCLOSURE,
      branch: "fix",
      base: "main",
    },
    ...overrides,
  };
}

function renderComposer(
  item: InboxItem,
  props: Partial<React.ComponentProps<typeof ScoutComposer>> = {},
) {
  const onSend = props.onSend ?? (async () => ({ ok: true as const }));
  const view = render(
    <ScoutComposer
      item={item}
      login={props.login ?? "ada"}
      enabledActions={
        props.enabledActions ?? [
          "submit",
          "post",
          "followup",
          "approve",
          "prepare",
          "refresh",
          "feature",
          "unfeature",
          "summary",
        ]
      }
      onCheckText={props.onCheckText ?? (async () => ({ ok: true, problems: [] }))}
      onSend={onSend}
      {...(props.pending !== undefined ? { pending: props.pending } : {})}
      {...(props.onStartWork !== undefined ? { onStartWork: props.onStartWork } : {})}
    />,
  );
  return { ...view, onSend };
}

describe("worker parity screens", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows a ready pull request, keeps the disclosure, and confirms once", async () => {
    const onSend = vi.fn(async () => ({ ok: true as const, pending: { id: 1 } }));
    const { container } = renderComposer(prItem(), { onSend });
    expect(screen.getByText("Stops a crash")).toBeTruthy();
    expect(screen.getByText(/Misses one path/)).toBeTruthy();
    const code = container.querySelector("pre code");
    expect(code?.textContent).toBe(PATCH);
    expect(container.querySelector("script")).toBeNull();
    expect(container.innerHTML).toContain("&lt;script&gt;");
    expect(screen.getByText(DISCLOSURE)).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: DISCLOSURE })).toBeNull();

    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: "The description without it." },
    });
    expect(screen.getByText(/must keep the highlighted disclosure sentence/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Submit PR" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: `The description.\n\n${DISCLOSURE}` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit PR" }));
    expect(screen.getByText("Open a PR on o/r as ada?")).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "Confirm" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({ key: "o/r#1", action: "submit", title: "Fix the crash" }),
      expect.anything(),
    );
  });

  it("refuses a body that will not fit the workflow input", () => {
    renderComposer(prItem());
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: `${"b".repeat(50_000)}\n${DISCLOSURE}` },
    });
    expect(screen.getByText(TEXT_TOO_LONG)).toBeTruthy();
  });

  it("shows the API's detail when a send is refused", async () => {
    renderComposer(prItem(), {
      onSend: async () => {
        throw new ApiResponseError(400, "the text contains an AI marker");
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Submit PR" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("the text contains an AI marker")).toBeTruthy();
    expect(screen.queryByText("API request failed with status 400")).toBeNull();
  });

  it("approves while the description is missing its disclosure sentence", async () => {
    const onSend = vi.fn(async () => ({ ok: true as const }));
    renderComposer(prItem(), { onSend });
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: "The description without it." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        expect.objectContaining({ action: "approve", key: "o/r#1" }),
        expect.anything(),
      ),
    );
  });

  it("hides submit for a pair project, a forbidden project, a finished follow-up, and a requested prepare", () => {
    const { unmount } = renderComposer(prItem({ briefing: { mode: "pair" } }));
    expect(screen.queryByRole("button", { name: "Submit PR" })).toBeNull();
    unmount();
    const forbidden = renderComposer(
      prItem({ briefing: { mode: "draft", ai_posts_forbidden: true } }),
    );
    expect(screen.queryByRole("button", { name: "Submit PR" })).toBeNull();
    forbidden.unmount();
    const done = renderComposer({
      key: "o/r#2",
      slug: "o__r__2",
      followup: { kind: "small", reply: "Sent.", done: true },
    });
    expect(screen.queryByRole("button", { name: "Post reply" })).toBeNull();
    done.unmount();
    renderComposer(
      prItem({
        status: "suggested",
        patch: "",
        pr: undefined,
        prepare_requested_at: "2026-12-01T00:00:00Z",
      }),
    );
    expect(screen.queryByRole("button", { name: "Prepare this" })).toBeNull();
    expect(screen.getByText(/Requested for tonight/)).toBeTruthy();
  });

  it("shows a pre-check problem from the scout", async () => {
    renderComposer(prItem(), {
      onCheckText: async () => ({ ok: false, problems: ["the text contains an AI marker"] }),
    });
    expect(await screen.findByText("the text contains an AI marker")).toBeTruthy();
  });

  it("posts a comment and pushes a follow-up", async () => {
    const onSend = vi.fn(async () => ({ ok: true as const, pending: { id: 2 } }));
    const { unmount } = renderComposer(
      prItem({
        kind: "review",
        post: "I can reproduce this.",
        pr: undefined,
        patch: "",
      }),
      { onSend },
    );
    fireEvent.click(screen.getByRole("button", { name: "Post comment" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({ action: "post" }),
      expect.anything(),
    );
    unmount();

    const follow = vi.fn(async () => ({ ok: true as const, pending: { id: 3 } }));
    const { container } = renderComposer(
      {
        key: "o/r#2",
        slug: "o__r__2",
        repo: "o/r",
        followup: {
          kind: "small",
          reply: "Renamed, thanks.",
          patch: PATCH,
        },
      },
      { onSend: follow },
    );
    expect(container.querySelector("pre code")?.textContent).toBe(PATCH);
    expect(container.querySelector("script")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Push fix & reply" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(follow).toHaveBeenCalledOnce());
  });

  it("offers a work session for a discuss follow-up", () => {
    const onStartWork = vi.fn();
    renderComposer(
      {
        key: "o/r#3",
        slug: "o__r__3",
        followup_kind: "discuss",
        followup: { kind: "discuss", talking_points: ["Ask about the name"] },
      },
      { onStartWork },
    );
    expect(screen.getByText("Ask about the name")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Take it to a work session" }));
    expect(onStartWork).toHaveBeenCalledWith("o/r#3");
  });

  it("refreshes a failed send until it is a laptop briefing", () => {
    const { unmount } = renderComposer(
      prItem({
        status: "approved",
        failure: {
          plain: "Couldn't send.",
          why: "The project moved.",
          fix_action: "refresh",
          refresh_by: "2999-01-01",
        },
        refresh_attempts: 1,
      }),
    );
    expect(screen.getByText("Couldn't send.")).toBeTruthy();
    expect(screen.getByText(/Refresh by 2999-01-01/)).toBeTruthy();
    expect(screen.getByText("1 failed refresh")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh & send" })).toBeTruthy();
    unmount();

    renderComposer(
      prItem({
        status: "approved",
        failure: { plain: "Couldn't send.", fix_action: "refresh", refresh_by: "2000-01-01" },
        refresh_attempts: 2,
      }),
      { onStartWork: vi.fn() },
    );
    expect(screen.queryByRole("button", { name: "Refresh & send" })).toBeNull();
    expect(
      screen.getByText("This is a laptop briefing now. Take it to a work session."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Take it to a work session" })).toBeTruthy();
  });

  it("approves and prepares, and disables every button while a send is pending", () => {
    const { unmount } = renderComposer(prItem(), { pending: true });
    expect((screen.getByRole("button", { name: "Submit PR" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    unmount();
    renderComposer(prItem({ status: "suggested", kind: "pr", patch: "", pr: undefined }));
    expect(screen.getByRole("button", { name: "Prepare this" })).toBeTruthy();
  });

  it("features, unfeatures, and counts a one-line summary", async () => {
    const onSend = vi.fn(async () => ({ ok: true as const, pending: { id: 4 } }));
    const prs: PublicPr[] = [
      {
        key: "o/r#9",
        repo: "o/r",
        number: 9,
        title: "The title",
        summary: "Stops the crash",
        status: "merged",
        url: "https://github.com/o/r/pull/9",
        featured: true,
      },
      {
        key: "o/r#8",
        repo: "o/r",
        number: 8,
        title: "Other",
        summary: "",
        status: "merged",
        url: "https://github.com/o/r/pull/8",
        featured: false,
      },
    ];
    render(
      <PublicContributions
        prs={prs}
        featuredLimit={1}
        enabledActions={["feature", "unfeature", "summary"]}
        onSend={onSend}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove from featured" }));
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        expect.objectContaining({ action: "unfeature", key: "o/r#9" }),
        expect.anything(),
      ),
    );
    expect(
      (screen.getByRole("button", { name: "Feature this PR" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getAllByRole("button", { name: "Edit impact line" })[0]!);
    const input = screen.getByRole("textbox", { name: /Impact line/ }) as HTMLInputElement;
    expect(screen.getByText("15/200")).toBeTruthy();
    fireEvent.change(input, { target: { value: "line\nbreak" } });
    expect(input.value).not.toContain("\n");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        expect.objectContaining({ action: "summary", body: "linebreak" }),
        expect.anything(),
      ),
    );
  });
});

function scout(
  items: InboxItem[],
  extra: Partial<ScoutSummaryResponse> = {},
): ScoutSummaryResponse {
  return {
    generated_at: "2026-12-03T00:00:00Z",
    to_do: items.length,
    note: "",
    login: "ada",
    snooze_days: 3,
    enabled_actions: ["submit", "refresh", "followup"],
    inbox: [{ id: "ready", label: "Ready", items }],
    in_flight: [],
    limits: { featured: 3, summary: 200 },
    portfolio: { merged_prs: 0, open_prs: 0, projects_with_merged_pr: 0, total_projects: 0 },
    log: { actions: [], runs: [] },
    sync: { last_ok_at: null, last_error: null, commit: null, schema: "ok" },
    ...extra,
  };
}

const sessions = (): SessionsResponse => ({
  max_sessions: 2,
  providers: [
    { name: "claude", supports_read_only: true, problems: [], modes: ["draft", "pair", "own"] },
  ],
  sessions: [],
});

describe("picks and activity use the same actions", () => {
  afterEach(() => cleanup());

  it("opens the submit screen from a pick", async () => {
    render(
      <MemoryRouter initialEntries={["/picks"]}>
        <Routes>
          <Route
            path="/picks"
            element={
              <PicksList
                stage="find"
                scout={scout([prItem()])}
                pending={[]}
                sessions={sessions()}
                loadItem={async () => ({ item: prItem(), sync: scout([]).sync })}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    openRows();
    expect(await screen.findByRole("button", { name: "Submit PR" })).toBeTruthy();
    expect(screen.getByText(PATCH)).toBeTruthy();
  });

  it("shows refresh and a discuss work session on the activity feed", () => {
    const onStartWork = vi.fn();
    render(
      <ActivityFeed
        scout={scout([], {
          inbox: [
            {
              id: "waiting",
              label: "Waiting on you",
              items: [
                {
                  key: "o/r#4",
                  slug: "o__r__4",
                  repo: "o/r",
                  followup_kind: "discuss",
                  followup: { kind: "discuss", talking_points: ["Ask why"] },
                },
              ],
            },
          ],
          in_flight: [
            {
              key: "o/r#5",
              slug: "o__r__5",
              repo: "o/r",
              failure: { plain: "Couldn't send.", fix_action: "refresh", refresh_by: "2999-01-01" },
            },
          ],
        })}
        onStartWork={onStartWork}
      />,
    );
    openRows();
    expect(screen.getByRole("button", { name: "Refresh & send" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Take it to a work session" }));
    expect(onStartWork).toHaveBeenCalledWith("o/r#4");
  });

  it("loads the stripped follow-up before showing its diff", async () => {
    const patch = "+the fix\n";
    render(
      <ActivityFeed
        scout={scout([], {
          enabled_actions: ["followup"],
          inbox: [
            {
              id: "waiting",
              label: "Waiting on you",
              items: [
                {
                  key: "o/r#6",
                  slug: "o__r__6",
                  repo: "o/r",
                  followup: { kind: "small", reply: "Thanks." },
                },
              ],
            },
          ],
        })}
        loadItem={async () => ({
          item: {
            key: "o/r#6",
            slug: "o__r__6",
            repo: "o/r",
            followup: { kind: "small", reply: "Thanks.", patch },
          },
          sync: scout([]).sync,
        })}
      />,
    );
    openRows();
    expect(await screen.findByRole("button", { name: "Push fix & reply" })).toBeTruthy();
    expect(document.querySelector("pre code")?.textContent).toBe(patch);
  });

  it("keeps feature controls when the inbox is empty", () => {
    render(
      <ActivityLog
        scout={scout([], {
          inbox: [],
          enabled_actions: ["feature", "summary"],
          public_prs: [
            {
              key: "o/r#9",
              repo: "o/r",
              number: 9,
              title: "The title",
              summary: "Stops the crash",
              status: "merged",
              url: "https://github.com/o/r/pull/9",
              featured: false,
            },
          ],
        })}
      />,
    );
    expect(screen.getByRole("button", { name: "Feature this PR", hidden: true })).toBeTruthy();
  });
});
