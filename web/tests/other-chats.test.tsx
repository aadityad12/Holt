// @vitest-environment jsdom
import type { BoardChat, ChatEvent, ProjectBoardResponse } from "@holt/shared";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatMessage, otherChatsStep } from "../src/components/OtherChats.js";
import { ProjectBoard } from "../src/components/ProjectBoard.js";

const PROJECT = "project-0123abcd";
const HOSTILE = `<img src=x onerror="window.hostile=true"> **bold** [x](https://evil.example)`;

const chat = (id: string, more: Partial<BoardChat> = {}): BoardChat => ({
  session_id: id,
  title: `Chat ${id}`,
  goal: null,
  state: "idle",
  branch: "main",
  files: [],
  file_count: 0,
  shared_files: [],
  ...more,
});
const board = (more: Partial<ProjectBoardResponse> = {}): ProjectBoardResponse => ({
  chats: [chat("holt-0000000a"), chat("holt-0000000b")],
  messages_on: true,
  message_count: 0,
  with_messages: { pairs: 0, same_file: 0 },
  without_messages: { pairs: 0, same_file: 0 },
  ...more,
});

function open(status: number, body: unknown) {
  const fetched = vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetched);
  const onUnauthorized = vi.fn();
  render(
    <MemoryRouter>
      <ProjectBoard projectId={PROJECT} running="" onUnauthorized={onUnauthorized} />
    </MemoryRouter>,
  );
  return { fetched, onUnauthorized };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the board of a project", () => {
  it("says of each chat what it works on, and which files another changed too", async () => {
    const { fetched } = open(
      200,
      board({
        chats: [
          chat("holt-0000000a", {
            title: HOSTILE,
            goal: "Build the parser",
            state: "working",
            files: ["src/a.ts", "src/both.ts"],
            file_count: 5,
            shared_files: ["src/both.ts"],
          }),
          chat("holt-0000000b", { state: "waiting", branch: null, files: null }),
        ],
        message_count: 1,
        with_messages: { pairs: 3, same_file: 1 },
        without_messages: { pairs: 1, same_file: 0 },
      }),
    );
    const section = await screen.findByRole("region", { name: "Who works on what" });
    expect(fetched.mock.calls[0]).toEqual([`/api/projects/${PROJECT}/board`, expect.anything()]);
    const [first, second] = within(section)
      .getAllByRole("listitem")
      .filter((item) => item.className === "board-row") as [HTMLElement, HTMLElement];
    expect(within(first).getByRole("link", { name: HOSTILE }).getAttribute("href")).toBe(
      "/work/holt-0000000a/chat",
    );
    expect(first.textContent).toContain("Working");
    expect(first.textContent).toContain("Build the parser");
    expect(first.textContent).toContain("5 changed files");
    expect(first.textContent).toContain("and 3 more");
    expect(first.textContent).toContain("Another chat changed this file too: src/both.ts");
    expect(second.textContent).toContain("Waiting for you");
    expect(second.textContent).toContain("Changed files not known");
    expect(section.textContent).toContain(
      "With messages between chats, 1 of 3 pairs of chats changed the same file. " +
        "Without them, 0 of 1 pair of chats changed the same file. 1 message so far.",
    );
    expect(section.querySelector("img, strong")).toBeNull();
  });

  it("is not there for one chat, and says when messages are off", async () => {
    const { fetched } = open(200, board({ chats: [chat("holt-0000000a")] }));
    await waitFor(() => expect(fetched).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole("region")).toBeNull();
    cleanup();
    open(200, board({ messages_on: false }));
    expect(await screen.findByText("Messages between chats are turned off.")).toBeTruthy();
  });

  it("says when it cannot be loaded, and when the sign-in ended", async () => {
    open(500, { error: "no" });
    expect((await screen.findByRole("alert")).textContent).toContain("Unable to load");
    cleanup();
    const { onUnauthorized } = open(401, { error: "no" });
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});

describe("a message between two chats", () => {
  const message = (direction: "in" | "out"): Extract<ChatEvent, { type: "chat_message" }> => ({
    type: "chat_message",
    direction,
    session_id: "holt-0000000b",
    title: "Write the docs",
    text: `Hello\n${HOSTILE}`,
  });

  it.each([
    ["in", "Message from another chat: Write the docs"],
    ["out", "Sent to another chat: Write the docs"],
  ] as const)("says whose it is and links there (%s), as plain text", (direction, head) => {
    const { container } = render(
      <MemoryRouter>
        <ChatMessage event={message(direction)} />
      </MemoryRouter>,
    );
    expect(container.textContent).toContain(head);
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/work/holt-0000000b/chat",
    ]);
    expect(container.textContent).toContain(HOSTILE);
    expect(container.querySelector("img, strong")).toBeNull();
  });

  it("names the step that read or wrote, for both agents", () => {
    for (const tool of ["project_chats", "mcp__holt__project_chats"]) {
      expect(otherChatsStep(tool, {})?.summary).toBe("Looked at what they do");
      expect(otherChatsStep(tool, { chat: "x", text: "y" })?.summary).toBe("Wrote a message");
    }
    expect(otherChatsStep("mcp__other__project_chats", {})).toBeUndefined();
    expect(otherChatsStep(undefined, undefined)).toBeUndefined();
  });
});
