/**
 * Reads the seed files in demo/seed. They are TOML, so they can be read and edited by hand;
 * each one is checked here, and a mistake names the file and the field.
 */
import {
  ARENA_TASK_KINDS,
  ARENA_TASK_TIERS,
  arenaRunEvidenceSchema,
  githubLabelSchema,
  githubReactionSchema,
  pullAboutSchema,
  pullMessageSchema,
} from "@holt/shared";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { z } from "zod";
import { offsetMs } from "./clock.js";

export const SEED_DIR = fileURLToPath(new URL("../seed", import.meta.url));

/** A time relative to the start, such as "2d 3h" (see clock.ts). */
const when = z.string().refine(
  (text) => {
    try {
      offsetMs(text);
      return true;
    } catch {
      return false;
    }
  },
  { error: 'must be a relative time such as "2d 3h", "45m" or "in 4h"' },
);

const step = z.union([
  z.strictObject({ say: z.string() }),
  z.strictObject({ think: z.string() }),
  z.strictObject({
    tool: z.string(),
    input: z.string(),
    output: z.string().optional(),
    ok: z.boolean().optional(),
    diff: z.string().optional(),
  }),
  z.strictObject({
    ask: z.string(),
    input: z.string(),
    command: z.string().optional(),
    file_path: z.string().optional(),
    diff: z.string().optional(),
  }),
  z.strictObject({ busy: z.literal(true) }),
  z.strictObject({ fail: z.string() }),
]);

const turn = z.strictObject({ user: z.string(), steps: z.array(step) });

const change = z.strictObject({
  path: z.string(),
  status: z.enum(["A", "D", "M", "R", "T", "C"]).default("M"),
  patch: z.string(),
  text: z.string(),
});

const chat = z.strictObject({
  title: z.string().min(1).max(120),
  /** The project, by name. Without it, a chat in a private folder. */
  project: z.string().optional(),
  /** The Scout pick it works on, as `owner/repo#number`. */
  pick: z.string().optional(),
  provider: z.enum(["claude", "codex", "gemini"]).default("claude"),
  model: z.string(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  permission: z.enum(["read", "edit", "full"]).default("edit"),
  /**
   * `live` chats are started when the demo starts and are played by the scripted runner.
   * The others ended earlier: `finished` cleanly, `failed` with an error, `stopped` by the owner, or
   * `paused` by Holt, because nobody answered a request for approval.
   */
  state: z.enum(["live", "finished", "failed", "stopped", "paused"]),
  started: when.default("now"),
  ended: when.optional(),
  turns: z.array(turn).min(1),
  /** What the Changes view shows for this chat's folder. */
  changes: z.array(change).default([]),
  /** Commands this live chat left running after its turn ended. */
  running: z
    .array(
      z.strictObject({
        command: z.string().min(1),
        started: when,
        line: z.string().optional(),
      }),
    )
    .default([]),
  /** The fix branch Publish finds in the folder, with the changes as its diff. */
  publish: z.strictObject({ branch: z.string(), commits: z.array(z.string()).min(1) }).optional(),
});

const reply = z.strictObject({
  /** Words of the visitor's message that pick this answer. Empty: the answer to anything. */
  match: z.array(z.string()).default([]),
  steps: z.array(step).min(1),
});

const holtFile = z.strictObject({
  owner: z.strictObject({
    name: z.string(),
    login: z.string(),
    unix_user: z.string(),
    device: z.string(),
  }),
  scout: z.strictObject({ data_repo: z.string(), data_branch: z.string(), tool_repo: z.string() }),
  providers: z.record(z.string(), z.record(z.string(), z.unknown())),
  notes: z.strictObject({ about: z.string(), work: z.string() }),
});

const projectsFile = z.strictObject({
  project: z.array(
    z.strictObject({
      name: z.string(),
      repo: z.string().optional(),
      created: when,
      notes: z.string().optional(),
    }),
  ),
});

const chatsFile = z.strictObject({ chat: z.array(chat), reply: z.array(reply).min(1) });

const githubMessage = z.strictObject({
  by: z.string(),
  at: when,
  body: z.string(),
  role: pullMessageSchema.shape.role.default(null),
  reactions: z.array(githubReactionSchema).default([]),
});

const pick = z.looseObject({
  key: z.string(),
  slug: z.string(),
  availability: z
    .strictObject({ state: z.enum(["free", "maybe", "taken"]), reason: z.string() })
    .optional(),
  issue: z
    .strictObject({
      title: z.string(),
      labels: z.array(githubLabelSchema).default([]),
      assignees: z.array(z.string()).default([]),
      message: z.array(githubMessage).min(1),
    })
    .optional(),
  files: z
    .strictObject({
      pr: z.record(z.string(), z.unknown()).optional(),
      patch: z.string().optional(),
      post: z.string().optional(),
    })
    .optional(),
});

/** Files of a clone that nobody changed, for the editor to show. */
const filesFile = z.strictObject({
  file: z.array(z.strictObject({ repo: z.string(), path: z.string(), text: z.string() })),
});

const picksFile = z.strictObject({
  dashboard: z.record(z.string(), z.unknown()),
  group: z.array(z.strictObject({ id: z.string(), label: z.string(), items: z.array(pick) })),
});

const applierFile = z.strictObject({
  profile: z.strictObject({
    work_authorization: z.string(),
    degree: z.string(),
    graduation: z.string(),
    files: z.array(
      z.strictObject({
        name: z.string(),
        use: z.enum(["about", "instructions"]),
        text: z.string(),
      }),
    ),
  }),
  role: z.array(
    z.strictObject({
      company: z.string(),
      role: z.string(),
      link: z.string().nullable().default(null),
      added: when,
      source: z.string().default(""),
      location: z.string().default(""),
      deadline: when.optional(),
      prepare: z.boolean().default(false),
      stage: z.enum([
        "queued",
        "ready",
        "applied",
        "assessment",
        "interview",
        "offer",
        "rejected",
        "withdrawn",
        "dealbreaker",
      ]),
      sent: when.optional(),
      posting: z.string(),
    }),
  ),
});

const requirement = z.strictObject({
  text: z.string(),
  kind: z.enum(["must", "nice"]),
  mark: z.enum(["met", "partly", "missing"]),
  proof: z.string(),
});

const documentsFile = z.strictObject({
  check: z.strictObject({ dealbreaker_words: z.array(z.string()) }),
  fit: z.array(z.strictObject({ company: z.string(), requirements: z.array(requirement) })),
  draft: z.strictObject({
    resume: z.string(),
    cover_letter: z.string(),
    choices: z.array(
      z.strictObject({ document: z.string(), item: z.string(), reason: z.string() }),
    ),
  }),
  inbox: z.array(
    z.strictObject({
      match: z.array(z.string()),
      title: z.string(),
      summary: z.string(),
      action: z.enum(["chat", "idea", "apply", "paper", "skill"]),
    }),
  ),
});

const inboxFile = z.strictObject({
  item: z.array(
    z.strictObject({
      text: z.string(),
      url: z.string().optional(),
      note: z.string().default(""),
      status: z.enum(["new", "kept", "done", "archived"]),
      added: when,
    }),
  ),
});

const arenaFile = z.strictObject({
  setup: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      tool: z.string(),
      model: z.string(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
      provider_account: z.string(),
      tokens: z.number().positive(),
      limit_5h: z.number().positive().optional(),
    }),
  ),
  own_task: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      summary: z.string(),
      repo: z.string(),
      kind: z.enum(ARENA_TASK_KINDS),
      tier: z.enum(ARENA_TASK_TIERS),
      minutes: z.number().positive(),
      instructions: z.string(),
    }),
  ),
  match: z.array(
    z.strictObject({
      task: z.string(),
      started: when,
      runs: z.array(
        z.strictObject({
          setup: z.string(),
          minutes: z.number().positive().optional(),
          end: z
            .enum(["passed", "failed", "timed_out", "finished", "running", "queued"])
            .or(z.strictObject({ broken: z.string() })),
          missed: z.number().int().positive().default(1),
          evidence: z.string().optional(),
        }),
      ),
    }),
  ),
});

const arenaEvidenceFile = z.strictObject({
  run: z.array(
    z.strictObject({
      id: z.string(),
      diff: z.string(),
      answer: z.string(),
      steps: arenaRunEvidenceSchema.shape.steps,
      cases: z.array(z.string()).default([]),
      failed: z.array(z.string()).default([]),
    }),
  ),
});

const usageFile = z.strictObject({
  days: z.number().int().min(1).max(60),
  model: z.array(
    z.strictObject({
      provider: z.enum(["claude", "codex", "gemini"]),
      model: z.string(),
      input: z.number().int().nonnegative(),
      output: z.number().int().nonnegative(),
      cache_read: z.number().int().nonnegative().default(0),
      cache_write: z.number().int().nonnegative().default(0),
      reasoning: z.number().int().nonnegative().default(0),
      weekdays: z.array(z.number().int().min(0).max(6)),
      device: z.string().optional(),
    }),
  ),
  plan: z.array(
    z.strictObject({
      provider: z.enum(["claude", "codex", "gemini"]),
      name: z.string(),
      price_usd: z.number().nonnegative(),
      since: when,
    }),
  ),
  limit: z.array(
    z.strictObject({
      provider: z.enum(["claude", "codex", "gemini"]),
      window: z.enum(["5h", "7d"]),
      used_percent: z.number().min(0).max(100),
      seen: when,
      resets: when,
    }),
  ),
});

const historyFile = z.strictObject({
  entry: z.array(
    z.strictObject({
      pick: z.string().optional(),
      title: z.string().optional(),
      provider: z.string(),
      started: when,
      ended: when,
      outcome: z.string(),
      tests: z.enum(["passed", "failed", "not_run", "unknown"]),
    }),
  ),
});

const pullsFile = z.strictObject({
  pull: z.array(
    z.strictObject({
      key: z.string(),
      title: z.string(),
      branch: z.string(),
      /** Who opened it, when that is not the owner. Scout does not follow it then. */
      by: z.string().optional(),
      /** When it was opened, if not with its newest commit. */
      opened: when.optional(),
      committed: when,
      /** Left out while it is open. */
      merged: when.optional(),
      /** The title of the chat it was worked on in. */
      chat: z.string().optional(),
      description: z.string(),
      reactions: z.array(githubReactionSchema).default([]),
      labels: z.array(githubLabelSchema),
      reviewers: z.record(z.string(), pullAboutSchema.shape.reviewers.element.shape.state),
      passed: z.array(z.string()),
      failing: z.array(z.strictObject({ name: z.string(), said: z.string() })).default([]),
      message: z
        .array(
          githubMessage.extend({
            bot: z.boolean().default(false),
            verdict: z.enum(["approved", "changes", "comment"]).optional(),
            /** Of a comment on the code: the file and the line in its new version. */
            path: z.string().optional(),
            line: z.number().int().positive().optional(),
            /** What GitHub says of its discussion. */
            state: z.enum(["open", "resolved", "outdated"]).default("open"),
          }),
        )
        .default([]),
      file: z
        .array(
          z.strictObject({
            path: z.string(),
            added: z.number().int().nonnegative(),
            removed: z.number().int().nonnegative(),
            patch: z.string(),
          }),
        )
        .default([]),
    }),
  ),
});

export type SeedStep = z.infer<typeof step>;
export type SeedTurn = z.infer<typeof turn>;
export type SeedChat = z.infer<typeof chat>;
export type SeedReply = z.infer<typeof reply>;
export type SeedChange = z.infer<typeof change>;
export type SeedPick = z.infer<typeof pick>;
export type SeedPicks = z.infer<typeof picksFile>;
export type SeedPull = z.infer<typeof pullsFile>["pull"][number];
export type SeedApplier = z.infer<typeof applierFile>;
export type SeedDocuments = z.infer<typeof documentsFile>;
export type SeedInbox = z.infer<typeof inboxFile>;
export type SeedArena = z.infer<typeof arenaFile>;
export type SeedArenaEvidence = z.infer<typeof arenaEvidenceFile>["run"][number];
export type SeedUsage = z.infer<typeof usageFile>;
export type SeedHistory = z.infer<typeof historyFile>;

export interface Seed {
  owner: z.infer<typeof holtFile>["owner"];
  scout: { config: z.infer<typeof holtFile>["scout"] };
  providers: Record<string, Record<string, unknown>>;
  notes: z.infer<typeof holtFile>["notes"];
  projects: z.infer<typeof projectsFile>["project"];
  files: z.infer<typeof filesFile>["file"];
  chats: SeedChat[];
  replies: SeedReply[];
  picks: SeedPicks;
  pulls: SeedPull[];
  applier: SeedApplier;
  documents: SeedDocuments;
  inbox: SeedInbox;
  arena: SeedArena;
  arenaEvidence: SeedArenaEvidence[];
  usage: SeedUsage;
  history: SeedHistory;
}

function read<T>(dir: string, name: string, schema: z.ZodType<T>): T {
  const path = join(dir, name);
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `demo/seed/${name}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues
      .slice(0, 5)
      .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`demo/seed/${name} is not right:\n${problems}`);
  }
  return result.data;
}

export function loadSeed(dir: string = SEED_DIR): Seed {
  const holt = read(dir, "holt.toml", holtFile);
  const chats = read(dir, "chats.toml", chatsFile);
  return {
    owner: holt.owner,
    scout: { config: holt.scout },
    providers: holt.providers,
    notes: holt.notes,
    projects: read(dir, "projects.toml", projectsFile).project,
    files: read(dir, "files.toml", filesFile).file,
    chats: chats.chat,
    replies: chats.reply,
    picks: read(dir, "picks.toml", picksFile),
    pulls: read(dir, "pulls.toml", pullsFile).pull,
    applier: read(dir, "applier.toml", applierFile),
    documents: read(dir, "documents.toml", documentsFile),
    inbox: read(dir, "inbox.toml", inboxFile),
    arena: read(dir, "arena.toml", arenaFile),
    arenaEvidence: read(dir, "arena-evidence.toml", arenaEvidenceFile).run,
    usage: read(dir, "usage.toml", usageFile),
    history: read(dir, "history.toml", historyFile),
  };
}
