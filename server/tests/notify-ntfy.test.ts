import { describe, expect, it, vi } from "vitest";
import { Secret, type FetchLike } from "../src/credentials.js";
import {
  APPROVAL_SESSION_BURST,
  APPROVAL_SESSION_WINDOW_MS,
  MAX_APPROVALS_PER_HOUR,
  MAX_PER_HOUR,
  NOTIFICATION_KINDS,
  NtfyNotifier,
  notificationText,
  type NtfyNotifierOptions,
} from "../src/notify/ntfy.js";

const TOKEN = ["tk", "abcdefghijklmnopqrstuvwxyz012345"].join("_");
const ORIGIN = "https://holt.example.ts.net";

function setup(overrides: Partial<NtfyNotifierOptions> = {}) {
  let clock = 1_000_000;
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn<FetchLike>(async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 200 });
  });
  const logger = { warn: vi.fn<(fields: object, message: string) => void>() };
  const notifier = new NtfyNotifier({
    baseUrl: "http://127.0.0.1:2586",
    topic: "holt-abc123",
    publicOrigin: ORIGIN,
    token: new Secret(TOKEN),
    logger,
    fetchFn,
    now: () => clock,
    ...overrides,
  });
  return {
    notifier,
    calls,
    fetchFn,
    logger,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("what a notification says", () => {
  it("uses fixed texts, and names a session by its key only", () => {
    expect(notificationText("waiting", "o/r#7")).toBe("Session waiting for you (o/r#7)");
    expect(notificationText("waiting")).toBe("Session waiting for you");
    expect(notificationText("finished", "o/r#7")).toBe("Session finished");
    expect(notificationText("send_failed", "o/r#7")).toBe("Send failed");
    expect(
      notificationText("unattended", "o/r#7", undefined, {
        progress: { minutes: 125, steps: 34, left_percent: 61.9 },
      }),
    ).toBe("o/r#7 works for 2 hours without you, 34 steps, 61% of the quota left");
    expect(
      notificationText("unattended", undefined, undefined, {
        progress: { minutes: 60, steps: undefined, left_percent: undefined },
      }),
    ).toBe("A session works for 1 hour without you");
    expect(notificationText("paused", "o/r#7", undefined, { paused: "approval" })).toBe(
      "o/r#7 is paused: nobody answered the request for approval",
    );
    expect(notificationText("paused", undefined, undefined, { paused: "quota" })).toBe(
      "A chat is paused: the subscription is close to its limit",
    );
    expect(notificationText("disk_full", "o/r#7")).toBe("Disk almost full");
    // Never the command the agent ran, and never that it worked.
    expect(notificationText("work_ended", "o/r#7")).toBe("A command ended (o/r#7)");
    expect(notificationText("work_ended")).toBe("A command a chat left running ended");
  });

  it("puts a Stop on the alert that only opens the page, where the owner is signed in", async () => {
    const { notifier, calls } = setup();
    await notifier.notify({ kind: "unattended", sessionId: "holt-00000001", chat: true });
    await notifier.notify({ kind: "unattended", sessionId: "holt-00000002" });
    await notifier.notify({ kind: "paused", sessionId: "holt-00000001", chat: true });
    const sent = calls.map((call) => call.init.headers as Record<string, string>);
    expect(sent.map((headers) => [headers["Click"], headers["Actions"]])).toEqual([
      [`${ORIGIN}/work/holt-00000001/chat`, `view, Stop, ${ORIGIN}/work/holt-00000001/chat#stop`],
      [`${ORIGIN}/work/holt-00000002`, `view, Stop, ${ORIGIN}/work/holt-00000002#stop`],
      [`${ORIGIN}/work/holt-00000001/chat`, undefined],
    ]);
  });

  it("sends the topic, the token, the title, the priority, the tags and a link to the session", async () => {
    const { notifier, calls } = setup();
    for (const [index, kind] of NOTIFICATION_KINDS.entries()) {
      await expect(
        notifier.notify({ kind, sessionId: `holt-0000000${index}`, key: "o/r#7" }),
      ).resolves.toBe("sent");
    }
    expect(calls).toHaveLength(NOTIFICATION_KINDS.length);
    for (const [index, call] of calls.entries()) {
      expect(call.url).toBe("http://127.0.0.1:2586/holt-abc123");
      expect(call.init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
      const headers = call.init.headers as Record<string, string>;
      expect(headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(headers["Click"]).toBe(`${ORIGIN}/work/holt-0000000${index}`);
      expect(headers["Title"]).toMatch(/^(Holt|Approval needed)/);
      expect(["default", "high", "urgent"]).toContain(headers["Priority"]);
      expect(headers["Tags"]).toMatch(/^[a-z_]+$/);
    }
  });

  it("links the box's own warnings to the app", async () => {
    const { notifier, calls } = setup();
    await notifier.notify({ kind: "disk_full" });
    expect((calls[0]!.init.headers as Record<string, string>)["Click"]).toBe(`${ORIGIN}/`);
  });
});

describe("when nothing is sent", () => {
  it("without a topic or without the token", async () => {
    for (const overrides of [{ topic: "" }, { token: undefined }]) {
      const { notifier, fetchFn } = setup(overrides);
      expect(notifier.enabled).toBe(false);
      await expect(notifier.notify({ kind: "finished", sessionId: "holt-00000001" })).resolves.toBe(
        "disabled",
      );
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });

  it("the same kind for the same session within a minute; other kinds and sessions are not held", async () => {
    const { notifier, advance, calls } = setup();
    const a = "holt-0000000a";
    const b = "holt-0000000b";
    expect(await notifier.notify({ kind: "waiting", sessionId: a })).toBe("sent");
    expect(await notifier.notify({ kind: "waiting", sessionId: a })).toBe("throttled");
    expect(await notifier.notify({ kind: "finished", sessionId: a })).toBe("sent");
    expect(await notifier.notify({ kind: "waiting", sessionId: b })).toBe("sent");
    advance(59_999);
    expect(await notifier.notify({ kind: "waiting", sessionId: a })).toBe("throttled");
    advance(1);
    expect(await notifier.notify({ kind: "waiting", sessionId: a })).toBe("sent");
    expect(calls).toHaveLength(4);
    expect(notifier.stats()).toEqual({ sent: 4, failed: 0, throttled: 2, dropped: 0 });
  });

  it("caps routine notifications at 30 an hour while critical alerts still deliver", async () => {
    const { notifier, advance, logger } = setup();
    for (let n = 0; n < MAX_PER_HOUR; n += 1) {
      expect(
        await notifier.notify({
          kind: "waiting",
          sessionId: `holt-${n.toString(16).padStart(8, "0")}`,
        }),
      ).toBe("sent");
    }
    expect(await notifier.notify({ kind: "finished", sessionId: "holt-ffffffff" })).toBe("dropped");
    expect(await notifier.notify({ kind: "waiting", sessionId: "holt-eeeeeeee" })).toBe("dropped");
    // Critical alerts bypass the routine hourly cap so active sessions cannot starve them.
    expect(await notifier.notify({ kind: "unattended", sessionId: "holt-00000001" })).toBe("sent");
    expect(await notifier.notify({ kind: "disk_full" })).toBe("sent");
    expect(await notifier.notify({ kind: "send_failed" })).toBe("sent");
    expect(notifier.stats()).toMatchObject({ sent: 33, dropped: 2 });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "finished", dropped: 1 }),
      expect.stringContaining("hourly limit"),
    );
    advance(3_600_000);
    expect(await notifier.notify({ kind: "finished", sessionId: "holt-ffffffff" })).toBe("sent");
  });
});

describe("when ntfy does not answer", () => {
  it("reports failed, logs it, and never throws", async () => {
    const failures: FetchLike[] = [
      async () => {
        throw new Error("connect ECONNREFUSED");
      },
      async () => new Response("denied", { status: 403 }),
    ];
    for (const fetchFn of failures) {
      const { notifier, logger } = setup({ fetchFn });
      await expect(notifier.notify({ kind: "finished", sessionId: "holt-00000001" })).resolves.toBe(
        "failed",
      );
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(notifier.stats().failed).toBe(1);
    }
  });

  it("gives up on a request that never answers", async () => {
    const { notifier } = setup({
      timeoutMs: 20,
      fetchFn: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          (init.signal as AbortSignal).addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    });
    await expect(notifier.notify({ kind: "finished", sessionId: "holt-00000001" })).resolves.toBe(
      "failed",
    );
  });

  it("does not let a background notification reject", async () => {
    const { notifier } = setup({
      fetchFn: async () => {
        throw new Error("boom");
      },
    });
    notifier.notifyInBackground({ kind: "finished", sessionId: "holt-00000001" });
    await notifier.idle();
    expect(notifier.stats().failed).toBe(1);
  });
});

describe("the approval notification", () => {
  const approval = (source: "chat" | "terminal", tool = "Bash") => ({
    kind: "approval" as const,
    sessionId: "holt-0000000a",
    key: "o/r#7",
    approval: { id: `apr_${(source === "chat" ? "1" : "3").repeat(24)}`, tool, source },
  });

  it("says Approval needed with the tool and the project, and opens the card", async () => {
    const { notifier, calls } = setup();
    await expect(notifier.notify(approval("chat"))).resolves.toBe("sent");
    await expect(notifier.notify(approval("terminal"))).resolves.toBe("sent");
    const [chat, terminal] = calls.map((call) => ({
      headers: call.init.headers as Record<string, string>,
      body: call.init.body,
    }));
    expect(chat?.headers["Title"]).toBe("Approval needed");
    expect(chat?.headers["Click"]).toBe(
      `${ORIGIN}/work/holt-0000000a/chat#approval-apr_${"1".repeat(24)}`,
    );
    expect(terminal?.headers["Click"]).toBe(
      `${ORIGIN}/work/holt-0000000a#approval-apr_${"3".repeat(24)}`,
    );
    expect(chat?.body).toBe("Bash in o/r#7");
  });

  it("holds only a tool's name, however odd the tool is called", async () => {
    const { notifier, calls } = setup();
    await notifier.notify(approval("chat", "rm -rf /; echo <script>\nsecret"));
    const body = String(calls[0]?.init.body);
    expect(body).toMatch(/^[A-Za-z0-9_.:?-]+ in o\/r#7$/);
    expect(notificationText("approval", "o/r#7")).toBe("A tool in o/r#7");
  });

  it("does not hold back a second request of the same session within the minute", async () => {
    const { notifier } = setup();
    await expect(notifier.notify(approval("chat"))).resolves.toBe("sent");
    const other = {
      ...approval("chat"),
      approval: { ...approval("chat").approval, id: `apr_${"2".repeat(24)}` },
    };
    await expect(notifier.notify(other)).resolves.toBe("sent");
    // The same request again is the same notification.
    await expect(notifier.notify(approval("chat"))).resolves.toBe("throttled");
  });

  const numbered = (session: string, index: number) => ({
    kind: "approval" as const,
    sessionId: session,
    key: "o/r#7",
    approval: {
      id: `apr_${index.toString(16).padStart(24, "0")}`,
      tool: "Bash",
      source: "chat" as const,
    },
  });

  it("holds no credential, however the tool is called", async () => {
    const { notifier, calls } = setup();
    const names = [
      ["ghp", "a".repeat(36)].join("_"),
      ["tk", "b".repeat(30)].join("_"),
      ["sk", "c".repeat(30)].join("-"),
      ["hst", "d".repeat(64)].join("_"),
    ];
    for (const [index, name] of names.entries()) {
      const request = numbered(`holt-0000000${index}`, index);
      await notifier.notify({
        ...request,
        approval: { ...request.approval, tool: `mcp__${name}` },
      });
    }
    expect(calls).toHaveLength(names.length);
    const sent = JSON.stringify(calls.map((call) => call.init.body));
    for (const name of names) expect(sent).not.toContain(name.slice(4));
  });

  it("has a budget of its own: a session asking again and again cannot use up the others", async () => {
    const { notifier, advance } = setup();
    const outcomes: string[] = [];
    // A busy session asks far more often than it may push.
    for (let index = 0; index < 40; index += 1) {
      outcomes.push(await notifier.notify(numbered("holt-0000000a", index)));
    }
    expect(outcomes.filter((outcome) => outcome === "sent")).toHaveLength(APPROVAL_SESSION_BURST);
    expect(outcomes.filter((outcome) => outcome === "throttled")).toHaveLength(
      40 - APPROVAL_SESSION_BURST,
    );
    // Another session still gets its own, and so do the routine ones.
    await expect(notifier.notify(numbered("holt-0000000b", 100))).resolves.toBe("sent");
    for (let index = 0; index < MAX_PER_HOUR; index += 1) {
      await expect(
        notifier.notify({
          kind: "waiting",
          sessionId: `holt-${index.toString(16).padStart(8, "0")}`,
          key: "o/r#7",
        }),
      ).resolves.toBe("sent");
    }
    await expect(
      notifier.notify({ kind: "waiting", sessionId: "holt-ffffffff", key: "o/r#7" }),
    ).resolves.toBe("dropped");
    // The window passes, and the busy session may push again.
    advance(APPROVAL_SESSION_WINDOW_MS + 1);
    await expect(notifier.notify(numbered("holt-0000000a", 200))).resolves.toBe("sent");
  });

  it("is limited in all, and never eats the budget of waiting and finished", async () => {
    const { notifier, advance } = setup();
    let sent = 0;
    for (let index = 0; sent < MAX_APPROVALS_PER_HOUR; index += 1) {
      const session = `holt-${(index % 50).toString(16).padStart(8, "0")}`;
      if (index % 50 === 0 && index > 0) advance(APPROVAL_SESSION_WINDOW_MS + 1);
      if ((await notifier.notify(numbered(session, index))) === "sent") sent += 1;
    }
    advance(APPROVAL_SESSION_WINDOW_MS + 1);
    await expect(notifier.notify(numbered("holt-00000100", 9999))).resolves.toBe("dropped");
    // Every routine notification of the hour is still there to be sent.
    for (let index = 0; index < MAX_PER_HOUR; index += 1) {
      await expect(
        notifier.notify({
          kind: "finished",
          sessionId: `holt-${(0x1000 + index).toString(16).padStart(8, "0")}`,
          key: "o/r#7",
        }),
      ).resolves.toBe("sent");
    }
  });
});
