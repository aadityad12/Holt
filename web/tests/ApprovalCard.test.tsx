// @vitest-environment jsdom
import type { ApprovalDto, ChatPermission, ChatServerMessage, StoredChatEvent } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "../src/components/ApprovalCard.js";
import { ChatView } from "../src/components/ChatView.js";
import { SessionApprovals } from "../src/components/SessionApprovals.js";
import type { SocketLike } from "../src/terminal/connection.js";

const SESSION = "holt-0123abcd";
const ID = `apr_${"a".repeat(24)}`;

function approval(over: Partial<ApprovalDto> = {}): ApprovalDto {
  return {
    id: ID,
    session_id: SESSION,
    source: "chat",
    tool: "Bash",
    summary: '{"command":"ls"}',
    command: "ls",
    guard_warning: false,
    status: "pending",
    decision_message: null,
    created_at: "2026-12-17T00:00:00.000Z",
    expires_at: "2026-12-17T00:30:00.000Z",
    decided_at: null,
    ...over,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Every request the card makes, and what the next ones answer. */
function fakeFetch(...answers: Response[]) {
  const calls: { url: string; body: unknown }[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    });
    return answers.shift() ?? json(500, { error: "unexpected" });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.location.hash = "";
});

describe("ApprovalCard", () => {
  it("shows a command as inert text in a monospace block", () => {
    const hostile = "echo <b>x</b> && cat </pre><img src=x onerror=alert(1)>";
    const { container } = render(
      <ApprovalCard approval={approval({ command: hostile })} onUpdate={vi.fn()} />,
    );
    const code = container.querySelector("pre.approval-command code");
    expect(code?.textContent).toBe(hostile);
    expect(container.querySelectorAll("b, img, [onerror]")).toHaveLength(0);
    expect(container.querySelector(`#approval-${ID}`)).not.toBeNull();
  });

  it.each([
    ["2026-12-17T23:50:00.000Z", "23 h left"],
    ["2026-12-17T00:30:00.000Z", "30 min left"],
    ["2026-12-17T00:00:20.000Z", "20 s left"],
  ])("says how long it waits for an answer, until %s", (expires_at, left) => {
    vi.useFakeTimers({ now: new Date("2026-12-17T00:00:00.000Z") });
    render(<ApprovalCard approval={approval({ expires_at })} onUpdate={vi.fn()} />);
    expect(screen.getByText(left)).toBeTruthy();
  });

  it("shows a file edit as its path and a coloured diff, a </pre> in it staying text", () => {
    const diff = "--- a.txt\n+++ a.txt\n@@\n-old </pre><script>1</script>\n+new";
    const { container } = render(
      <ApprovalCard
        approval={approval({ tool: "Edit", command: undefined, file_path: "a.txt", diff })}
        onUpdate={vi.fn()}
      />,
    );
    expect(screen.getByText("a.txt", { selector: "code" })).toBeTruthy();
    const lines = [...container.querySelectorAll(".chat-diff-line")];
    expect(lines.map((line) => line.textContent)).toContain("-old </pre><script>1</script>\n");
    expect(container.querySelector(".chat-diff-del")?.textContent).toContain("</pre>");
    expect(container.querySelectorAll(".chat-diff-add")).toHaveLength(1);
    expect(container.querySelectorAll("script")).toHaveLength(0);
    expect(container.querySelectorAll("pre")).toHaveLength(1);
  });

  it("shows a read as its path, and another tool as its name and summary", () => {
    const { rerender } = render(
      <ApprovalCard
        approval={approval({ tool: "Read", command: undefined, file_path: "/etc/hosts" })}
        onUpdate={vi.fn()}
      />,
    );
    expect(screen.getByText("/etc/hosts")).toBeTruthy();
    rerender(
      <ApprovalCard
        approval={approval({
          tool: "WebFetch",
          command: undefined,
          summary: '{"url":"https://example.com/<i>"}',
        })}
        onUpdate={vi.fn()}
      />,
    );
    expect(screen.getByText("WebFetch")).toBeTruthy();
    expect(screen.getByText('{"url":"https://example.com/<i>"}')).toBeTruthy();
  });

  it("says when the guard will block it, and only then", () => {
    const { rerender } = render(
      <ApprovalCard approval={approval({ guard_warning: true })} onUpdate={vi.fn()} />,
    );
    expect(screen.getByRole("note").textContent).toContain("the guard will block this");
    rerender(<ApprovalCard approval={approval()} onUpdate={vi.fn()} />);
    expect(screen.queryByRole("note")).toBeNull();
  });

  const stopAsking = () => screen.queryByRole("button", { name: "Allow and stop asking" });

  it("offers to stop asking only at Can edit, for a request Full access would run", async () => {
    const calls = fakeFetch(json(200, { approval: approval({ status: "approved" }) }));
    const onUpdate = vi.fn();
    const card = (over: Partial<ApprovalDto>, level?: ChatPermission) => (
      <ApprovalCard approval={approval(over)} level={level} onUpdate={onUpdate} />
    );
    const { rerender } = render(card({ full_runs: true }, "edit"));
    expect(screen.getByText(/switches this chat to Full access/)).toBeTruthy();
    fireEvent.click(stopAsking()!);
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    expect(calls).toEqual([
      {
        url: `/api/approvals/${ID}`,
        body: { decision: "approve", sessionId: SESSION, stop_asking: true },
      },
    ]);
    for (const [over, level] of [
      [{}, "edit"],
      [{ full_runs: true, truncated: true }, "edit"],
      [{ full_runs: true, guard_warning: true }, "edit"],
      [{ full_runs: true, status: "approved" }, "edit"],
      [{ full_runs: true }, "read"],
      [{ full_runs: true }, "full"],
      [{ full_runs: true }, undefined],
    ] as const) {
      rerender(card(over, level));
      expect(stopAsking()).toBeNull();
      expect(screen.queryByText(/switches this chat/)).toBeNull();
    }
  });

  it("says so when the chat could not be switched, and the request still waits", async () => {
    fakeFetch(
      json(409, { error: "this answer cannot switch the chat to Full access" }),
      json(200, { approvals: [approval({ full_runs: true })] }),
    );
    render(
      <ApprovalCard approval={approval({ full_runs: true })} level="edit" onUpdate={vi.fn()} />,
    );
    fireEvent.click(stopAsking()!);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("cannot be switched to Full access"),
    );
  });

  it("has three buttons and no approve-all", () => {
    render(<ApprovalCard approval={approval()} onUpdate={vi.fn()} />);
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Approve once",
      "Deny",
      "Deny with message",
    ]);
    expect(screen.queryByText(/always|all/i)).toBeNull();
  });

  it("approves once, naming the session, and shows the answer", async () => {
    const calls = fakeFetch(json(200, { approval: approval({ status: "approved" }) }));
    const onUpdate = vi.fn();
    render(<ApprovalCard approval={approval()} onUpdate={onUpdate} />);
    fireEvent.click(screen.getByText("Approve once"));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    expect(calls).toEqual([
      { url: `/api/approvals/${ID}`, body: { decision: "approve", sessionId: SESSION } },
    ]);
    expect(onUpdate.mock.calls[0]?.[0]).toMatchObject({ status: "approved" });
  });

  it("denies with a message, trimmed, from a note box", async () => {
    const calls = fakeFetch(
      json(200, { approval: approval({ status: "denied", decision_message: "use another name" }) }),
    );
    const onUpdate = vi.fn();
    render(<ApprovalCard approval={approval()} onUpdate={onUpdate} />);
    fireEvent.click(screen.getByText("Deny with message"));
    const send = screen.getByText("Send denial") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Message for the agent"), {
      target: { value: "  use another name  " },
    });
    fireEvent.click(send);
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    expect(calls[0]?.body).toEqual({
      decision: "deny",
      sessionId: SESSION,
      message: "use another name",
    });
  });

  it("plain Deny sends no message", async () => {
    const calls = fakeFetch(json(200, { approval: approval({ status: "denied" }) }));
    render(<ApprovalCard approval={approval()} onUpdate={vi.fn()} />);
    fireEvent.click(screen.getByText("Deny"));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toEqual({ decision: "deny", sessionId: SESSION });
  });

  it("replaces the buttons by the final status once it is decided or expired", () => {
    for (const [status, label] of [
      ["approved", "Approved"],
      ["denied", "Denied"],
      ["expired", "Expired"],
    ] as const) {
      const { unmount } = render(
        <ApprovalCard approval={approval({ status })} onUpdate={vi.fn()} />,
      );
      expect(screen.queryAllByRole("button")).toHaveLength(0);
      expect(screen.getByText(label)).toBeTruthy();
      unmount();
    }
  });

  it("a 410 shows the request as expired, and a 409 shows what the other answer was", async () => {
    fakeFetch(json(410, { error: "expired" }), json(200, { approvals: [] }));
    const onUpdate = vi.fn();
    const { unmount } = render(<ApprovalCard approval={approval()} onUpdate={onUpdate} />);
    fireEvent.click(screen.getByText("Approve once"));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    expect(onUpdate.mock.calls[0]?.[0]).toMatchObject({ status: "expired" });
    unmount();

    fakeFetch(
      json(409, { error: "already decided" }),
      json(200, { approvals: [approval({ status: "denied" })] }),
    );
    const again = vi.fn();
    render(<ApprovalCard approval={approval()} onUpdate={again} />);
    fireEvent.click(screen.getByText("Approve once"));
    await waitFor(() => expect(again).toHaveBeenCalled());
    expect(again.mock.calls[0]?.[0]).toMatchObject({ status: "denied" });
  });

  it("a request that was cut says so, and cannot be approved, only denied", async () => {
    const calls = fakeFetch(
      json(200, { approval: approval({ status: "denied", truncated: true }) }),
    );
    const onUpdate = vi.fn();
    render(<ApprovalCard approval={approval({ truncated: true })} onUpdate={onUpdate} />);
    expect(screen.getByRole("alert").textContent).toBe(
      "This request was truncated and is not shown in full — inspect in the terminal or deny.",
    );
    const approve = screen.getByText("Approve once") as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    expect(calls).toEqual([]);
    expect((screen.getByText("Deny") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByText("Deny with message") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByText("Deny"));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    expect(calls[0]?.body).toEqual({ decision: "deny", sessionId: SESSION });
  });

  it("a whole request has no warning and an Approve once that works", () => {
    render(<ApprovalCard approval={approval()} onUpdate={vi.fn()} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByText("Approve once") as HTMLButtonElement).disabled).toBe(false);
  });

  it("a 502 (the agent did not hear it) shows where the request really stands", async () => {
    fakeFetch(
      json(502, { error: "not delivered" }),
      json(200, { approvals: [approval({ status: "expired" })] }),
    );
    const onUpdate = vi.fn();
    render(<ApprovalCard approval={approval()} onUpdate={onUpdate} />);
    fireEvent.click(screen.getByText("Approve once"));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    expect(onUpdate.mock.calls[0]?.[0]).toMatchObject({ status: "expired" });
  });

  it("hands a 401 to onUnauthorized once, from the answer and from the read after a 409", async () => {
    fakeFetch(json(401, { error: "unauthorized" }));
    const onUnauthorized = vi.fn();
    const { unmount } = render(
      <ApprovalCard approval={approval()} onUpdate={vi.fn()} onUnauthorized={onUnauthorized} />,
    );
    fireEvent.click(screen.getByText("Approve once"));
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
    unmount();

    fakeFetch(json(409, { error: "already decided" }), json(401, { error: "unauthorized" }));
    const again = vi.fn();
    render(<ApprovalCard approval={approval()} onUpdate={vi.fn()} onUnauthorized={again} />);
    fireEvent.click(screen.getByText("Approve once"));
    await waitFor(() => expect(again).toHaveBeenCalledTimes(1));
  });

  it("keeps the buttons and says so when the answer could not be sent", async () => {
    fakeFetch(json(500, { error: "x" }));
    render(<ApprovalCard approval={approval()} onUpdate={vi.fn()} />);
    fireEvent.click(screen.getByText("Approve once"));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect((screen.getByText("Approve once") as HTMLButtonElement).disabled).toBe(false);
  });

  it("scrolls to itself when the address names it", () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    window.location.hash = `#approval-${ID}`;
    render(<ApprovalCard approval={approval()} onUpdate={vi.fn()} />);
    expect(scrollIntoView).toHaveBeenCalled();
  });
});

class Socket implements SocketLike {
  binaryType = "blob";
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send = vi.fn();
  close() {
    this.readyState = 3;
  }
  message(message: ChatServerMessage) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

function stored(event: StoredChatEvent["event"], seq: number): StoredChatEvent {
  return { session_id: SESSION, seq, ts: "2026-12-17T00:00:00Z", type: event.type, event };
}

describe("ChatView with approvals", () => {
  function setup() {
    const sockets: Socket[] = [];
    render(
      <ChatView
        sessionId={SESSION}
        socketFactory={() => {
          const socket = new Socket();
          sockets.push(socket);
          return socket;
        }}
      />,
    );
    return sockets;
  }
  const request = {
    type: "permission_request" as const,
    id: "req-1",
    tool: "Bash",
    input_summary: "{}",
    approval_id: ID,
  };

  it("shows the card of a request from the replay, and the answer another viewer gave", () => {
    const [socket] = setup();
    act(() =>
      socket!.message({
        type: "replay",
        session_id: SESSION,
        events: [stored(request, 1)],
        status: "waiting",
        queued_count: 0,
        approvals: [approval()],
      }),
    );
    expect(screen.getByText("Approve once")).toBeTruthy();
    act(() => socket!.message({ type: "approval", approval: approval({ status: "approved" }) }));
    expect(screen.queryByText("Approve once")).toBeNull();
    expect(screen.getByText("Approved")).toBeTruthy();
  });

  it("never shows a button for a request the replay says is over", () => {
    const [socket] = setup();
    act(() =>
      socket!.message({
        type: "replay",
        session_id: SESSION,
        events: [stored(request, 1)],
        status: "idle",
        queued_count: 0,
        approvals: [approval({ status: "expired", decision_message: "Approval timed out" })],
      }),
    );
    expect(screen.queryAllByRole("button", { name: /Approve|Deny/ })).toHaveLength(0);
    expect(screen.getByText("Expired")).toBeTruthy();
    expect(screen.getByText("Approval timed out")).toBeTruthy();
  });

  it("shows a request Holt has no record of as plain text with nothing to press", () => {
    const [socket] = setup();
    act(() =>
      socket!.message({
        type: "replay",
        session_id: SESSION,
        events: [stored({ ...request, approval_id: `apr_${"b".repeat(24)}` }, 1)],
        status: "waiting",
        queued_count: 0,
        approvals: [approval()],
      }),
    );
    expect(screen.queryByText("Approve once")).toBeNull();
    expect(document.querySelector(".chat-permission")?.textContent).toContain(
      "Waiting for approval",
    );
  });
});

describe("SessionApprovals", () => {
  it("shows a pending request of a terminal session, and keeps it on screen once answered", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fakeFetch(
      json(200, { approvals: [approval({ source: "terminal" })] }),
      json(200, { approvals: [approval({ source: "terminal", status: "approved" })] }),
    );
    render(<SessionApprovals sessionId={SESSION} active onUnauthorized={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("Approve once")).toBeTruthy());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    await waitFor(() => expect(screen.getByText("Approved")).toBeTruthy());
    expect(screen.queryByText("Approve once")).toBeNull();
  });

  it("shows a request that was answered when a tap on its notification names it", async () => {
    window.location.hash = `#approval-${ID}`;
    fakeFetch(json(200, { approvals: [approval({ source: "terminal", status: "expired" })] }));
    render(<SessionApprovals sessionId={SESSION} active={false} onUnauthorized={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("Expired")).toBeTruthy());
    expect(screen.queryByText("Approve once")).toBeNull();
  });

  it("drops the cards of the last session when it is shown another", async () => {
    const other = "holt-4567ef01";
    const otherId = `apr_${"b".repeat(24)}`;
    fakeFetch(
      json(200, { approvals: [approval({ source: "terminal", command: "ls first" })] }),
      json(200, {
        approvals: [
          approval({ id: otherId, session_id: other, source: "terminal", command: "ls second" }),
        ],
      }),
    );
    const { rerender } = render(
      <SessionApprovals sessionId={SESSION} active={false} onUnauthorized={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByText("ls first")).toBeTruthy());
    rerender(<SessionApprovals sessionId={other} active={false} onUnauthorized={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("ls second")).toBeTruthy());
    expect(screen.queryByText("ls first")).toBeNull();
  });

  it("shows nothing for requests that were answered before the page opened", async () => {
    fakeFetch(json(200, { approvals: [approval({ status: "denied" })] }));
    const { container } = render(
      <SessionApprovals sessionId={SESSION} active={false} onUnauthorized={vi.fn()} />,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.textContent).toBe("");
  });
});
