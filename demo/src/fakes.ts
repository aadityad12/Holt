/**
 * What stands in for everything that would leave this machine or start a process: agentctl
 * and sudo, tmux, GitHub, ntfy, the usage reader, the scout's text checker, ownerctl and the
 * LaTeX compiler. Each answers from the seed or says that the demo does not do it.
 */
import type {
  ChangeDetail,
  ChangeFile,
  ChangesScope,
  IssueResponse,
  FileContent,
  SaveFileResponse,
  WorkspaceStatus,
} from "@holt/shared";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";
import { latexText } from "../../server/src/applier/latex/text.js";
import type { LatexCompiler, LatexResult } from "../../server/src/applier/latex/compiler.js";
import { renderApplierPdf } from "../../server/src/applier/pdf.js";
import type { ArenaRunner } from "../../server/src/arena/runner.js";
import type { WorkSpawn, WorkStopFn } from "../../server/src/chat/work.js";
import type { FetchLike } from "../../server/src/credentials.js";
import type { IdentityCheck } from "../../server/src/identity/identity.js";
import { PublicFetchError, type PublicFetch } from "../../server/src/public-fetch.js";
import type { ClonePreview, CloneInspector } from "../../server/src/publish/inspect.js";
import type { OwnerctlRunner } from "../../server/src/publish/runner.js";
import type { PublishServiceOptions } from "../../server/src/publish/service.js";
import type { AvailabilityService } from "../../server/src/scout/availability.js";
import { GithubProblem, type PullSource } from "../../server/src/scout/pulls/reader.js";
import type { SessionRunner } from "../../server/src/sessions/runner.js";
import type { PtyFactory } from "../../server/src/terminal/pty.js";
import type { UsageReader } from "../../server/src/usage/ingest.js";
import type { FileEditor } from "../../server/src/workspaces/editor.js";
import type { AgentctlRunner } from "../../server/src/workspaces/agentctl.js";
import type { Clock } from "./clock.js";
import { LOOPBACK } from "./listener.js";
import type { SeedPick, SeedPull } from "./seed.js";

/** What every refused outside call says, so the screens show it. */
export const NOTHING_SENT =
  "Demo: nothing was sent. This copy of Holt is not connected to anything.";

/** Every caller is the owner: only this machine can reach the demo's listener. */
export const demoIdentity: IdentityCheck = {
  check: async () => ({ ok: true, peer: LOOPBACK }),
};

/** GitHub and ntfy. Nothing leaves the machine. */
export const refuseFetch: FetchLike = async () => {
  throw new Error(NOTHING_SENT);
};

/** A job posting's page: no link is opened, so its role waits for the text to be pasted. */
export const refusePage: PublicFetch = async () => {
  throw new PublicFetchError("unreachable");
};

/** Arena without agents: a run takes a few seconds, passes, and says that it is made up. */
export const demoArenaRunner: ArenaRunner = {
  unavailable: () => null,
  notReady: async () => null,
  async run({ task, onPhase }, signal) {
    const startedAt = new Date().toISOString();
    const say = "Demo: no agent runs here, so this result is made up.";
    let isStopped = false;
    try {
      onPhase?.("working");
      await sleep(4_000, undefined, { signal });
      onPhase?.("checking");
      await sleep(1_500, undefined, { signal });
    } catch {
      isStopped = true;
    }
    return {
      outcome: isStopped ? "failed" : "finished",
      failure: isStopped ? "aborted" : null,
      startedAt,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - Date.parse(startedAt),
      questions: 0,
      refusals: 0,
      stops: 0,
      check:
        isStopped || !task.manifest.check_command
          ? null
          : { passed: true, exitCode: 0, casesPassed: task.manifest.cases ?? 0 },
      changes: { files: 0, added: 0, removed: 0 },
      evidence: {
        diff: "",
        diff_cut: false,
        answer: say,
        steps: [{ at: 0, kind: "text", text: say }],
        steps_cut: false,
        cases: [],
        check_output: "",
        check_output_cut: false,
        error: null,
      },
    };
  },
};

/** tmux, which the demo never starts: there are no terminal sessions. */
export const demoSessionRunner: SessionRunner = {
  start: async () => {
    throw new Error("Demo: terminal sessions do not run here. Chats do.");
  },
  stop: async () => undefined,
  list: async () => [],
  status: async (id) => ({ name: id, state: "missing", exit_code: null }),
  capture: async () => "",
  exportTranscript: async () => null,
  deleteTranscript: async () => undefined,
};

export const refusePty: PtyFactory = {
  spawn: async () => {
    throw new Error("Demo: there is no terminal here.");
  },
};

const HEAD = "4f9c2d17e8a3b6051c9de2f7a8b4c3d2e1f0a9b8";

/** A clone with a fix branch on it, as `agentctl workspace-status` reports one. */
export function cloneStatus(repo: string): WorkspaceStatus & { dirty_paths: string[] } {
  return {
    exists: true,
    dir_name: repo.replace("/", "__"),
    origin_url: `https://github.com/${repo}`,
    branch: "main",
    dirty: false,
    unpushed_branches: [],
    head: HEAD,
    branch_heads: { main: HEAD },
    porcelain_sha256: "0".repeat(64),
    default_branch: "main",
    size_kb: 4812,
    dirty_paths: [],
  };
}

/** The clones and folders: every one is there and clean, and nothing is ever cloned. */
export function createDemoAgentctl(
  onReview: (copyId: string, key: string) => void,
): AgentctlRunner {
  const copies = new Map<string, string>();
  return {
    deleteScratch: async () => "deleted",
    deleteAttachments: async () => "deleted",
    putAttachment: async () => "stored",
    getAttachment: async () => undefined,
    clone: async () => "exists",
    cloneCopy: async (repo, copyId, pull) => {
      copies.set(copyId, repo);
      if (pull !== undefined) onReview(copyId, `${repo}#${pull.number}`);
      return "exists";
    },
    createFolder: async () => undefined,
    removeFolder: async (target) => {
      copies.delete(target);
      return "deleted";
    },
    workspaceStatus: async (target) => {
      const repo = copies.get(target);
      if (repo !== undefined) return { ...cloneStatus(repo), dir_name: target };
      return cloneStatus(target.includes("/") ? target : `local/${target}`);
    },
    switchDefault: async () => undefined,
  };
}

export const emptyUsageReader: UsageReader = {
  readUsage: async () => ({
    records: [],
    cursor: "",
    skipped_unparsed: 0,
    skipped_unknown_shape: 0,
  }),
};

/** One file of the Changes view, as the seed has it. */
export interface SeedChange {
  path: string;
  status: ChangeFile["status"];
  /** The unified diff of the file. */
  patch: string;
  /** The whole file after the change. */
  text: string;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function counts(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

/** What a pull request changes, for the chat that reviews it. Of each file only what it shows. */
export const changesOfPull = ({ file }: SeedPull): SeedChange[] =>
  file.map(({ path, patch }) => ({
    path,
    patch,
    status: patch.trimStart().startsWith("@@ -0,0") ? "A" : "M",
    text: patch
      .trim()
      .split("\n")
      .filter((line) => !/^(?:@@|-)/.test(line))
      .map((line) => line.slice(1))
      .join("\n"),
  }));

/** `agentctl changes`, from the seed's diffs of each folder. */
export function demoChangesInspector(changesOf: (dir: string) => readonly SeedChange[]) {
  return async (
    dir: string,
    _scope: ChangesScope,
    selection?: { id: string; view: "diff" | "whole" },
  ) => {
    const files = changesOf(dir);
    if (files.length === 0) return { state: "ok" as const, files: [] };
    if (selection === undefined) {
      return {
        state: "ok" as const,
        files: files.map((file): ChangeFile => ({
          id: sha256(`${dir}\0${file.path}`),
          version: sha256(file.patch),
          path: file.path,
          old_path: null,
          status: file.status,
          ...counts(file.patch),
          binary: false,
          link: false,
          submodule: false,
        })),
      };
    }
    const file = files.find((entry) => sha256(`${dir}\0${entry.path}`) === selection.id);
    if (file === undefined) return { state: "file_missing" as const };
    const detail: ChangeDetail = {
      state: "ok",
      version: sha256(file.patch),
      patch: file.patch,
      text: selection.view === "whole" ? file.text : null,
    };
    return detail;
  };
}

/**
 * The clones' files for the editor: what a chat changed as it is now, and the seed's few others
 * of the repository. A save is kept in memory until the demo stops.
 */
export function demoFileEditor(
  changesOf: (dir: string) => readonly SeedChange[],
  others: readonly { repo: string; path: string; text: string }[],
): FileEditor {
  const saved = new Map<string, string>();
  const textOf = (dir: string, path: string): string | undefined =>
    saved.get(`${dir}\0${path}`) ??
    changesOf(dir)
      .find((change) => change.path === path && change.status !== "D")
      ?.text.trimStart() ??
    others.find((file) => file.path === path && sameRepo(dir, file.repo))?.text;
  const sameRepo = (dir: string, repo: string) => dir.includes(repo.replace("/", "__"));
  const read = async (dir: string, path: string): Promise<FileContent> => {
    const text = textOf(dir, path);
    return text === undefined
      ? { state: "missing" }
      : { state: "ok", version: sha256(text), text, read_only: null };
  };
  return {
    read,
    list: async (dir) => ({
      state: "ok",
      paths: [
        ...new Set([
          ...changesOf(dir).map((change) => change.path),
          ...others.filter((file) => sameRepo(dir, file.repo)).map((file) => file.path),
        ]),
      ].sort(),
      cut: false,
    }),
    save: async (dir, path, version, text): Promise<SaveFileResponse> => {
      const before = await read(dir, path);
      if (before.state !== "ok") return before;
      if (before.version !== version) return { state: "conflict" };
      saved.set(`${dir}\0${path}`, text);
      return { state: "saved", version: sha256(text) };
    },
  };
}

/** `agentctl publish-preview`: the seed's commits on a fix branch, not pushed yet. */
export function demoCloneInspector(
  previewOf: (dir: string) => Omit<ClonePreview, "head"> | undefined,
): CloneInspector {
  return {
    preview: async (dir) => {
      const preview = previewOf(dir);
      if (preview === undefined) throw new Error("Demo: this folder has no fix branch.");
      return { ...preview, head: HEAD };
    },
    record: async () => undefined,
  };
}

/** `ownerctl publish`: it says no, so Publish shows that nothing was sent. */
export const demoOwnerctl: OwnerctlRunner = async () =>
  JSON.stringify({ ok: false, reason: NOTHING_SENT, pushed: false, problems: [], findings: [] });

/** The scout's checker and the git-trap audit: a clean clone and fine text. */
export const demoPublishChecks: Pick<PublishServiceOptions, "auditClone" | "checkText"> = {
  auditClone: async () =>
    ({ findings: [] }) as unknown as Awaited<
      ReturnType<NonNullable<PublishServiceOptions["auditClone"]>>
    >,
  checkText: async () => ({ ok: true, problems: [] }),
};

/** Whether a pick's issue is still free, as the seed says. */
export function demoAvailability(
  stateOf: (key: string) => { state: "free" | "maybe" | "taken"; reason: string } | undefined,
  checkedAt: string,
): AvailabilityService {
  return {
    check: async (keys) =>
      keys.map((key) => ({
        key,
        ...(stateOf(key) ?? { state: "free" as const, reason: "Open, and nobody is on it." }),
        url: null,
        checked_at: checkedAt,
      })),
    note: () => undefined,
  };
}

function person(login: string) {
  return { login, avatar: crc32(login) + 1 };
}

function pngChunk(type: string, data: Buffer) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

/** Draw a mirrored five-square pattern with a border, without contacting GitHub. */
export const demoImageFetch: FetchLike = async (url) => {
  const match = /^https:\/\/avatars\.githubusercontent\.com\/u\/(\d+)\?s=80&v=4$/.exec(url);
  if (!match) return new Response(null, { status: 404 });
  const id = Number(match[1]);
  const ink = [0x24739c, 0x8447ad, 0xb05236, 0x308369, 0x4659ac][id % 5]!;
  const header = Buffer.alloc(13);
  const size = 70;
  const stride = 1 + 3 * size;
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y++) {
    const row = Math.floor(y / 10) - 1;
    for (let x = 0; x < size; x++) {
      const column = Math.floor(Math.min(x, size - 1 - x) / 10) - 1;
      const inside = row >= 0 && row < 5 && column >= 0;
      const filled = inside && (id & (1 << (row * 3 + column))) !== 0;
      rows.writeUIntBE(filled ? ink : 0xeff2f5, stride * y + 1 + 3 * x, 3);
    }
  }
  const png = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return new Response(png);
};

/** What GitHub says of the followed pull requests, as the seed has them. */
/** What GitHub answers when a pull request is asked for as an issue. */
const pullAsIssue = (pull: SeedPull, clock: Clock): IssueResponse => ({
  key: pull.key,
  is_pull: true,
  url: `https://github.com/${pull.key.replace("#", "/pull/")}`,
  title: pull.title,
  state: pull.merged === undefined ? "open" : "closed",
  closed_as: null,
  updated_at: clock.iso(pull.merged ?? pull.committed),
  assignees: [],
  labels: pull.labels,
  messages: [],
  messages_cut: false,
  read_at: new Date().toISOString(),
});

export function demoPullReader(
  pulls: readonly SeedPull[],
  owner: string,
  clock: Clock,
  picks: readonly SeedPick[] = [],
): PullSource {
  const found = (key: string): SeedPull => {
    const pull = pulls.find((entry) => entry.key.toLowerCase() === key.toLowerCase());
    if (pull === undefined) throw new GithubProblem("missing", NOTHING_SENT);
    return pull;
  };
  return {
    read: async (key) => {
      const pull = found(key);
      const author = pull.by ?? owner;
      const [repo, number] = pull.key.split("#") as [string, string];
      const url = `https://github.com/${repo}/pull/${number}`;
      const threads = new Map<string, string>();
      return {
        // Nothing changes there, so what is shown is never old.
        get readAt() {
          return new Date().toISOString();
        },
        title: pull.title,
        state: pull.merged === undefined ? "open" : "merged",
        finishedAt: pull.merged === undefined ? null : clock.iso(pull.merged),
        author,
        draft: false,
        conflict: false,
        head: { ref: pull.branch, sha: "e".repeat(40), repo: `${author}/${repo.split("/")[1]}` },
        base: { ref: "main", sha: "b".repeat(40) },
        about: {
          description: {
            id: "description",
            kind: "comment",
            by: author,
            who: author === owner ? "you" : "person",
            avatar: person(author).avatar,
            role: "contributor",
            reactions: pull.reactions,
            at: clock.iso(pull.opened ?? pull.committed),
            body: pull.description.trim(),
            cut: false,
            url,
            verdict: null,
            code: null,
          },
          updated_at: clock.iso(pull.merged ?? pull.message.at(-1)?.at ?? pull.committed),
          draft: false,
          base: "main",
          head: `${author}:${pull.branch}`,
          labels: pull.labels,
          reviewers: Object.entries(pull.reviewers).map(([login, state]) => ({
            ...person(login),
            state,
          })),
          checks: [
            ...pull.failing.map(({ name }) => ({
              name,
              state: "failed" as const,
              url: `${url}/checks`,
            })),
            ...pull.passed.map((name) => ({
              name,
              state: "passed" as const,
              url: `${url}/checks`,
            })),
          ],
          commits: 1,
          changed_files: pull.file.length,
          added: pull.file.reduce((sum, file) => sum + file.added, 0),
          removed: pull.file.reduce((sum, file) => sum + file.removed, 0),
        },
        messages: pull.message.map((message, index) => {
          const { path, line } = message;
          const place = `${path}:${line}`;
          const id = `${path === undefined ? "comment" : "line"}-${index + 1}`;
          if (path !== undefined && !threads.has(place)) threads.set(place, id);
          return {
            id,
            kind:
              path !== undefined ? "line" : message.verdict === undefined ? "comment" : "review",
            by: message.by,
            avatar: person(message.by).avatar,
            role: message.role,
            reactions: message.reactions,
            who: message.bot ? "bot" : "person",
            at: clock.iso(message.at),
            body: message.body.trim(),
            cut: false,
            url: `${url}#${id}`,
            verdict: message.verdict ?? null,
            code:
              path === undefined
                ? null
                : {
                    path,
                    line: line ?? null,
                    side: "new",
                    hunk: "",
                    thread: threads.get(place)!,
                    state: message.state,
                  },
          };
        }),
        messagesCut: false,
        failed: pull.failing.map((check) => ({ ...check, url: `${url}/checks`, run: null })),
        running: 0,
        committedAt: clock.iso(pull.committed),
      };
    },
    files: async (key) => ({
      files: found(key).file.map((file) => ({ ...file, old_path: null })),
      cut: false,
    }),
    issue: async (key) => {
      const pull = pulls.find((entry) => entry.key.toLowerCase() === key.toLowerCase());
      if (pull !== undefined) return pullAsIssue(pull, clock);
      const pick = picks.find((entry) => entry.key.toLowerCase() === key.toLowerCase());
      if (pick?.issue === undefined) throw new GithubProblem("missing", NOTHING_SENT);
      const url = `https://github.com/${key.replace("#", "/issues/")}`;
      return {
        key,
        is_pull: false,
        url,
        title: pick.issue.title,
        state: "open",
        closed_as: null,
        updated_at: clock.iso(pick.issue.message.at(-1)!.at),
        assignees: pick.issue.assignees.map(person),
        labels: pick.issue.labels,
        messages: pick.issue.message.map((message, index) => ({
          id: index === 0 ? "issue" : `comment-${index}`,
          kind: "comment" as const,
          by: message.by,
          avatar: person(message.by).avatar,
          role: message.role,
          reactions: message.reactions,
          who: "person" as const,
          at: clock.iso(message.at),
          body: message.body.trim(),
          cut: false,
          url,
          verdict: null,
          code: null,
        })),
        messages_cut: false,
        read_at: new Date().toISOString(),
      };
    },
    forget: () => undefined,
    close: () => undefined,
  };
}

/**
 * LaTeX without TeX: the document's text, set as a plain PDF. The real compiler runs in its
 * own sandbox, which a demo does not have.
 */
export const demoLatex: LatexCompiler = {
  async compile(source, options = {}): Promise<LatexResult> {
    options.signal?.throwIfAborted();
    const title = /\\begin\{letter\}|Dear /.test(source) ? "Cover letter" : "Resume";
    const text = latexText(source)
      .split("\n")
      .map((line) => line.trim())
      .join("\n");
    const pdf = await renderApplierPdf(text, title);
    return { ok: true, pdf, pages: 1, synctex: null };
  },
};

export interface DemoWorkEntry {
  id: string;
  started: number;
  command: string;
  line: string | null;
}

export interface DemoChatWork {
  chatWork: { spawn: WorkSpawn; stop: WorkStopFn };
  /** Replaces what the relay reports as running and waits for ChatWork to read it. */
  set(entries: Record<string, readonly DemoWorkEntry[]>): Promise<void>;
}

const flushStream = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Scripted `agentctl chat-work` relay and Stop. Starts with an empty snapshot so ChatWork marks
 * the relay live; Stop removes an entry and pushes again so Holt writes its real ended note
 * without signalling any real process.
 */
export function demoChatWork(): DemoChatWork {
  let chats: Record<string, DemoWorkEntry[]> = {};
  let relay:
    (EventEmitter & { stdout: PassThrough; stdin: PassThrough; kill(): boolean }) | undefined;
  const push = () => {
    relay?.stdout.write(`${JSON.stringify({ type: "work", chats })}\n`);
  };
  return {
    chatWork: {
      spawn: () => {
        const fake = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stdin: new PassThrough(),
          kill: () => true,
        });
        relay = fake;
        queueMicrotask(push);
        return fake as unknown as ChildProcess;
      },
      stop: async (sessionId, workId) => {
        const list = chats[sessionId];
        if (list === undefined) return "gone";
        const next = list.filter((entry) => entry.id !== workId);
        if (next.length === list.length) return "gone";
        chats = { ...chats };
        if (next.length === 0) delete chats[sessionId];
        else chats[sessionId] = next;
        push();
        await flushStream();
        return "stopped";
      },
    },
    async set(entries) {
      chats = Object.fromEntries(Object.entries(entries).map(([id, list]) => [id, [...list]]));
      push();
      await flushStream();
    },
  };
}
