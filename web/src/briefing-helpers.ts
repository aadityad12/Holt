/**
 * Reads the scout's item and briefing, whose fields are loose: an older or a
 * newer scout may leave one out or give another shape. Every value comes back
 * as Markdown text or a list of it, or not at all.
 */

type Loose = Record<string, unknown>;

export interface WorkBriefingFields {
  projectIntro?: string;
  field?: { label: string; why?: string };
  summary?: string;
  why?: string;
  planSteps: string[];
  walkthrough?: string;
  difficulty?: string;
  timeEstimate?: string;
  testCommand?: string;
  aiDisclosure?: string;
  aiPostsForbidden: boolean;
  /** What a `pair` or `own` briefing hands the owner to write their posts from. */
  facts: { id: FactId; title: string; items: string[] }[];
}

const FACTS = [
  { id: "fix_plan", title: "Fix plan" },
  { id: "code_locations", title: "Code locations" },
  { id: "explain_questions", title: "Questions to be able to answer" },
  { id: "pr_facts", title: "Facts for your PR" },
  { id: "comment_facts", title: "Facts for your comment" },
] as const;

export type FactId = (typeof FACTS)[number]["id"];

function isLoose(value: unknown): value is Loose {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** One entry of a list: text as it is, an object as `key: value` parts. */
function entry(value: unknown): string | undefined {
  if (!isLoose(value)) {
    return text(value);
  }
  const parts = Object.entries(value).flatMap(([key, part]) => {
    const shown = text(part);
    return shown === undefined ? [] : [`${key.replaceAll("_", " ")}: ${shown}`];
  });
  return parts.length === 0 ? undefined : parts.join("; ");
}

/** A string, a list or an object, as a list of texts. */
export function textList(value: unknown): string[] {
  const values = Array.isArray(value)
    ? value
    : isLoose(value)
      ? Object.entries(value).map(([key, part]) => ({ [key]: part }))
      : [value];
  return values.flatMap((one) => entry(one) ?? []);
}

export function workBriefing(item: Loose): WorkBriefingFields {
  const briefing = isLoose(item["briefing"]) ? item["briefing"] : {};
  /** The first of the briefing's and the item's value that says something. */
  const read = (key: string): string | undefined => text(briefing[key]) ?? text(item[key]);
  const steps = textList(item["plan_steps"]);
  const field = isLoose(item["field"]) ? item["field"] : briefing["field"];
  const label = isLoose(field)
    ? [text(field["label"]) ?? text(field["id"]), text(field["also_label"]) ?? text(field["also"])]
        .filter((part) => part !== undefined)
        .join(" · ")
    : "";
  const why = isLoose(field) ? text(field["why"]) : undefined;
  const tests = isLoose(briefing["tests"]) ? briefing["tests"] : {};

  const out: WorkBriefingFields = {
    planSteps: steps.length > 0 ? steps : textList(briefing["plan_steps"]),
    aiPostsForbidden:
      briefing["ai_posts_forbidden"] === true || item["ai_posts_forbidden"] === true,
    facts: FACTS.flatMap(({ id, title }) => {
      const items = textList(briefing[id] ?? item[id]);
      return items.length === 0 ? [] : [{ id, title, items }];
    }),
  };
  const set = <K extends keyof WorkBriefingFields>(
    key: K,
    value: WorkBriefingFields[K] | undefined,
  ): void => {
    if (value !== undefined) out[key] = value;
  };
  set("projectIntro", text(item["project_intro"]) ?? text(briefing["project_intro"]));
  set("field", label === "" ? undefined : { label, ...(why === undefined ? {} : { why }) });
  set("summary", read("summary"));
  set("why", read("why"));
  set("walkthrough", read("walkthrough") ?? textList(briefing["walkthrough"]).join("\n\n"));
  if (out.walkthrough === "") delete out.walkthrough;
  set("difficulty", read("difficulty"));
  set("timeEstimate", read("time_estimate"));
  set("testCommand", text(tests["command"]));
  set("aiDisclosure", read("ai_disclosure"));
  return out;
}
