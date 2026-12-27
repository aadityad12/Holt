/** A made-up applicant, posting and model replies, and a Holt that prepares with them. */
import {
  applierApplicationSchema,
  applierIndexSchema,
  type ApplierApplication,
  type ChatModelChoice,
} from "@holt/shared";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { expect, vi } from "vitest";
import type { ReadPage } from "../src/applier/links/posting.js";
import { startFullApp } from "./boundaries/full-app.js";
import type { FakeChatProcess } from "./chat-helpers.js";

const API = "/api/applier";
export const ABOUT = {
  name: "about me.md",
  text: "# Quarry Finch\n\n- Built a wind-powered seed sorter in **Python** at Glass Orchard.\n- Tutored statistics for 2 years.",
  use: "about",
};
export const FACTS = {
  work_authorization: "Needs visa sponsorship",
  degree: "BSc Applied Botany",
  graduation: "2027-05",
};
export const POSTING = [
  "Brindle Comet is hiring a Cloud Orchard Technician.",
  "• You must be a US citizen; we cannot sponsor visas.",
  "You need Python. Kubernetes is a plus.",
].join("\n");
export const ROLE = {
  company: "Brindle Comet",
  role: "Cloud Orchard Technician",
  link: "https://jobs.example/orchard/7?utm_source=feed",
  date: "2026-12-20",
  posting: POSTING,
};
export const CLEAR = { verdict: "clear", quote: "", reason: "Nothing stands in the way." };
export const CHECK = {
  work_authorization: CLEAR,
  degree: CLEAR,
  company: "Brindle Comet",
  role: "Cloud Orchard Technician",
};
export const CITIZEN = {
  verdict: "dealbreaker",
  quote: "You must be a US citizen; we cannot sponsor visas.",
  reason: "You need sponsorship and they do not offer it.",
};
export const SCORE = {
  requirements: [
    { text: "Python", kind: "must", mark: "met", proof: "seed sorter in Python" },
    { text: "Kubernetes", kind: "nice", mark: "missing", proof: "" },
  ],
};
/** What a model answers: content for the built-in templates. */
export const DRAFT = {
  resume: [
    "\\cvHeader{Quarry Finch}{}",
    "\\section{Experience}",
    "\\begin{itemize}",
    "  \\item Built a seed sorter in Python.",
    "  \\item Ran it on Kubernetes.",
    "\\end{itemize}",
  ].join("\n"),
  cover_letter: "Dear Brindle Comet,\n\nI tutored statistics for 2 years.",
  choices: [{ document: ABOUT.name, item: "Seed sorter", reason: "They ask for Python." }],
};
export const SONNET: ChatModelChoice = { provider: "orchard", model: "sonnet", effort: "high" };
export const HAIKU: ChatModelChoice = { provider: "orchard", model: "haiku", effort: null };

/** A web where nothing answers. */
export const noPages: ReadPage = () => Promise.reject(new Error("offline"));

export async function fixture({ profile = true, maxSessions = 4 } = {}) {
  const app = await startFullApp({
    sessions: { max_sessions: maxSessions },
    providers: {
      orchard: {
        prompt: "",
        supports_read_only: false,
        read_only_args: [],
        argv: ["claude"],
        models: [
          {
            id: "sonnet",
            display_name: "Sonnet",
            overflow: false,
            supported_efforts: ["low", "high"],
          },
          { id: "haiku", display_name: "Haiku", overflow: false, supported_efforts: [] },
          {
            id: "sonnet[1m]",
            display_name: "Sonnet 1M",
            overflow: false,
            supported_efforts: ["low"],
          },
        ],
      },
    },
  });
  const { cookie } = await app.pair();
  const inject = (
    method: NonNullable<InjectOptions["method"]>,
    path: string,
    payload?: Record<string, unknown>,
  ): Promise<LightMyRequestResponse> =>
    app.inject({ method, url: API + path, ...(payload === undefined ? {} : { payload }) }, cookie);
  if (profile) {
    expect((await inject("PUT", "/context", ABOUT)).statusCode).toBe(200);
    expect((await inject("PUT", "/profile", FACTS)).statusCode).toBe(200);
  }
  const index = async () => applierIndexSchema.parse((await inject("GET", "")).json());
  const add = async (over: Record<string, unknown> = {}) => {
    const response = await inject("POST", "/applications", { ...ROLE, ...over });
    expect(response.statusCode).toBe(201);
    return applierApplicationSchema.parse(response.json()).id;
  };
  /** Sends the owner's text of one document, to save it or to make its PDF as well. */
  const edit = (id: string, to: "versions" | "compile", body: Record<string, unknown>) =>
    inject("POST", `/applications/${id}/${to}`, { version: 1, part: "resume", ...body });
  const get = async (id: string) =>
    applierApplicationSchema.parse((await inject("GET", `/applications/${id}`)).json());
  const prepare = (id: string, over: Record<string, unknown> = {}) =>
    inject("POST", `/applications/${id}/runs`, { choice: SONNET, ...over });
  const patch = (id: string, body: Record<string, unknown>) =>
    inject("PATCH", `/applications/${id}`, body);
  /** The nth model call, once it has its request. */
  const call = async (nth: number): Promise<FakeChatProcess> => {
    await vi.waitFor(() =>
      expect(app.chat.processes[nth]?.sent("document_request")).toHaveLength(1),
    );
    return app.chat.processes[nth]!;
  };
  const answer = (process: FakeChatProcess, reply: unknown) => {
    process.say({
      type: "document_result",
      text: typeof reply === "string" ? reply : JSON.stringify(reply),
    });
    process.say({ type: "document_cleaned" });
    process.exit(0);
  };
  const until = async (id: string, test: (role: ApplierApplication) => void) => {
    let role!: ApplierApplication;
    await vi.waitFor(async () => {
      role = await get(id);
      test(role);
    });
    return role;
  };
  const ended = (id: string, state = "completed") =>
    until(id, (role) => expect(role.latest_run?.state).toBe(state));
  /** Answers one whole run, from model call `from`. */
  const runAll = async (id: string, from = 0, replies: unknown[] = [CHECK, SCORE, DRAFT]) => {
    for (const [offset, reply] of replies.entries()) answer(await call(from + offset), reply);
    return ended(id);
  };
  const files = (process: FakeChatProcess) =>
    (process.sent("document_request")[0]?.["files"] ?? []) as { name: string; text: string }[];
  return {
    app,
    inject,
    index,
    add,
    edit,
    get,
    prepare,
    patch,
    call,
    answer,
    until,
    ended,
    runAll,
    files,
  };
}
