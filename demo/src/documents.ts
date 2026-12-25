/**
 * The scripted model of private document runs: the Applier's check, fit score, drafts and
 * answers, and the Inbox's summaries, from demo/seed/documents.toml. The request says which
 * one it is by the answer it asks for (its output schema).
 */
import type { DocumentRequest } from "./chat-runner.js";
import type { Seed } from "./seed.js";

function properties(request: DocumentRequest): Set<string> {
  const props = request.output_schema?.["properties"];
  return new Set(typeof props === "object" && props !== null ? Object.keys(props) : []);
}

const fileText = (request: DocumentRequest, name: string): string =>
  request.files.find((file) => file.name === name || file.name.endsWith(`/${name}`))?.text ?? "";

function verdict(posting: string, words: readonly string[], subject: string) {
  const line = posting
    .split("\n")
    .find((text) => words.some((word) => text.toLowerCase().includes(word)));
  return line === undefined
    ? {
        verdict: "clear",
        quote: "",
        reason: `Nothing in the posting stands in the way of the ${subject}.`,
      }
    : {
        verdict: "dealbreaker",
        quote: line,
        reason: "The posting requires this, and your facts do not show it.",
      };
}

export function documentAnswer(seed: Seed, request: DocumentRequest): string {
  const wants = properties(request);
  const docs = seed.documents;
  const posting = fileText(request, "posting.md");
  const fit = docs.fit.find((entry) => posting.includes(entry.company));
  const company =
    fit?.company ??
    seed.applier.role.find((role) => posting.includes(role.company))?.company ??
    "your team";
  const role = seed.applier.role.find((entry) => entry.company === company)?.role ?? "this role";

  if (wants.has("suggested_action")) {
    const text = request.files
      .map((file) => file.text)
      .join("\n")
      .toLowerCase();
    const found =
      docs.inbox.find((entry) => entry.match.some((word) => text.includes(word.toLowerCase()))) ??
      docs.inbox.find((entry) => entry.match.length === 0) ??
      docs.inbox[0]!;
    return JSON.stringify({
      title: found.title,
      summary: found.summary,
      suggested_action: found.action,
    });
  }
  if (wants.has("work_authorization")) {
    return JSON.stringify({
      work_authorization: verdict(posting, docs.check.dealbreaker_words, "work authorization"),
      degree: {
        verdict: "clear",
        quote: "",
        reason: "The posting asks for nothing your degree does not cover.",
      },
      company: "",
      role: "",
    });
  }
  if (wants.has("requirements")) {
    return JSON.stringify({ requirements: fit?.requirements ?? [] });
  }
  if (wants.has("resume") || wants.has("cover_letter")) {
    const fill = (text: string) =>
      text.replaceAll("{company}", company).replaceAll("{role}", role).trim();
    return JSON.stringify({
      ...(wants.has("resume") ? { resume: fill(docs.draft.resume) } : {}),
      ...(wants.has("cover_letter") ? { cover_letter: fill(docs.draft.cover_letter) } : {}),
      choices: docs.draft.choices,
    });
  }
  return JSON.stringify({
    answer: "Demo: this is a scripted answer. No model read your question, and nothing was sent.",
    ...(wants.has("edit") ? { edit: false, replacement: "" } : {}),
  });
}
