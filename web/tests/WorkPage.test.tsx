// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";

vi.mock("../src/terminal/TerminalView.js", () => ({
  TerminalView: () => null,
}));

const FIRST = "holt-0123abcd";

const session = (id: string) => ({
  id,
  key: "o/r#7",
  slug: "o__r__7",
  repo: "o/r",
  mode: "draft",
  provider: "claude",
  tmux_name: id,
  status: "ended",
  started_at: "2026-12-01T00:00:00.000Z",
  agent_started_at: null,
  ended_at: "2026-12-01T00:05:00.000Z",
  exit_code: 0,
  end_reason: "stopped",
  started_by: "owner:phone",
  unattended_since: null,
  own_changed: false,
  own_changed_at: null,
  own_banner: null,
  viewers: 0,
});

const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Every request but the cleanup post finds the session; the post waits for `reply`. */
function serve() {
  let reply!: (response: Response) => void;
  const posted: string[] = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted.push(String(init.body));
      return new Promise<Response>((resolve) => {
        reply = resolve;
      });
    }
    return Promise.resolve(answer(200, { session: session(url.split("/").pop()!) }));
  });
  return { posted, reply: (response: Response) => act(async () => reply(response)) };
}

const never = () => new Promise<never>(() => undefined);

function open(): void {
  render(<App initialEntries={[`/work/${FIRST}`]} loadStatus={never} loadScout={never} />);
}

async function confirmCleanup(): Promise<void> {
  await openCleanup();
  fireEvent.click(screen.getByRole("button", { name: "Confirm clean up" }));
}

/** The header's button shows the clean up card, whose own button asks to confirm. */
async function openCleanup(): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: "Clean up…" }));
  fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
}

describe("work page clean up", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("sends the request only once confirmed, and shows why it was refused", async () => {
    const server = serve();
    open();
    await openCleanup();
    expect(server.posted).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm clean up" }));
    expect(server.posted).toEqual(["{}"]);
    await server.reply(answer(409, { error: "uncommitted files" }));
    expect(screen.getByRole("alert").textContent).toBe("uncommitted files");
  });

  it("ends the signed-in view on a 401", async () => {
    const server = serve();
    open();
    await confirmCleanup();
    await server.reply(answer(401, { error: "unauthorized" }));
    expect(screen.queryByRole("button", { name: "Clean up" })).toBeNull();
    expect(screen.queryByRole("heading", { name: /Work/ })).toBeNull();
  });

  it("does not move a view that was left while the clean up ran", async () => {
    const server = serve();
    open();
    await confirmCleanup();
    fireEvent.click(screen.getByRole("link", { name: "Work" }));
    await server.reply(
      answer(200, {
        history: {
          id: 1,
          session_id: FIRST,
          key: "o/r#7",
          repo: "o/r",
          mode: "draft",
          provider: "claude",
          started_at: "2026-12-01T00:00:00.000Z",
          ended_at: null,
          exit_code: null,
          duration_seconds: null,
          outcome_note: "cleaned up",
          transcript_available: false,
          created_at: "2026-12-01T00:05:01.000Z",
        },
      }),
    );
    expect(screen.getByRole("heading", { name: "Work" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "History" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Clean up" })).toBeNull();
  });
});
