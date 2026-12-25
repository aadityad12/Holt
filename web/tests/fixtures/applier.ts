/** Made-up roles for Applier, shared by the page tests and the browser tests. */
import {
  APPLIER_COLUMNS,
  applierColumnCreateSchema,
  applierColumnOrderSchema,
  applierContextDocumentSchema,
  applierCreateSchema,
  applierEditSchema,
  applierFactsSchema,
  applierFitScore,
  applierLinesRequestSchema,
  applierLinkSchema,
  applierPrepareAllSchema,
  applierQuestionSchema,
  applierRunRequestSchema,
  applierStopSchema,
  applierTemplateSaveSchema,
  applierUpdateSchema,
  chatModelChoiceSchema,
  type ApplierApplication,
  type ApplierContext,
  type ApplierIndex,
  type ApplierRequirement,
  type ApplierRun,
  type ApplierVersion,
} from "@holt/shared";
import { z } from "zod";

export const HOSTILE = '<img src="/test-image" onerror="window.hostile = true">';
export const roleId = (n: number): string =>
  `8e718c66-f784-4c6f-9906-${String(n).padStart(12, "0")}`;
const AT = "2026-12-17T10:00:00.000Z";
const daysAgo = (days: number): string =>
  new Date(Date.now() - days * 86_400_000).toLocaleDateString("en-CA");

export const MODELS: ApplierIndex["models"] = [
  {
    provider: "claude",
    label: "Claude Code",
    source: "config",
    default_model: "sonnet",
    default_effort: null,
    models: [
      { id: "sonnet", display_name: "Sonnet", supported_efforts: ["low", "high"], overflow: false },
      { id: "opus", display_name: "Opus", supported_efforts: ["low", "high"], overflow: false },
    ],
  },
];

const clear = { verdict: "clear", quote: "", reason: "" } as const;
export const run = (over: Partial<ApplierRun> = {}): ApplierRun => ({
  id: "1c1a3e0f-6a51-4c55-9a39-0c7e2f6a9a10",
  state: "completed",
  step: null,
  provider: "claude",
  model: "sonnet",
  effort: "high",
  reason: null,
  check: { work_authorization: clear, degree: clear },
  ...over,
});

const document = (content: string): string =>
  `\\documentclass{article}\n\\begin{document}\n${content}\n\\end{document}\n`;
const onePage = { pages: 1, error: null };
const noPdf = { pages: null, error: null };

/** What Prepare makes. Its PDFs come from their own address. */
export const version = (over: Partial<ApplierVersion> = {}): ApplierVersion => ({
  version: 1,
  format: "latex",
  created_at: AT,
  source: "agent",
  model: "sonnet",
  resume: document(
    "\\section{Projects}\n\\textbf{Wind gauge:} calibrated a six-cup wind gauge in Python.\nRan the station's Kubernetes cluster.",
  ),
  cover_letter: document("Dear Brindle Comet team,\n\nI build small instruments."),
  pdfs: { resume: onePage, cover_letter: onePage },
  choices: [
    {
      document: "about-me.md",
      item: "Wind gauge",
      reason: "The posting asks for work with measuring instruments.",
    },
  ],
  missing_documents: [],
  flags: [],
  ...over,
});

/** A version from before the templates. */
export const markdownVersion = (over: Partial<ApplierVersion> = {}): ApplierVersion => ({
  ...version(),
  format: "markdown",
  pdfs: { resume: noPdf, cover_letter: noPdf },
  resume:
    "# Quarry Finch\n\nMapmaker and instrument builder\n\n## Projects\n\n- **Wind gauge:** calibrated a six-cup wind gauge in Python and cut its error from 9% to 2%.\n- **Tide clock:** built a tide clock that ran for a year on one battery.\n\n## Studies\n\nBSc in Physics, Larkspur Polytechnic, 2027",
  cover_letter:
    "Dear Brindle Comet team,\n\nI build small instruments and the software that reads them. My wind gauge taught me to doubt a number until I have checked it twice.\n\nQuarry Finch",
  ...over,
});

const REQUIREMENTS: ApplierRequirement[] = [
  {
    text: "Python for data from instruments",
    kind: "must",
    mark: "met",
    proof: "calibrated a six-cup wind gauge in Python",
    counted: "met",
  },
  {
    text: "Experience with weather balloons",
    kind: "must",
    mark: "partly",
    proof: "launched three weather balloons",
    counted: "missing",
  },
  {
    text: "Careful written notes",
    kind: "nice",
    mark: "partly",
    proof: "kept a logbook for the tide clock",
    counted: "partly",
  },
];

export const role = (n: number, over: Partial<ApplierApplication> = {}): ApplierApplication => ({
  id: roleId(n),
  company: "Brindle Comet Cartography",
  role: "Cloud Orchard Technician",
  link: "https://jobs.example/orchard",
  date: "2026-12-17",
  status: "queued",
  source: "",
  deadline: null,
  location: "",
  cells: {},
  score: null,
  score_override: null,
  sent: null,
  latest_version: null,
  latest_run: null,
  needs_posting: false,
  posting: "Maintain a floating orchard. You read instruments and keep careful notes.",
  versions: [],
  fit: null,
  messages: [],
  question_run: null,
  ...over,
});

const fit = {
  score: applierFitScore(REQUIREMENTS),
  requirements: REQUIREMENTS,
  created_at: AT,
};

/** A role with everything Prepare makes. */
export const preparedRole = (n: number, over: Partial<ApplierApplication> = {}) =>
  role(n, {
    status: "ready",
    score: fit.score,
    fit,
    latest_version: 1,
    latest_run: run(),
    versions: [
      version({
        flags: [
          {
            part: "resume",
            name: "Kubernetes",
            line: "Ran the station's Kubernetes cluster.",
            in_posting: true,
          },
        ],
      }),
    ],
    ...over,
  });

export const dealbreakerRole = (n: number, over: Partial<ApplierApplication> = {}) =>
  role(n, {
    company: "Harbor Lantern Works",
    role: "Signal Engineer",
    status: "dealbreaker",
    latest_run: run({
      check: {
        work_authorization: {
          verdict: "dealbreaker",
          quote: "Applicants must be citizens. We cannot sponsor visas.",
          reason: "You need a visa.",
        },
        degree: clear,
      },
    }),
    ...over,
  });

/** A question about the whole role, or an answer that suggests no edit. */
export const plainMessage = { selection: null, suggestion: null };

/** A role that was added from a link Holt could not read. */
export const unreadRole = (n: number, over: Partial<ApplierApplication> = {}) =>
  role(n, { company: "", role: "", posting: "", needs_posting: true, ...over });

export const TRACKER = (): ApplierApplication[] => [
  role(1, { company: "Tidewater Clockmakers", role: "Junior Firmware Engineer", source: "Friend" }),
  role(2, {
    company: "Marble Fern Studio",
    role: "Data Tools Intern",
    status: "preparing",
    latest_run: run({ state: "running", step: "score" }),
  }),
  preparedRole(3, {
    latest_run: run({
      check: {
        work_authorization: {
          verdict: "unclear",
          quote: "Candidates should be able to work in the region.",
          reason: "It does not say whether a visa is possible.",
        },
        degree: clear,
      },
    }),
    messages: [
      { id: 1, author: "owner", text: "Which project fits best?", created_at: AT, ...plainMessage },
      {
        id: 2,
        author: "holt",
        text: "The **wind gauge**. The posting asks for instruments, and your profile has numbers for it.",
        created_at: AT,
        ...plainMessage,
      },
    ],
    question_run: run({ check: null }),
  }),
  dealbreakerRole(4),
  preparedRole(5, {
    company: "Paper Kite Observatory",
    role: "Instrument Software Engineer",
    status: "applied",
    score: 82,
    score_override: 60,
    sent: { version: 1, date: daysAgo(12), recorded_at: AT },
    deadline: "2027-01-15",
    source: "Job board",
  }),
  role(6, {
    company: "Copper Wren Labs",
    role: "Research Assistant",
    latest_run: run({ state: "failed", reason: "timeout", check: null }),
  }),
];

const SHOWN = ["company", "role", "status", "score", "sent"];
export const index = (
  applications: ApplierApplication[],
  over: Partial<ApplierIndex> = {},
): ApplierIndex => ({
  applications,
  columns: APPLIER_COLUMNS.map((id) => ({ id, label: null, shown: SHOWN.includes(id) })),
  models: MODELS,
  choice: { provider: "claude", model: "sonnet", effort: "high" },
  profile: { about: true, work_authorization: true, degree: true },
  ...over,
});

export const profile = (over: Partial<ApplierContext> = {}): ApplierContext => ({
  facts: {
    work_authorization: "Needs a visa from 2028",
    degree: "BSc in Physics",
    graduation: "2027-06",
  },
  documents: [
    {
      name: "about-me.md",
      text: "# Quarry Finch\n\nBuilt a wind gauge and a tide clock.\n".repeat(900),
      use: "about",
    },
    { name: "projects.md", text: "# Projects\n\nA map of clouds.\n".repeat(60), use: "about" },
    { name: "instructions.md", text: "Short sentences. No hype.", use: "instructions" },
  ],
  templates: {
    resume: { ...noPdf, name: null, source: document("Juniper Marlowe") },
    cover_letter: { ...noPdf, name: null, source: document("Dear Juniper,") },
  },
  size: { bytes: 60_000, limit: 1024 * 1024 },
  ...over,
});

const REQUESTS = [
  [/^PUT \/context$/, applierContextDocumentSchema],
  [/^DELETE \/context$/, applierContextDocumentSchema.pick({ name: true })],
  [/^PUT \/profile$/, applierFactsSchema],
  [/^PUT \/choice$/, chatModelChoiceSchema],
  [/^POST \/columns$/, applierColumnCreateSchema],
  [/^PUT \/columns$/, applierColumnOrderSchema],
  [/^DELETE \/columns\/[^/]+$/, z.strictObject({})],
  [/^POST \/prepare$/, applierPrepareAllSchema],
  [/^POST \/applications$/, applierCreateSchema],
  [/^POST \/links$/, applierLinkSchema],
  [/^PATCH \/applications\/[^/]+$/, applierUpdateSchema],
  [/^POST \/applications\/[^/]+\/runs$/, applierRunRequestSchema],
  [/^POST \/applications\/[^/]+\/stop$/, applierStopSchema],
  [/^POST \/applications\/[^/]+\/messages$/, applierQuestionSchema],
  [/^POST \/applications\/[^/]+\/(?:versions|compile)$/, applierEditSchema],
  [
    /^POST \/applications\/[^/]+\/versions\/\d+\/(?:resume|cover_letter)\/lines$/,
    applierLinesRequestSchema,
  ],
  [/^POST \/applications\/[^/]+\/suggestions\/\d+\/(?:accept|reject)$/, z.strictObject({})],
  [/^PUT \/templates\/(?:resume|cover_letter)$/, applierTemplateSaveSchema],
  [/^DELETE \/templates\/(?:resume|cover_letter)$/, z.strictObject({})],
] as const;

/** Throws unless the server's own schema for this address takes the request. */
export function checkRequest(method: string, path: string, body: unknown): void {
  const found = REQUESTS.find(([address]) => address.test(`${method} ${path}`));
  if (found === undefined) throw new Error(`Applier has no ${method} ${path}`);
  found[1].parse(body);
}
