// @vitest-environment jsdom
import type { ApplierApplication, ApplierContext, ApplierIndex } from "@holt/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { ApplierPage } from "../src/applier/ApplierPage.js";
import { daysSince } from "../src/applier/data.js";
import {
  checkRequest,
  dealbreakerRole,
  HOSTILE,
  index as indexOf,
  preparedRole,
  profile,
  role,
  roleId,
  run,
  version,
} from "./fixtures/applier.js";

const API = "/api/applier";
type Body = Record<string, unknown>;
type Answer = unknown;

/** Answers Applier's GETs, and hands every change to `onChange`. */
function serve(
  data: { index?: ApplierIndex; role?: ApplierApplication; context?: ApplierContext },
  onChange: (method: string, path: string, body: Body) => Answer = () => ({}),
) {
  const sent: { method: string; path: string; body: Body }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, options?: RequestInit) => {
      const method = options?.method ?? "GET";
      if (method !== "GET") {
        const body = JSON.parse(String(options?.body)) as Body;
        checkRequest(method, path.slice(API.length), body);
        sent.push({ method, path: path.slice(API.length), body });
        const answer = onChange(method, path.slice(API.length), body);
        return answer instanceof Response ? answer : Response.json(answer);
      }
      if (path === `${API}/context`) return Response.json(data.context ?? profile());
      if (path === API) return Response.json(data.index ?? indexOf([]));
      return Response.json(data.role);
    }),
  );
  return sent;
}

function page(path: string, state?: unknown) {
  render(
    <MemoryRouter initialEntries={[{ pathname: path, state }]}>
      <Routes>
        <Route path="/applier/*" element={<ApplierPage onUnauthorized={vi.fn()} />} />
      </Routes>
    </MemoryRouter>,
  );
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("runs Prepare with the model at the top, and a change counts for later runs only", async () => {
  const roles = [role(1), role(2, { role: "Map Editor" })];
  const index = indexOf(roles);
  const sent = serve({ index }, (_method, path, body) => {
    if (path === "/choice") return { ...index, choice: body };
    const found = roles.find(({ id }) => path.includes(id))!;
    const { choice } = body as { choice: { model: string; effort: string } };
    return { ...found, status: "preparing", latest_run: run({ state: "queued", ...choice }) };
  });
  page("/applier");
  fireEvent.click(await screen.findByRole("button", { name: "Prepare: Cloud Orchard Technician" }));
  await screen.findByRole("button", { name: "Stop preparing Cloud Orchard Technician" });
  click("Choose model: Sonnet");
  fireEvent.click(screen.getByRole("option", { name: "Opus" }));
  await screen.findByRole("button", { name: "Choose model: Opus" });
  click("Prepare: Map Editor");
  await screen.findByRole("button", { name: "Stop preparing Map Editor" });
  expect(sent.map(({ body }) => (body["choice"] as { model: string } | undefined)?.model)).toEqual([
    "sonnet",
    undefined,
    "opus",
  ]);
});

it("says how many roles and which model before it prepares them all", async () => {
  const index = indexOf([role(1), role(2), preparedRole(3), dealbreakerRole(4)]);
  const sent = serve({ index }, () => index);
  page("/applier");
  fireEvent.click(await screen.findByRole("button", { name: "More for the tracker" }));
  fireEvent.click(
    screen.getByRole("menuitem", { name: "Prepare all: 2 roles with Sonnet · High" }),
  );
  expect(screen.getByRole("heading", { name: "Prepare 2 roles with Sonnet · High?" })).toBeTruthy();
  expect(screen.getByText(/works on 2 at a time/)).toBeTruthy();
  expect(sent).toEqual([]);
  click("Prepare 2 roles");
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual({
    method: "POST",
    path: "/prepare",
    body: { ids: [roleId(1), roleId(2)], choice: index.choice },
  });
});

it("shows the posting's own line for a dealbreaker, and prepares anyway only when asked", async () => {
  const sent = serve({ index: indexOf([dealbreakerRole(4)]) }, () => dealbreakerRole(4));
  page("/applier");
  expect(await screen.findByText(/Applicants must be citizens\. We cannot sponsor/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Prepare: Signal Engineer" })).toBeNull();
  click("More for Signal Engineer");
  fireEvent.click(screen.getByRole("menuitem", { name: "Prepare anyway" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]!.path).toBe(`/applications/${roleId(4)}/runs`);
  expect(sent[0]!.body["anyway"]).toBe(true);
});

it("explains in plain words why a run ended, and offers it again", async () => {
  serve({
    index: indexOf([
      role(1, { latest_run: run({ state: "failed", reason: "timeout", check: null }) }),
      role(2, { latest_run: run({ state: "interrupted", reason: "interrupted", check: null }) }),
    ]),
  });
  page("/applier");
  expect(await screen.findByText(/The model did not finish within 5 minutes\./)).toBeTruthy();
  expect(screen.getByText(/Holt restarted while it was working\./)).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "Prepare: Cloud Orchard Technician" })).toHaveLength(
    2,
  );
});

it("asks which version was sent before a role moves to Applied", async () => {
  const sent = serve({ index: indexOf([preparedRole(3, { latest_version: 3 })]) }, (_m, _p, body) =>
    preparedRole(3, {
      ...(body as Partial<ApplierApplication>),
      latest_version: 3,
      sent: { version: 2, date: "2026-12-01", recorded_at: "2026-12-01T10:00:00.000Z" },
    }),
  );
  page("/applier");
  fireEvent.change(await screen.findByLabelText("Status of Cloud Orchard Technician"), {
    target: { value: "applied" },
  });
  expect(sent).toEqual([]);
  fireEvent.change(screen.getByLabelText("Which version did you send?"), {
    target: { value: "2" },
  });
  fireEvent.change(screen.getByLabelText("Sent on"), { target: { value: "2026-12-01" } });
  click("Move to Applied");
  expect(await screen.findByText(/days since sent/)).toBeTruthy();
  expect(screen.getByText("Version 2")).toBeTruthy();
  expect(sent[0]!.body).toEqual({ status: "applied", sent: { version: 2, date: "2026-12-01" } });
});

it("counts whole days since an application was sent", () => {
  expect(daysSince("2026-12-11", "2026-12-23")).toBe(12);
  expect(daysSince("2026-12-23", "2026-12-23")).toBe(0);
  // Across a change of the clocks.
  expect(daysSince("2026-03-28", "2026-03-30")).toBe(2);
});

it("keeps Holt's own score beside the owner's", async () => {
  const own = preparedRole(3, { score: 82, score_override: 60 });
  const sent = serve({ index: indexOf([own]), role: own }, () => ({ ...own, score_override: 40 }));
  page("/applier");
  expect(await screen.findByText("60 · Possible")).toBeTruthy();
  expect(screen.getByText(/Holt's: 82/)).toBeTruthy();
  cleanup();
  page(`/applier/roles/${own.id}`);
  expect(await screen.findByText(/Holt's own is 82, Strong\./)).toBeTruthy();
  click("Set your own score");
  fireEvent.change(screen.getByLabelText("Your score, 0 to 100"), { target: { value: "40" } });
  click("Save score");
  expect(await screen.findByText("Long shot")).toBeTruthy();
  expect(sent[0]!.body).toEqual({ score_override: 40 });
});

it("points out a likely duplicate and lets the owner decide", async () => {
  const known = preparedRole(3);
  const sent = serve({ index: indexOf([known]) }, (_method, _path, body) =>
    body["allow_duplicate"] === true
      ? Response.json(role(9, { role: "Second Look" }), { status: 201 })
      : Response.json({ error: "duplicate", duplicate: known }, { status: 409 }),
  );
  page("/applier", { prefillPosting: `https://jobs.example/orchard\nA made-up posting.` });
  expect(((await screen.findByLabelText("Link to the posting")) as HTMLInputElement).value).toBe(
    "https://jobs.example/orchard",
  );
  fireEvent.submit(screen.getByRole("form", { name: "Add a role" }));
  const warning = await screen.findByRole("alert");
  expect(
    within(warning)
      .getByRole("link", { name: /Cloud Orchard Technician/ })
      .getAttribute("href"),
  ).toBe(`/applier/roles/${known.id}`);
  click("Add it anyway");
  expect(await screen.findByRole("link", { name: "Second Look" })).toBeTruthy();
  expect(sent.map(({ body }) => body["allow_duplicate"])).toEqual([false, true]);
});

it("moves, hides and adds columns, and edits a cell in place", async () => {
  const roles = [role(1, { cells: { "text-1": "Ada" } })];
  const index = indexOf(roles);
  index.columns.push({ id: "text-1", label: "Contact", shown: true });
  const sent = serve({ index }, (method, path, body) =>
    path.startsWith("/columns") ? index : { ...roles[0], ...(method === "PATCH" ? body : {}) },
  );
  page("/applier");
  fireEvent.click(await screen.findByRole("button", { name: "Contact: Ada. Change" }));
  const input = screen.getByRole("textbox", { name: "Contact" });
  fireEvent.change(input, { target: { value: "Grace" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(await screen.findByText("Grace")).toBeTruthy();
  expect(sent[0]!.body).toEqual({ cells: { "text-1": "Grace" } });

  click("More for the tracker");
  fireEvent.click(screen.getByRole("menuitem", { name: "Change columns" }));
  expect(screen.queryByRole("button", { name: "Hide the column Role" })).toBeNull();
  click("Hide the column Fit");
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]!.body).toEqual({ shown: ["company", "role", "status", "sent", "text-1"] });
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Move Contact earlier" }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  click("Move Contact earlier");
  await waitFor(() => expect(sent).toHaveLength(3));
  expect(sent[2]!.body).toEqual({
    shown: ["company", "role", "status", "score", "text-1", "sent"],
  });
});

it("flags a claim that is not in the profile, and shows documents and posting as text", async () => {
  const shown = preparedRole(3, { posting: HOSTILE });
  shown.versions[0]!.resume += "\n\n![Sky](https://orchard.invalid/pixel)";
  shown.versions[0]!.missing_documents = ["about-me.md"];
  serve({ index: indexOf([shown]), role: shown });
  page(`/applier/applications/${shown.id}`);
  const flags = await screen.findByRole("region", { name: "Check these before you send it" });
  expect(within(flags).getByText("Kubernetes")).toBeTruthy();
  expect(screen.getByText("about-me.md is not in My profile.")).toBeTruthy();
  expect(screen.getByText(HOSTILE)).toBeTruthy();
  expect(screen.queryByRole("img")).toBeNull();
  expect(
    screen.getByRole("link", { name: "Download the resume as PDF" }).getAttribute("href"),
  ).toBe(`${API}/applications/${shown.id}/versions/1/resume/pdf`);
  // The proof Holt could not find counts as missing, and the page says so.
  expect(screen.getByText(/Holt could not find its proof/)).toBeTruthy();
});

it("shows a LaTeX version as its source and never as Markdown", async () => {
  const shown = preparedRole(3, {
    versions: [version({ format: "latex", resume: "\\section{Projects} # not a heading" })],
  });
  serve({ index: indexOf([shown]), role: shown });
  page(`/applier/roles/${shown.id}`);
  expect((await screen.findByLabelText("LaTeX source")).textContent).toContain("\\section");
  expect(screen.getByRole("link", { name: "Download the resume as LaTeX" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Download the resume as PDF" })).toBeNull();
});

it("saves an edit as a new version and compares the two", async () => {
  const shown = preparedRole(3);
  const sent = serve({ index: indexOf([shown]), role: shown }, (_method, _path, body) => ({
    ...shown,
    latest_version: 2,
    versions: [
      version({ ...(body as object), version: 2, source: "owner", model: null }),
      ...shown.versions,
    ],
  }));
  page(`/applier/roles/${shown.id}`);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Resume (Markdown)"), {
    target: { value: "# Quarry Finch\n\nRebuilt it." },
  });
  click("Cover letter");
  fireEvent.change(screen.getByLabelText("Cover letter (Markdown)"), { target: { value: " " } });
  click("Save as a new version");
  expect(screen.getByRole("alert").textContent).toContain("The cover letter is empty");
  expect(sent).toEqual([]);
  fireEvent.change(screen.getByLabelText("Cover letter (Markdown)"), { target: { value: "Hi." } });
  click("Save as a new version");
  await screen.findByText("Compare versions");
  expect(sent[0]!.body).toMatchObject({
    resume: "# Quarry Finch\n\nRebuilt it.",
    cover_letter: "Hi.",
    format: "markdown",
    choices: shown.versions[0]!.choices,
  });
  click("Resume");
  expect(within(screen.getByLabelText("Diff")).getByText("+Rebuilt it.")).toBeTruthy();
});

it("asks about the role, and asks again after a failure without a second copy", async () => {
  const shown = preparedRole(3);
  const asked = {
    ...shown,
    messages: [
      {
        id: 1,
        author: "owner" as const,
        text: "Which project?",
        created_at: "2026-12-17T10:00:00Z",
      },
    ],
    question_run: run({ state: "failed" as const, reason: "provider" as const, check: null }),
  };
  const sent = serve({ index: indexOf([shown]), role: shown }, () => asked);
  page(`/applier/roles/${shown.id}`);
  fireEvent.click(await screen.findByRole("tab", { name: "Chat" }));
  fireEvent.change(screen.getByLabelText("Ask about this role"), {
    target: { value: "Which project?" },
  });
  await waitFor(() =>
    expect((screen.getByRole("button", { name: "Ask" }) as HTMLButtonElement).disabled).toBe(false),
  );
  click("Ask");
  expect(
    await screen.findByText(/There is no answer\. The model could not be reached/),
  ).toBeTruthy();
  click("Ask again");
  await waitFor(() => expect(sent).toHaveLength(2));
  const choice = { provider: "claude", model: "sonnet", effort: "high" };
  expect(sent.map(({ body }) => body)).toEqual([{ choice, text: "Which project?" }, { choice }]);
});

it("keeps exact facts and files apart, and removes a file that cannot be used", async () => {
  const context = profile();
  context.documents.push({ name: "latin.md", error: "not_utf8", use: "about" });
  const sent = serve({ context }, (method, _path, body) =>
    method === "DELETE"
      ? { ...context, documents: context.documents.filter(({ name }) => name !== body["name"]) }
      : context,
  );
  page("/applier/context");
  const about = await screen.findByRole("region", { name: "About me" });
  expect(within(about).queryByText("instructions.md")).toBeNull();
  expect(within(about).getByText("Cannot be used: not plain text.")).toBeTruthy();
  click("Remove latin.md");
  click("Remove");
  await waitFor(() => expect(screen.queryByText("latin.md")).toBeNull());
  fireEvent.change(screen.getByLabelText("Degree"), { target: { value: "MSc in Physics" } });
  click("Save facts");
  expect(await screen.findByText("Saved.")).toBeTruthy();
  expect(sent[1]).toEqual({
    method: "PUT",
    path: "/profile",
    body: { ...context.facts, degree: "MSc in Physics" },
  });
});

it("saves a long profile whole and refuses one that is too long, without cutting it", async () => {
  const context = profile({ documents: [] });
  const sent = serve({ context }, () => context);
  page("/applier/profile");
  fireEvent.click(await screen.findByRole("button", { name: "Write About me" }));
  const text = "Built a made-up wind gauge.\n".repeat(6000);
  const box = screen.getByLabelText("Text") as HTMLTextAreaElement;
  // A limit on the field would cut a pasted text and not say so.
  expect(box.maxLength).toBe(-1);
  fireEvent.change(box, { target: { value: text + text } });
  click("Save");
  expect(screen.getByRole("alert").textContent).toContain("so it was not saved");
  expect(sent).toEqual([]);
  fireEvent.change(box, { target: { value: text } });
  click("Save");
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]!.body).toEqual({ name: "about-me.md", text, use: "about" });
});

it("warns as the profile nears what one request can carry, and says so past it", async () => {
  const limit = 1024 * 1024;
  serve({ context: profile({ size: { bytes: Math.round(limit * 0.85), limit } }) });
  page("/applier/profile");
  expect(await screen.findByText(/uses 85% of what one request can carry/)).toBeTruthy();
  cleanup();
  serve({ context: profile({ size: { bytes: limit + 1, limit } }) });
  page("/applier/profile");
  expect((await screen.findByText(/too large to send to a model/)).getAttribute("role")).toBe(
    "alert",
  );
});

it("shows the Applier link only when the server lists Applier in its status", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("offline"))),
  );
  const status = (apps?: string[]) => async () => ({
    version: "0.1.0",
    uptime_seconds: 10,
    database: { state: "ok" as const, schema_version: 14 },
    ...(apps === undefined ? {} : { apps }),
  });
  const without = vi.fn(status([]));
  render(<App initialEntries={["/work"]} loadStatus={without} />);
  await waitFor(() => expect(without).toHaveBeenCalled());
  expect(screen.queryByRole("link", { name: "Applier" })).toBeNull();
  cleanup();
  render(<App initialEntries={["/work"]} loadStatus={status(["applier"])} />);
  expect(await screen.findByRole("link", { name: "Applier" })).toBeTruthy();
});
