/** Work that goes on with nobody watching: when it pauses, how it goes on, and when a chat rests. */
import { UNATTENDED_DEFAULTS, type ChatWorkDto, type PauseReason } from "@holt/shared";
import { describe, expect, it } from "vitest";
import { ApprovalService, UNANSWERED_MESSAGE } from "../src/approvals/service.js";
import { createAudit } from "../src/audit.js";
import { ChatService, GO_ON_PROMPT } from "../src/chat/service.js";
import { createLogger } from "../src/logger.js";
import {
  CHAT_REST_MS,
  PAUSED_REST_MS,
  type SessionManager,
  type UnattendedProgress,
} from "../src/sessions/manager.js";
import {
  freshQuota,
  judgeUnattended,
  saveUnattendedSettings,
  unattendedSettings,
  type QuotaLeft,
  type ReserveOf,
} from "../src/sessions/unattended.js";
import { FakeChatLauncher } from "./chat-helpers.js";
import { ORIGIN } from "./dispatch-helpers.js";
import { KEY, withSessions, type SessionSetup } from "./session-helpers.js";
import { FakeSink } from "./terminal-helpers.js";

const OWNER = { actor: "owner:phone" };
const OWNER_PEER = { ...OWNER, peer: "100.64.0.2" };
const DECIDER = { actor: "owner:phone", device: "phone", peer: "100.64.0.2" };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const BUILD: ChatWorkDto = {
  id: "41-410",
  command: "make release",
  started_at: "2026-12-01T00:00:00.000Z",
  line: null,
  progress: null,
  checked: true,
};

interface Setup extends SessionSetup {
  launcher: FakeChatLauncher;
  approvals: ApprovalService;
  service: ChatService;
  chats: SessionManager;
  /** What the owner's phone was told. */
  told: { id: string; paused?: PauseReason; progress?: UnattendedProgress }[];
  work: { items: ChatWorkDto[]; known: boolean };
  /** What stands in for the owner's rule on quota that resets soon. */
  reserve: ((id: string) => ReserveOf) | undefined;
  now: () => number;
  /** Moves the clock and runs the checks that are due. */
  pass: (ms: number) => Promise<void>;
  /** What the latest runner prints. */
  say: (...lines: object[]) => void;
  quota: (usedPercent: number, extra?: { ageMs?: number; resetsInMs?: number }) => void;
  watch: (id: string) => Promise<() => void>;
  send: (id: string, text: string) => ReturnType<ChatService["sendMessageWithAttachments"]>;
  prompts: () => string[];
  notes: (id: string) => string[];
  /** Holt starts again: no runner is left. */
  reboot: () => Promise<void>;
}

async function withUnattended(test: (s: Setup) => Promise<void>): Promise<void> {
  const work = { items: [] as ChatWorkDto[], known: true };
  await withSessions(async (s) => {
    let clock = Date.parse("2026-12-01T00:00:00.000Z");
    const now = (): number => clock;
    const audit = createAudit({
      db: s.h.db,
      logger: createLogger("error"),
      now: () => new Date(clock),
    });
    const told: Setup["told"] = [];
    const launcher = new FakeChatLauncher();
    const build = (): void => {
      const approvals: ApprovalService = new ApprovalService({
        db: s.h.db,
        audit,
        notify: () => undefined,
        keyOf: () => KEY,
        respond: (approval, answer) => service.respondPermission(approval, answer),
        canRespond: (approval) => service.canRespond(approval),
        stopAsking: (approval, by) => service.stopAsking(approval.session_id, by),
        changed: (approval) => service.broadcastApproval(approval),
        timeoutMs: 30 * MINUTE,
        now,
      });
      const service: ChatService = new ChatService({
        db: s.h.db,
        launcher,
        audit,
        approvals,
        now,
        onPause: (id, reason) => {
          chats.setPaused(id, reason);
        },
        sessions: {
          get: (id) => chats.get(id),
          attachViewer: (id, viewer) => chats.attachViewer(id, viewer),
          detachViewer: (id, viewer) => {
            chats.detachViewer(id, viewer);
          },
        },
      });
      const chats: SessionManager = s.restart({
        chat: service,
        approvals,
        now,
        work: {
          list: () => work.items,
          visible: () => work.items,
          current: () => work.known,
          stop: async () => {
            work.items = [];
            return { ok: true, result: "stopped" };
          },
        },
        reserveFor: (id) => setup.reserve?.(id) ?? ((_quota, settings) => settings.reserve_percent),
        onPaused: (session, paused) => told.push({ id: session.id, paused }),
        onUnattendedLong: (session, progress) => told.push({ id: session.id, progress }),
      });
      Object.assign(setup, { approvals, service, chats });
    };
    const setup = {
      ...s,
      launcher,
      told,
      work,
      now,
      pass: async (ms) => {
        clock += ms;
        setup.approvals.sweep();
        await setup.chats.tick();
      },
      say: (...lines) => {
        for (const line of lines) launcher.last.say(line);
      },
      quota: (usedPercent, { ageMs = 0, resetsInMs = HOUR } = {}) => {
        s.h.db
          .prepare(
            "INSERT INTO limit_snapshots (observed_at, provider, source, window, used_percent, " +
              "resets_at, window_minutes) VALUES (?, 'claude', 'manual', '5h', ?, ?, 300)",
          )
          .run(clock - ageMs, usedPercent, Math.floor((clock + resetsInMs) / 1000));
      },
      watch: async (id) => {
        const opened = await setup.service.open({
          sessionId: id,
          sink: new FakeSink(),
          deviceLabel: "phone",
          peer: "p",
        });
        if (!opened.ok) throw new Error(opened.reason);
        return () => opened.viewer.leave();
      },
      send: (id, text) => setup.service.sendMessageWithAttachments(id, text, [], OWNER),
      prompts: () => launcher.last.sent("user_message").map((line) => String(line["text"])),
      notes: (id) =>
        setup.service
          .events(id)
          .flatMap(({ event }) => (event.type === "note" ? [event.text] : [])),
      reboot: async () => {
        setup.service.closeAll();
        setup.approvals.close();
        build();
        setup.approvals.expireOrphans("Holt restarted");
        await setup.chats.recover();
      },
    } as Setup;
    build();
    await test(setup);
    setup.approvals.close();
  });
}

const use = (id: string) => ({ type: "tool_use", id, name: "Bash", input_summary: "make" });
const done = (id: string) => ({ type: "tool_result", id, ok: true, output_summary: "ok" });
const ask = (id: string, command = "git push") => ({
  type: "permission_request",
  id,
  tool: "Bash",
  input_summary: command,
  command,
});
const RESULT = { type: "result", duration: 1, turns: 1 };

/** A chat at work on its opening turn, which the owner has left. */
async function leftAtWork(s: Setup, mode = "pair"): Promise<string> {
  s.addItem(KEY, { mode });
  const started = await s.chats.start({ key: KEY, provider: "claude", kind: "chat" }, OWNER);
  if (!started.ok) throw new Error(started.error);
  const { id } = started.session;
  const leave = await s.watch(id);
  expect(s.prompts()).toHaveLength(1);
  leave();
  return id;
}

const cancels = (s: Setup) => s.launcher.last.sent("cancel");
const pending = (s: Setup, id: string) =>
  s.approvals.list(id).filter((approval) => approval.status === "pending");

describe("quota that resets soon", () => {
  it("lets the work go on into the reserve where the owner allowed it", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(use("t1"));
      s.quota(90);
      s.reserve = () => () => 5;
      await s.pass(MINUTE);
      s.say(done("t1"), use("t2"));
      expect(cancels(s)).toHaveLength(0);
      s.reserve = undefined;
      await s.pass(MINUTE);
      s.say(done("t2"));
      expect(cancels(s)).toHaveLength(1);
      expect(s.told).toMatchObject([{ id, paused: "quota" }]);
    });
  });
});

describe("the rule", () => {
  const left = (percent: number): QuotaLeft => ({
    provider: "codex",
    window: "5h",
    left_percent: percent,
    resets_at: 0,
    reset_inferred: 0,
  });
  const judge = (hours: number, quota: QuotaLeft[]) =>
    judgeUnattended({ unattendedMs: hours * HOUR, quota }, UNATTENDED_DEFAULTS);

  it("pauses below the reserve, in any window, and tells or pauses after the hours", () => {
    expect(judge(0, [left(25)])).toBe("go_on");
    expect(judge(0, [left(24.9)])).toBe("pause_quota");
    expect(judge(0, [left(90), left(3)])).toBe("pause_quota");
    expect(judge(1.99, [])).toBe("go_on");
    expect(judge(2, [left(60)])).toBe("tell");
    expect(judge(2, [])).toBe("pause_time");
  });

  it("lets a caller keep back less of one window", () => {
    const work = { unattendedMs: 0, quota: [left(10)] };
    expect(judgeUnattended(work, UNATTENDED_DEFAULTS, () => 5)).toBe("go_on");
  });

  it("takes no stale, future or past-reset reading for a reading", async () => {
    await withUnattended(async (s) => {
      const read = () => freshQuota(s.h.db, "claude", s.now()).map((one) => one.left_percent);
      expect(read()).toEqual([]);
      s.quota(90, { ageMs: 30 * MINUTE + 1 });
      expect(read()).toEqual([]);
      s.quota(80, { ageMs: 30 * MINUTE });
      expect(read()).toEqual([20]);
      s.quota(70, { resetsInMs: 0 });
      expect(read()).toEqual([]);
      s.quota(60, { ageMs: -MINUTE });
      expect(read()).toEqual([]);
    });
  });
});

describe("a request nobody answers", () => {
  /** The request ran out of time and the agent has been told. */
  async function unanswered(s: Setup): Promise<string> {
    const id = await leftAtWork(s);
    s.say(use("t1"), ask("r1"));
    expect(pending(s, id)).toHaveLength(1);
    await s.pass(30 * MINUTE);
    return id;
  }

  it("is a no, pauses the work between two steps, and alerts the phone", async () => {
    await withUnattended(async (s) => {
      const id = await unanswered(s);
      expect(s.launcher.last.sent("permission_response")).toEqual([
        { type: "permission_response", id: "r1", allow: false, message: UNANSWERED_MESSAGE },
      ]);
      // The step it belonged to has not ended yet.
      expect(cancels(s)).toEqual([]);
      s.say(done("t1"));
      expect(cancels(s)).toEqual([{ type: "cancel", keep_commands: true }]);
      expect(s.chats.get(id)?.paused).toEqual({
        reason: "approval",
        at: "2026-12-01T00:30:00.000Z",
      });
      expect(s.told).toEqual([{ id, paused: "approval" }]);
      s.say(RESULT);
      expect(s.told).toHaveLength(1);
      expect(s.chats.get(id)?.paused?.reason).toBe("approval");
      expect(s.rows("session.pause")).toMatchObject([
        {
          actor: "system",
          target: id,
          detail: JSON.stringify({ key: KEY, session_id: id, reason: "approval" }),
        },
      ]);
      expect(s.prompts()).toHaveLength(1);
    });
  });

  it("refuses an answer that comes late, before and after the work goes on", async () => {
    await withUnattended(async (s) => {
      const id = await unanswered(s);
      const [old] = s.approvals.list(id);
      const late = () => s.approvals.decide(old!.id, { decision: "approve" }, DECIDER);
      expect(late()).toMatchObject({ ok: false, status: 410 });
      s.say(done("t1"), RESULT);
      await s.chats.continueChat(id, OWNER, true);
      s.say(use("t2"), ask("r2"));
      expect(late()).toMatchObject({ ok: false, status: 410 });
      expect(s.launcher.last.sent("permission_response").map((line) => line["allow"])).toEqual([
        false,
      ]);
      expect(pending(s, id)).toHaveLength(1);
    });
  });

  it("switches no chat to Full access with a late answer, and keeps a switch over the pause", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.service.setPermission(id, "edit", OWNER_PEER);
      s.say({ type: "permission_applied", level: "edit", queued: false });
      s.say(use("t1"), { ...ask("r1", "ccache -s"), full_runs: true });
      expect(pending(s, id)[0]).toMatchObject({ full_runs: true });
      await s.pass(30 * MINUTE);
      const [old] = s.approvals.list(id);
      expect(
        s.approvals.decide(old!.id, { decision: "approve", stop_asking: true }, DECIDER),
      ).toMatchObject({ ok: false, status: 410 });
      s.say(done("t1"), RESULT);
      expect(s.chats.get(id)).toMatchObject({ permission: "edit", paused: { reason: "approval" } });

      // Changed while it is paused, for the agent that goes on once this one has ended.
      expect(s.service.setPermission(id, "read", OWNER_PEER)).toMatchObject({ ok: true });
      await s.pass(PAUSED_REST_MS);
      expect(s.launcher.last.stopped).toBe(true);
      await s.chats.continueChat(id, OWNER, true);
      expect(s.launcher.processes).toHaveLength(2);
      expect(s.launcher.last.config.permission).toBe("read");
    });
  });

  it("wins over an answer at the same moment, and loses to one just before", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(use("t1"), ask("r1", "first"), use("t2"), ask("r2", "second"));
      const [first, second] = ["first", "second"].map((summary) =>
        pending(s, id).find((one) => one.summary === summary),
      );
      await s.pass(30 * MINUTE - 1);
      expect(s.approvals.decide(first!.id, { decision: "approve" }, DECIDER).ok).toBe(true);
      // The clock reaches the end, and the answer comes before any timer.
      s.h.db
        .prepare("UPDATE approvals SET expires_at = ? WHERE id = ?")
        .run(new Date(s.now()).toISOString(), second!.id);
      expect(s.approvals.decide(second!.id, { decision: "approve" }, DECIDER)).toMatchObject({
        status: 410,
      });
      expect(
        s.launcher.last.sent("permission_response").map((line) => [line["id"], line["allow"]]),
      ).toEqual([
        ["r1", true],
        ["r2", false],
      ]);
      // What was approved ends first.
      s.say(done("t2"));
      expect(cancels(s)).toEqual([]);
      s.say(done("t1"));
      expect(cancels(s)).toHaveLength(1);
      expect(s.chats.get(id)?.paused?.reason).toBe("approval");
    });
  });

  it("is asked again when the work goes on, as a new request with what it says now", async () => {
    await withUnattended(async (s) => {
      const id = await unanswered(s);
      s.say(done("t1"), RESULT);
      expect(await s.chats.continueChat(id, OWNER, true)).toMatchObject({
        ok: true,
        session: { paused: null },
      });
      expect(s.prompts().at(-1)).toBe(GO_ON_PROMPT);
      s.say(use("t2"), ask("r2", "git push --force"));
      expect(s.approvals.list(id).map((one) => [one.status, one.summary])).toEqual([
        ["expired", "git push"],
        ["pending", "git push --force"],
      ]);
    });
  });

  it("lets nothing more be asked on the way into the pause", async () => {
    await withUnattended(async (s) => {
      const id = await unanswered(s);
      s.say(use("t2"), ask("r2"));
      expect(pending(s, id)).toEqual([]);
      expect(s.launcher.last.sent("permission_response").at(-1)).toMatchObject({
        id: "r2",
        allow: false,
      });
      s.say(done("t1"), done("t2"), use("t3"), ask("r3"));
      expect(pending(s, id)).toEqual([]);
      expect(s.launcher.last.sent("permission_response").at(-1)).toMatchObject({
        id: "r3",
        allow: false,
      });
    });
  });

  it("pauses also when the agent ends its turn over it, and the work counts as not done", async () => {
    await withUnattended(async (s) => {
      const id = await unanswered(s);
      s.say(RESULT);
      expect(cancels(s)).toEqual([]);
      expect(s.told).toEqual([{ id, paused: "approval" }]);
      await s.chats.continueChat(id, OWNER, true);
      expect(s.prompts().at(-1)).toBe(GO_ON_PROMPT);
    });
  });

  it("does not leave the agent waiting for a request id Holt has closed before", async () => {
    await withUnattended(async (s) => {
      const id = await unanswered(s);
      s.say(done("t1"), RESULT);
      await s.pass(PAUSED_REST_MS);
      await s.chats.continueChat(id, OWNER, true);
      s.say(use("t2"), ask("r1"));
      expect(pending(s, id)).toEqual([]);
      expect(s.launcher.last.sent("permission_response")).toMatchObject([
        { id: "r1", allow: false },
      ]);
    });
  });
});

describe("the quota", () => {
  it("pauses unattended work below the reserve once its step has ended", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(use("t1"));
      s.quota(76);
      await s.pass(2000);
      await s.pass(2000);
      expect(cancels(s)).toEqual([]);
      s.say(done("t1"));
      expect(cancels(s)).toHaveLength(1);
      expect(s.told).toEqual([{ id, paused: "quota" }]);
      expect(s.notes(id)).toContain("Paused: the subscription is close to its limit");
    });
  });

  it("leaves work alone that is watched, that has enough, or whose reading is old", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.quota(75);
      await s.pass(2000);
      s.say(use("t1"), done("t1"));
      s.quota(99, { ageMs: 31 * MINUTE });
      await s.pass(2000);
      s.say(use("t2"), done("t2"));
      const leave = await s.watch(id);
      s.quota(99);
      await s.pass(2000);
      s.say(use("t3"), done("t3"));
      expect(cancels(s)).toEqual([]);
      leave();
      await s.pass(2000);
      s.say(use("t4"), done("t4"));
      expect(cancels(s)).toHaveLength(1);
    });
  });

  it("takes the pause back when the owner opens the chat before it came", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(use("t1"));
      s.quota(90);
      await s.pass(2000);
      await s.watch(id);
      s.say(done("t1"));
      expect(cancels(s)).toEqual([]);
      expect(s.chats.get(id)?.paused).toBeNull();
    });
  });

  it("pauses nothing when the turn was the last thing to do, and keeps what waits when not", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.quota(90);
      await s.pass(2000);
      s.say(RESULT);
      expect(s.chats.get(id)?.paused).toBeNull();
      expect(s.told).toEqual([]);

      await s.send(id, "one");
      await s.send(id, "two");
      await s.pass(2000);
      s.say(RESULT);
      expect(s.chats.get(id)?.paused?.reason).toBe("quota");
      expect(s.prompts().at(-1)).toBe("one");
      // Its own turn had ended, so nothing is repeated: the message that waited goes out.
      await s.chats.continueChat(id, OWNER, true);
      expect(s.prompts().slice(-2)).toEqual(["one", "two"]);
    });
  });

  it("uses the owner's own number", async () => {
    await withUnattended(async (s) => {
      saveUnattendedSettings(s.h.db, { reserve_percent: 5, alert_hours: 2 });
      await leftAtWork(s);
      s.quota(90);
      await s.pass(2000);
      s.say(use("t1"), done("t1"));
      expect(cancels(s)).toEqual([]);
    });
  });
});

describe("two hours", () => {
  it("tells the owner once, with numbers only, and again after they were back", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(use("t1"), done("t1"), use("t2"), done("t2"));
      await s.pass(2 * HOUR - 1);
      expect(s.told).toEqual([]);
      s.quota(39.5);
      await s.pass(1);
      await s.pass(MINUTE);
      const progress = { minutes: 120, steps: 2, left_percent: 60.5 };
      expect(s.told).toEqual([{ id, progress }]);
      expect(cancels(s)).toEqual([]);
      (await s.watch(id))();
      s.quota(40);
      await s.pass(HOUR);
      expect(s.told).toHaveLength(1);
      s.quota(41);
      await s.pass(HOUR);
      s.quota(41);
      await s.pass(0);
      expect(s.told).toHaveLength(2);
    });
  });

  it("pauses the work where no quota is known, and counts again from Continue", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s, "draft");
      await s.pass(2 * HOUR);
      s.say(use("t1"), done("t1"), RESULT);
      expect(s.told).toEqual([{ id, paused: "time" }]);
      s.work.items = [BUILD];
      await s.chats.continueChat(id, OWNER, true);
      await s.pass(HOUR);
      s.say(use("t2"), done("t2"));
      expect(s.chats.get(id)?.paused).toBeNull();
      await s.pass(HOUR);
      s.say(use("t3"), done("t3"));
      expect(s.chats.get(id)?.paused?.reason).toBe("time");
    });
  });

  it("uses the owner's own number", async () => {
    await withUnattended(async (s) => {
      saveUnattendedSettings(s.h.db, { reserve_percent: 25, alert_hours: 1 });
      await leftAtWork(s);
      s.quota(10);
      await s.pass(HOUR - 1);
      s.quota(10);
      await s.pass(1);
      expect(s.told).toHaveLength(1);
    });
  });

  it("tells of a command that still runs, and of a terminal, and stops neither", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(RESULT);
      s.work.items = [BUILD];
      await s.pass(3 * HOUR);
      await s.pass(HOUR);
      expect(s.told).toMatchObject([{ id, progress: { minutes: 180 } }]);
      expect(s.chats.get(id)?.status).toBe("running");

      s.work.items = [];
      s.addItem("p/q#1", { mode: "pair" });
      const started = await s.chats.start({ key: "p/q#1", provider: "claude" }, OWNER);
      if (!started.ok) throw new Error(started.error);
      const terminal = started.session.id;
      await s.chats.attachViewer(terminal, "tab");
      s.chats.detachViewer(terminal, "tab");
      s.quota(99);
      await s.pass(2 * HOUR);
      expect(s.told.at(-1)).toMatchObject({ id: terminal, progress: { steps: undefined } });
      expect(s.runner.stop).not.toHaveBeenCalled();
    });
  });
});

describe("a paused chat", () => {
  async function paused(s: Setup): Promise<string> {
    const id = await leftAtWork(s);
    s.quota(90);
    await s.pass(2000);
    s.say(use("t1"), done("t1"));
    return id;
  }

  it("gives its memory back, and goes on with Continue in the same chat", async () => {
    await withUnattended(async (s) => {
      const id = await paused(s);
      s.say(RESULT);
      await s.pass(PAUSED_REST_MS - 1);
      expect(s.chats.get(id)?.status).toBe("running");
      await s.pass(1);
      expect(s.chats.get(id)).toMatchObject({
        status: "ended",
        end_reason: "paused",
        paused: { reason: "quota" },
        can_continue: true,
      });
      expect(await s.chats.continueChat(id, OWNER, true)).toMatchObject({
        ok: true,
        session: { status: "running", paused: null },
      });
      expect(s.launcher.processes).toHaveLength(2);
      expect(s.prompts()).toHaveLength(1);
      expect(s.prompts()[0]).toContain(GO_ON_PROMPT);
    });
  });

  it("goes on once for two taps, and does nothing for a tap on a chat that is not paused", async () => {
    await withUnattended(async (s) => {
      const id = await paused(s);
      s.say(RESULT);
      await Promise.all([
        s.chats.continueChat(id, OWNER, true),
        s.chats.continueChat(id, OWNER, true),
      ]);
      await s.chats.continueChat(id, OWNER, true);
      expect(s.prompts().filter((text) => text === GO_ON_PROMPT)).toHaveLength(1);
      expect(s.rows("session.continue")).toHaveLength(1);
    });
  });

  it("goes on with the owner's message instead, also before its turn has ended", async () => {
    await withUnattended(async (s) => {
      const id = await paused(s);
      expect(await s.send(id, "do this first")).toEqual({ ok: true, queued: true });
      expect(s.chats.get(id)?.paused).toBeNull();
      s.say(RESULT);
      expect(s.prompts().slice(1)).toEqual(["do this first"]);
    });
  });

  it("does not wait for ever for a turn that does not end", async () => {
    await withUnattended(async (s) => {
      const id = await paused(s);
      await s.pass(59_000);
      expect(s.chats.get(id)?.status).toBe("running");
      await s.pass(1000);
      expect(s.chats.get(id)).toMatchObject({ status: "ended", paused: { reason: "quota" } });
      await s.chats.continueChat(id, OWNER, true);
      expect(s.prompts()[0]).toContain(GO_ON_PROMPT);
    });
  });

  it("stays paused when the agent does not start", async () => {
    await withUnattended(async (s) => {
      const id = await paused(s);
      s.say(RESULT);
      await s.pass(PAUSED_REST_MS);
      const before = s.chats.get(id)?.paused;
      s.launcher.failStart = "not signed in";
      expect(await s.chats.continueChat(id, OWNER, true)).toMatchObject({ status: 502 });
      expect(s.chats.get(id)).toMatchObject({ status: "ended", paused: before });
      s.launcher.failStart = undefined;
      await s.chats.continueChat(id, OWNER, true);
      expect(s.prompts()[0]).toContain(GO_ON_PROMPT);
    });
  });

  it("is given up by the owner's Stop, running or not, with all that waited", async () => {
    await withUnattended(async (s) => {
      const id = await paused(s);
      s.say(RESULT);
      await s.pass(PAUSED_REST_MS);
      s.h.db
        .prepare("INSERT INTO chat_queue (session_id, text, attachment_ids) VALUES (?, 'x', '[]')")
        .run(id);
      await s.chats.stop(id, OWNER);
      await s.chats.stop(id, OWNER);
      expect(s.chats.get(id)).toMatchObject({ paused: null, end_reason: "stopped" });
      // Once, whatever is pressed twice; the other row is Holt's, when it freed the memory.
      expect(
        s.h.db
          .prepare("SELECT actor FROM audit WHERE action = 'session.stop' ORDER BY id")
          .pluck()
          .all(),
      ).toEqual(["system", OWNER.actor]);
      await s.chats.continueChat(id, OWNER, true);
      expect(s.prompts()).toEqual([]);
    });
  });

  it("is continued through the API with go_on only, and refuses any other field", async () => {
    await withUnattended(async (s) => {
      const id = await paused(s);
      const post = (payload: object) =>
        s.h.request({
          method: "POST",
          url: `/api/sessions/${id}/continue`,
          headers: { origin: ORIGIN, "content-type": "application/json" },
          payload: JSON.stringify(payload),
        });
      expect((await post({ go_on: "yes" })).statusCode).toBe(400);
      expect((await post({ go_on: true, text: "x" })).statusCode).toBe(400);
      expect(s.chats.get(id)?.paused).not.toBeNull();
    });
  });
});

describe("a chat with nothing to do", () => {
  it("gives its memory back after a while, quietly, and the next message starts it again", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(RESULT);
      await s.pass(CHAT_REST_MS - 1);
      expect(s.chats.get(id)?.status).toBe("running");
      await s.pass(1);
      expect(s.launcher.last.stopped).toBe(true);
      expect(s.chats.get(id)).toMatchObject({
        status: "ended",
        end_reason: "idle",
        paused: null,
        can_continue: true,
      });
      expect(s.told).toEqual([]);
      await s.chats.continueChat(id, OWNER);
      await s.send(id, "and now?");
      expect(s.prompts()).toHaveLength(1);
      expect(s.prompts()[0]).toMatch(/and now\?$/);
    });
  });

  it.each([
    ["a turn", (s: Setup) => s.say({ type: "status", state: "working" })],
    [
      "a waiting request",
      (s: Setup) => s.say({ type: "status", state: "working" }, use("t1"), ask("r1")),
    ],
    ["a command it left running", (s: Setup) => void (s.work.items = [BUILD])],
    ["no word on what it left running", (s: Setup) => void (s.work.known = false)],
  ])("does not rest with %s", async (_what, occupy) => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(RESULT);
      occupy(s);
      await s.pass(CHAT_REST_MS);
      await s.pass(CHAT_REST_MS);
      expect(s.chats.get(id)?.status).toBe("running");
      expect(s.launcher.last.stopped).toBe(false);
    });
  });

  it("does not rest while it is watched, nor with a message that waits", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(RESULT);
      const leave = await s.watch(id);
      await s.pass(HOUR);
      expect(s.chats.get(id)?.status).toBe("running");
      leave();
      await s.send(id, "one");
      await s.send(id, "two");
      s.say({ type: "status", state: "idle" });
      expect(s.service.rest(id, 0)).toBeUndefined();
    });
  });

  it("looks again at each chat, and tries again when one could not be ended", async () => {
    await withUnattended(async (s) => {
      const first = await leftAtWork(s);
      s.say(RESULT);
      await s.pass(1000);
      s.addItem("p/q#1", { mode: "draft" });
      const other = await s.chats.start({ key: "p/q#1", provider: "claude", kind: "chat" }, OWNER);
      if (!other.ok) throw new Error(other.error);
      s.say(RESULT);
      const runner = s.launcher.processes[0]!;
      const stop = runner.stop.bind(runner);
      runner.stop = async () => {
        // While the first is being ended, the owner opens the other.
        await s.watch(other.session.id);
        throw new Error("the broker did not answer");
      };
      await s.pass(CHAT_REST_MS);
      expect(s.chats.get(first)?.status).toBe("running");
      expect(await s.send(first, "still there?")).toEqual({ ok: true, queued: false });
      s.launcher.processes[0]!.say(RESULT);
      runner.stop = stop;
      await s.pass(CHAT_REST_MS);
      expect(s.chats.get(first)).toMatchObject({ status: "ended", end_reason: "idle" });
      expect(s.chats.get(other.session.id)?.status).toBe("running");
    });
  });

  it("keeps a message that comes before the end, and starts again for one that comes after", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(RESULT);
      await s.pass(CHAT_REST_MS - 1);
      await s.send(id, "just in time");
      await s.pass(1);
      expect(s.launcher.last.stopped).toBe(false);
      s.say(RESULT);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const runner = s.launcher.last;
      const stop = runner.stop.bind(runner);
      runner.stop = async () => {
        await gate;
        await stop();
      };
      const resting = s.pass(CHAT_REST_MS);
      expect(await s.send(id, "too late")).toMatchObject({ ok: false, status: 409 });
      // The page then continues the chat, which waits for the end and loses nothing.
      const going = s.chats.continueChat(id, OWNER);
      const stopped = s.chats.attachViewer("holt-00000000", "other");
      release();
      await Promise.all([resting, stopped]);
      expect(await going).toMatchObject({ ok: true, session: { status: "running" } });
      expect(await s.send(id, "too late")).toMatchObject({ ok: true });
      expect(s.launcher.processes).toHaveLength(2);
      expect(s.prompts()[0]).toMatch(/too late$/);
    });
  });
});

describe("a place that is needed", () => {
  const start = (s: Setup, key: string) =>
    s.chats.start({ key, provider: "claude", kind: "chat" }, OWNER);

  /** Every place is taken by a chat nobody watches; each had its last turn a minute after the other. */
  async function full(s: Setup): Promise<string[]> {
    const ids: string[] = [];
    for (const key of ["a/a#1", "b/b#1", "c/c#1", "d/d#1"]) s.addItem(key, { mode: "draft" });
    for (const key of ["a/a#1", "b/b#1", "c/c#1"]) {
      const started = await start(s, key);
      if (!started.ok) throw new Error(started.error);
      ids.push(started.session.id);
    }
    // The first one answered last: it has been idle for the shortest time.
    for (const at of [1, 2, 0]) {
      s.launcher.processes[at]!.say({ type: "status", state: "working" });
      s.launcher.processes[at]!.say(RESULT);
      s.launcher.processes[at]!.say({ type: "status", state: "idle" });
      await s.pass(MINUTE);
    }
    return ids;
  }
  const states = (s: Setup, ids: string[]) => ids.map((id) => s.chats.get(id)?.status);

  it("is given up by the chat that has been idle longest, which can go on later", async () => {
    await withUnattended(async (s) => {
      const ids = await full(s);
      expect(await start(s, "d/d#1")).toMatchObject({ ok: true });
      expect(states(s, ids)).toEqual(["running", "ended", "running"]);
      expect(s.chats.get(ids[1]!)).toMatchObject({ end_reason: "idle", can_continue: true });
      // Continue finds a place the same way: the next one rests.
      expect(await s.chats.continueChat(ids[1]!, OWNER)).toMatchObject({ ok: true });
      expect(states(s, ids)).toEqual(["running", "running", "ended"]);
    });
  });

  it("is not taken for a pick that has its chat already", async () => {
    await withUnattended(async (s) => {
      const ids = await full(s);
      expect(await start(s, "a/a#1")).toMatchObject({ ok: false, status: 409 });
      expect(states(s, ids)).toEqual(["running", "running", "running"]);
    });
  });

  it("is not taken from a chat where that could lose something, and the refusal names them", async () => {
    await withUnattended(async (s) => {
      const ids = await full(s);
      const [working, asking, watched] = [0, 1, 2];
      s.launcher.processes[working]!.say({ type: "status", state: "working" });
      s.launcher.processes[asking]!.say(use("t1"));
      s.launcher.processes[asking]!.say(ask("r1"));
      s.launcher.processes[asking]!.say({ type: "status", state: "waiting" });
      const leave = await s.watch(ids[watched]!);
      const refused = await start(s, "d/d#1");
      expect(refused).toMatchObject({ ok: false, status: 429 });
      const blockers = refused.ok ? [] : refused.blockers!;
      expect(new Map(blockers.map((one) => [one.id, one.agent_state]))).toEqual(
        new Map([
          [ids[working], "working"],
          [ids[asking], "waiting"],
          [ids[watched], "idle"],
        ]),
      );
      expect(states(s, ids)).toEqual(["running", "running", "running"]);

      leave();
      await s.send(ids[watched]!, "one");
      await s.send(ids[watched]!, "two");
      s.launcher.processes[watched]!.say({ type: "status", state: "idle" });
      expect(await start(s, "d/d#1")).toMatchObject({ ok: false, status: 429 });
      expect(states(s, ids)).toEqual(["running", "running", "running"]);
    });
  });

  it.each([
    ["a command still runs", (s: Setup) => void (s.work.items = [BUILD])],
    ["Holt cannot tell what still runs", (s: Setup) => void (s.work.known = false)],
    [
      "a turn has only just ended",
      (s: Setup) => {
        for (const process of s.launcher.processes) {
          process.say({ type: "status", state: "working" });
          process.say({ type: "status", state: "idle" });
        }
      },
    ],
    [
      "the work is paused",
      (s: Setup) =>
        void s.h.db
          .prepare("UPDATE agent_sessions SET paused_reason = 'time', paused_at = ''")
          .run(),
    ],
  ])("is not taken while %s", async (_why, occupy) => {
    await withUnattended(async (s) => {
      const ids = await full(s);
      occupy(s);
      expect(await start(s, "d/d#1")).toMatchObject({ ok: false, status: 429 });
      expect(states(s, ids)).toEqual(["running", "running", "running"]);
    });
  });
});

describe("a restart of Holt", () => {
  it("pauses a chat it cut in a turn, runs nothing, and goes on with Continue", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(use("t1"));
      await s.send(id, "one more thing");
      await s.reboot();
      expect(s.chats.get(id)).toMatchObject({
        status: "ended",
        end_reason: "lost",
        paused: { reason: "restart" },
        can_continue: true,
      });
      expect(s.told).toEqual([{ id, paused: "restart" }]);
      expect(s.launcher.processes).toHaveLength(1);
      await s.chats.continueChat(id, OWNER, true);
      expect(s.prompts()).toHaveLength(1);
      expect(s.prompts()[0]).toContain(GO_ON_PROMPT);
      s.say(RESULT);
      expect(s.prompts().at(-1)).toBe("one more thing");
      s.say(RESULT);
      await s.reboot();
      expect(s.chats.get(id)).toMatchObject({ end_reason: "idle", paused: null });
    });
  });

  it("says nothing of a chat that had nothing to do", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(RESULT);
      await s.reboot();
      expect(s.chats.get(id)).toMatchObject({ end_reason: "idle", paused: null });
      expect(s.told).toEqual([]);
    });
  });

  it("keeps a pause and its reason, also one whose turn had not ended yet", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.quota(90);
      await s.pass(2000);
      s.say(use("t1"), done("t1"));
      await s.reboot();
      expect(s.chats.get(id)).toMatchObject({ end_reason: "paused", paused: { reason: "quota" } });
      expect(s.told).toHaveLength(1);
      await s.chats.continueChat(id, OWNER, true);
      expect(s.prompts()[0]).toContain(GO_ON_PROMPT);
    });
  });

  it("closes a request that waited: it is asked again and nothing answers the old one", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      s.say(use("t1"), ask("r1"));
      const [old] = pending(s, id);
      await s.reboot();
      expect(s.approvals.decide(old!.id, { decision: "approve" }, DECIDER)).toMatchObject({
        status: 410,
      });
      await s.chats.continueChat(id, OWNER, true);
      s.say(use("t2"), ask("r2"));
      expect(pending(s, id).map((one) => one.id)).not.toContain(old!.id);
      expect(pending(s, id)).toHaveLength(1);
    });
  });

  it("does not take what a runner says while Holt stops for the end of its turn", async () => {
    await withUnattended(async (s) => {
      const id = await leftAtWork(s);
      const runner = s.launcher.last;
      const stop = runner.stop.bind(runner);
      runner.stop = async () => {
        runner.say({ type: "status", state: "idle" });
        runner.say(RESULT);
        await stop();
      };
      await s.reboot();
      expect(s.chats.get(id)?.paused?.reason).toBe("restart");
    });
  });
});

it("keeps the owner's two numbers", async () => {
  await withUnattended(async (s) => {
    expect(unattendedSettings(s.h.db)).toEqual({ reserve_percent: 25, alert_hours: 2 });
    saveUnattendedSettings(s.h.db, { reserve_percent: 0, alert_hours: 24 });
    saveUnattendedSettings(s.h.db, { reserve_percent: 40, alert_hours: 3 });
    expect(unattendedSettings(s.h.db)).toEqual({ reserve_percent: 40, alert_hours: 3 });
  });
});
