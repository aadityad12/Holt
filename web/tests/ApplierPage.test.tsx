// @vitest-environment jsdom
import type {
  ApplierApplication,
  ApplierContext,
  ApplierIndex,
  ApplierLinesRequest,
  ApplierSuggestion,
} from "@holt/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { ApplierPage } from "../src/applier/ApplierPage.js";
import { daysSince } from "../src/applier/data.js";
import { bookmarkFor } from "../src/applier/save.js";
import {
  checkRequest,
  dealbreakerRole,
  HOSTILE,
  index as indexOf,
  markdownVersion,
  plainMessage,
  preparedRole,
  profile,
  role,
  roleId,
  run,
  unreadRole,
  version,
} from "./fixtures/applier.js";

const PASSAGE = {
  from: { page: 1, x: 50, y: 60 },
  to: { page: 1, x: 90, y: 60 },
  text: "Wind gauge",
};
// jsdom draws nothing. web/e2e/latex.spec.ts shows a real PDF in a real browser.
vi.mock("../src/applier/latex/PdfView.js", () => ({
  PdfView: ({
    data,
    label,
    onDiscuss,
  }: {
    data: Uint8Array;
    label: string;
    onDiscuss?: (passage: ApplierLinesRequest) => void;
  }) => (
    <div>
      <p>
        {label} PDF: {new TextDecoder().decode(data)}
      </p>
      {onDiscuss && (
        <button onClick={() => onDiscuss(PASSAGE)}>Discuss a line of the {label}</button>
      )}
    </div>
  ),
}));

const API = "/api/applier";
type Body = Record<string, unknown>;
type Answer = unknown;

/** Answers Applier's GETs, and hands every change to `onChange`. */
function serve(
  data: {
    index?: ApplierIndex;
    role?: ApplierApplication;
    context?: ApplierContext;
    file?: (path: string) => Response | undefined;
  },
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
      // Files say which address they came from.
      if (/\/(?:pdf|tex|txt)$/.test(path)) {
        return data.file?.(path) ?? new Response(path.slice(API.length));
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
function ApplierPageAt() {
  const { pathname, hash } = useLocation();
  return (
    <>
      <p data-testid="address">{pathname + hash}</p>
      <Routes>
        <Route path="/applier/*" element={<ApplierPage onUnauthorized={vi.fn()} />} />
      </Routes>
    </>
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

it("lists the roles that need the owner first, each with only its next step", async () => {
  const rejected = role(2, { role: "Map Editor", status: "rejected" });
  const sent = serve(
    { index: indexOf([rejected, role(1), preparedRole(3, { role: "Night Baker" })]) },
    () => rejected,
  );
  page("/applier");
  const table = await screen.findByRole("table", { name: "Roles" });
  expect([...table.querySelectorAll("tbody th")].map((cell) => cell.textContent)).toEqual([
    "Needs you 2",
    "Night Baker",
    "Cloud Orchard Technician",
    "Closed 1",
    "Map Editor",
  ]);
  expect(screen.getByRole("link", { name: "Review: Night Baker" }).getAttribute("href")).toBe(
    `/applier/roles/${roleId(3)}`,
  );
  expect(screen.getByRole("button", { name: "Prepare: Cloud Orchard Technician" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Prepare: Map Editor" })).toBeNull();
  click("More for Map Editor");
  fireEvent.click(screen.getByRole("menuitem", { name: "Prepare" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]!.path).toBe(`/applications/${roleId(2)}/runs`);
  expect(sent[0]!.body["anyway"]).toBe(false);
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

it("finds roles by name or company and by stage, and still prepares all that are queued", async () => {
  const index = indexOf([
    role(1, { company: "Brindle Comet" }),
    role(2, { role: "Map Editor", company: "Quarry" }),
    role(3, { role: "Night Baker", status: "rejected" }),
  ]);
  const sent = serve({ index }, () => index);
  page("/applier");
  const search = await screen.findByRole("searchbox", { name: "Search roles" });
  const shown = (name: string) => screen.queryByRole("link", { name }) !== null;

  fireEvent.change(search, { target: { value: "quarry editor" } });
  expect(shown("Map Editor")).toBe(true);
  expect(shown("Cloud Orchard Technician")).toBe(false);
  expect(screen.getByRole("option", { name: "Needs you (1)" })).toBeTruthy();
  expect(screen.getByText("Showing 1 of 3 roles")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Filter by stage"), { target: { value: "Closed" } });
  expect(screen.getByRole("heading", { name: "No matching roles" })).toBeTruthy();

  click("More for the tracker");
  fireEvent.click(
    screen.getByRole("menuitem", { name: "Prepare all: 2 roles with Sonnet · High" }),
  );
  expect(screen.getByText(/including roles hidden by filters/)).toBeTruthy();
  click("Prepare 2 roles");
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]!.body["ids"]).toEqual([roleId(1), roleId(2)]);

  click("Clear filters");
  expect(shown("Map Editor") && shown("Cloud Orchard Technician") && shown("Night Baker")).toBe(
    true,
  );

  // Full-field search matches location and deadline, and sort reorders roles by fit/deadline.
  fireEvent.change(search, { target: { value: "rejected" } });
  expect(shown("Night Baker")).toBe(true);
  expect(shown("Map Editor")).toBe(false);
  click("Clear filters");
  const sort = screen.getByLabelText("Sort roles");
  fireEvent.change(sort, { target: { value: "score" } });
  expect((sort as HTMLSelectElement).value).toBe("score");
});

it("keeps the filter behind a button on a narrow page, and closing it clears it", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  serve({ index: indexOf([role(1), role(2, { role: "Map Editor" })]) });
  page("/applier");
  const find = await screen.findByRole("button", { name: "Find roles" });
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.getByRole("heading", { level: 2, name: "Needs you 2" })).toBeTruthy();
  fireEvent.click(find);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "map" } });
  expect(screen.queryByRole("link", { name: "Cloud Orchard Technician" })).toBeNull();
  fireEvent.click(find);
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.getByRole("link", { name: "Cloud Orchard Technician" })).toBeTruthy();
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

it("flags an unclear check with the posting's own line, and still offers Prepare", async () => {
  const clear = { verdict: "clear" as const, quote: "", reason: "" };
  const work_authorization = {
    verdict: "unclear" as const,
    quote: "Candidates should be able to work here.",
    reason: "It does not say whether a visa is possible.",
  };
  serve({
    index: indexOf([
      role(1, { latest_run: run({ check: { work_authorization, degree: clear } }) }),
    ]),
  });
  page("/applier");
  expect(await screen.findByText("Please check: Work authorization")).toBeTruthy();
  expect(screen.getByText(/Candidates should be able to work here\./)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Prepare: Cloud Orchard Technician" })).toBeTruthy();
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

it("tells a role that waits for room from one that waits for its turn", async () => {
  serve({
    index: indexOf([
      role(1, { status: "preparing", latest_run: run({ state: "queued", held: true }) }),
      role(2, { status: "preparing", latest_run: run({ state: "queued" }) }),
    ]),
  });
  page("/applier");
  expect(await screen.findByText(/^Waiting for room in your subscription\./)).toBeTruthy();
  expect(screen.getByText("Waiting for its turn…")).toBeTruthy();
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
  expect(await screen.findByText(`${daysSince("2026-12-01")} days since sent`)).toBeTruthy();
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
  // The reasons: each requirement, and the profile's own words for a met one.
  const fit = within(screen.getByRole("tabpanel", { name: "Fit" }));
  expect(fit.getByText("Python for data from instruments")).toBeTruthy();
  expect(fit.getByText(/calibrated a six-cup wind gauge in Python/)).toBeTruthy();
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

it("adds roles from several links, and says what became of each", async () => {
  const known = preparedRole(3);
  const base = "https://jobs.example/";
  let again = 0;
  const sent = serve({ index: indexOf([known]) }, (_method, _path, { link, allow_duplicate }) => {
    const at = { link: link as string };
    if (link === `${base}known` && allow_duplicate !== true) {
      return Response.json({ error: "duplicate", duplicate: known }, { status: 409 });
    }
    if (link === `${base}member`) {
      return { application: unreadRole(12, at), problem: "sign_in" };
    }
    if (link === `${base}down` && ++again === 1) {
      return Response.json({ error: "links_busy" }, { status: 409 });
    }
    const n = { [`${base}one`]: 11, [`${base}known`]: 13 }[at.link] ?? 14;
    return { application: role(n, { ...at, role: `Job ${n}`, company: "" }), problem: null };
  });
  page("/applier");
  fireEvent.click(await screen.findByRole("button", { name: "Add role" }));
  const box = screen.getByLabelText("Links to the postings");
  const type = (text: string) => fireEvent.change(box, { target: { value: text } });
  type(`${base}one\nmy notes`);
  click("Read 3 links");
  expect(screen.getByRole("alert").textContent).toMatch(/“my” is not a web address/);
  type(Array.from({ length: 21 }, (_, n) => `${base}${n}`).join("\n"));
  click("Read 21 links");
  expect(screen.getByRole("alert").textContent).toMatch(/up to 20 links/);
  expect(sent).toEqual([]);

  type(`${base}one ${base}member\n\n${base}known\n${base}down\n${base}one`);
  click("Read 4 links");
  const list = screen.getByRole("list", { name: "Links" });
  await screen.findByText("Holt has gone through the links.");
  const [one, member, duplicate, down] = within(list).getAllByRole("listitem");
  expect(within(one!).getByRole("link", { name: "Job 11" }).getAttribute("href")).toBe(
    `/applier/roles/${roleId(11)}`,
  );
  expect(member!.textContent).toMatch(/Added, but needs its text\..*people who are signed in/);
  expect(within(member!).getByRole("link", { name: "Paste the posting" })).toBeTruthy();
  expect(duplicate!.textContent).toMatch(/You may already have this role/);
  expect(down!.textContent).toMatch(/Not added\. Holt is still reading other links/);

  fireEvent.click(within(duplicate!).getByRole("button", { name: "Add it anyway" }));
  await within(duplicate!).findByRole("link", { name: "Job 13" });
  fireEvent.click(within(down!).getByRole("button", { name: "Try again" }));
  await within(down!).findByRole("link", { name: "Job 14" });
  expect(sent.map(({ body }) => body["allow_duplicate"])).toEqual([
    false,
    false,
    false,
    false,
    true,
    false,
  ]);
  // The tracker has them too, and one of them waits for its text.
  const table = screen.getByRole("table", { name: "Roles" });
  expect(within(table).getByRole("link", { name: "Job 11" })).toBeTruthy();
  expect(
    within(table).getByRole("link", { name: "Add the posting: Role not named yet" }),
  ).toBeTruthy();
  expect(within(table).getByText("Needs posting text.")).toBeTruthy();
});

it("only fills in a link that comes from the Inbox, and reads it when asked", async () => {
  const sent = serve({ index: indexOf([]) });
  page("/applier", { prefillPosting: "https://jobs.example/orchard" });
  const box = await screen.findByLabelText("Links to the postings");
  expect((box as HTMLTextAreaElement).value).toBe("https://jobs.example/orchard");
  expect(sent).toEqual([]);
});

it("fills in a posting that the bookmark brought, and adds it only when told", async () => {
  const known = role(9, { role: "Tide Keeper" });
  const sent = serve({ index: indexOf([]) }, () => Response.json(known, { status: 201 }));
  const saved = { link: "https://jobs.example/tide", text: `Tide Keeper\n\n${HOSTILE}` };
  render(
    <MemoryRouter initialEntries={[`/applier#save=${encodeURIComponent(JSON.stringify(saved))}`]}>
      <ApplierPageAt />
    </MemoryRouter>,
  );
  const text = (await screen.findByLabelText("Text of the posting")) as HTMLTextAreaElement;
  expect(text.value).toBe(saved.text);
  expect((screen.getByLabelText("Link to the posting") as HTMLInputElement).value).toBe(saved.link);
  expect(screen.getByText(/text of the page you were on/)).toBeTruthy();
  // The address no longer has it once authenticated data has loaded.
  await waitFor(() => expect(screen.getByTestId("address").textContent).toBe("/applier"));
  expect(sent).toEqual([]);
  fireEvent.submit(screen.getByRole("form", { name: "Add a role" }));
  expect(await screen.findByText("Tide Keeper was added.")).toBeTruthy();
  expect(sent[0]).toMatchObject({
    path: "/applications",
    body: { link: saved.link, posting: saved.text },
  });
});

it("gives the owner the bookmark to drag or copy", async () => {
  serve({ index: indexOf([]) });
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  page("/applier");
  fireEvent.click(await screen.findByRole("button", { name: "More for the tracker" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Save from LinkedIn or Handshake" }));
  const link = screen.getByRole("link", { name: "Save to Holt" });
  const address = bookmarkFor(window.location.origin);
  expect(link.getAttribute("href")).toBe(address);
  expect(fireEvent.click(link)).toBe(false);
  expect(screen.getByText(/Drag it to the bookmarks bar\./)).toBeTruthy();
  click("Copy the bookmark's address");
  expect(await screen.findByText(/^Copied\./)).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith(address);
});

it("asks for the posting's text before anything else when a link gave none", async () => {
  const unread = unreadRole(3);
  const sent = serve({ index: indexOf([unread, role(1)]), role: unread }, (_m, _p, body) =>
    role(3, body as Partial<ApplierApplication>),
  );
  page("/applier");
  fireEvent.click(await screen.findByRole("button", { name: "More for the tracker" }));
  // It is not among the roles that Prepare all takes.
  expect(
    screen.getByRole("menuitem", { name: "Prepare all: 1 role with Sonnet · High" }),
  ).toBeTruthy();
  cleanup();

  page(`/applier/roles/${unread.id}`);
  const box = await screen.findByLabelText("Text of the posting");
  expect(screen.getByRole("tab", { name: "Posting" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByRole("button", { name: /^Prepare/ })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
  fireEvent.change(screen.getByLabelText("Ask about this role"), { target: { value: "Well?" } });
  expect((screen.getByRole("button", { name: "Ask" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("tab", { name: "Posting" }));
  fireEvent.change(box, { target: { value: "We need a tide keeper." } });
  click("Save posting");
  expect(await screen.findByText("We need a tide keeper.")).toBeTruthy();
  expect(sent[0]!.body).toEqual({ posting: "We need a tide keeper." });
  expect(screen.getByRole("button", { name: /^Prepare/ })).toBeTruthy();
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

it("shows the optional columns an owner turns on, and deletes one of their own", async () => {
  const index = indexOf([
    role(1, {
      source: "A friend",
      location: "Harbor Town",
      deadline: "2027-01-15",
      latest_run: run(),
    }),
  ]);
  index.columns.push({ id: "text-1", label: "Contact", shown: true });
  const shown = {
    ...index,
    columns: index.columns.map((column) => ({ ...column, shown: true })),
  };
  const sent = serve({ index }, (method) => (method === "PUT" ? shown : index));
  page("/applier");
  fireEvent.click(await screen.findByRole("button", { name: "More for the tracker" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Change columns" }));
  click("Show the column Source");
  expect(await screen.findByRole("button", { name: "source: A friend. Change" })).toBeTruthy();
  expect(sent[0]!.body).toEqual({
    shown: ["company", "role", "status", "score", "sent", "text-1", "source"],
  });
  expect(screen.getByRole("button", { name: "location: Harbor Town. Change" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^deadline: .*2027\. Change$/ })).toBeTruthy();
  expect(screen.getByRole("cell", { name: "Sonnet · High" })).toBeTruthy();
  expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual(
    expect.arrayContaining(["Source", "Location", "Deadline", "Model used"]),
  );

  click("Delete the column Contact");
  expect(sent).toHaveLength(1);
  click("Delete");
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toMatchObject({ method: "DELETE", path: "/columns/text-1" });
});

it("flags a claim that is not in the profile, and shows documents and posting as text", async () => {
  const shown = preparedRole(3, { posting: HOSTILE });
  shown.versions = [markdownVersion({ flags: shown.versions[0]!.flags })];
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

/** A role page over a server that keeps versions, as Holt's does. */
function rolePage(over: Partial<ApplierApplication> = {}, failure?: { line: number }) {
  const shown = preparedRole(3, { latest_run: run(), ...over });
  const state = { role: shown, failure };
  const data = { index: indexOf([shown]), role: shown };
  const sent = serve(data, (_method, path, body) => {
    const { part, source } = body as { part: "resume" | "cover_letter"; source: string };
    const isCompile = path.endsWith("/compile");
    if (isCompile && state.failure !== undefined) {
      const message = "Undefined control sequence.";
      return { ok: false, error: { code: "tex", message, line: state.failure.line } };
    }
    const base = state.role.versions.find((entry) => entry.version === body["version"])!;
    const number = state.role.versions.length + 1;
    const pdf = { pages: isCompile ? 1 : null, error: null };
    const added = version({
      ...base,
      version: number,
      source: "owner",
      [part]: source,
      pdfs: { ...base.pdfs, [part]: pdf },
    });
    state.role = {
      ...state.role,
      latest_version: number,
      versions: [added, ...state.role.versions],
    };
    data.role = state.role;
    return isCompile ? { ok: true, version: number, application: state.role } : state.role;
  });
  page(`/applier/roles/${shown.id}`);
  return { sent, state, data, id: shown.id };
}
const sourceBox = (name: string) =>
  screen.getByLabelText<HTMLTextAreaElement>(`LaTeX source of the ${name}`);
const type = (name: string, value: string) =>
  fireEvent.change(sourceBox(name), { target: { value } });
const versionBox = () => screen.getByLabelText<HTMLSelectElement>("Version");

it("shows the PDF of each document, compiles an edit into a new version, and compares words", async () => {
  const { sent, id } = rolePage();
  const file = (number: number, part: string) => `/applications/${id}/versions/${number}/${part}`;
  expect(await screen.findByText(`Resume PDF: ${file(1, "resume")}/pdf`)).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Download the resume as LaTeX" }).getAttribute("href"),
  ).toBe(`${API}${file(1, "resume")}/tex`);
  expect(screen.queryByText("Compare versions")).toBeNull();
  click("Cover letter");
  expect(await screen.findByText(`Cover letter PDF: ${file(1, "cover_letter")}/pdf`)).toBeTruthy();
  click("Resume");

  const edited = sourceBox("resume").value.replace("Python", "Rust");
  type("resume", edited);
  expect(screen.getByText(/Your changes are not saved yet\./)).toBeTruthy();
  click("Compile");
  expect(await screen.findByText(`Resume PDF: ${file(2, "resume")}/pdf`)).toBeTruthy();
  expect(sent).toEqual([
    {
      method: "POST",
      path: `/applications/${id}/compile`,
      body: { version: 1, part: "resume", source: edited },
    },
  ]);
  expect(screen.getByText("Saved as version 2.")).toBeTruthy();
  expect(versionBox().value).toBe("2");
  expect(screen.queryByText(/not saved yet/)).toBeNull();

  const compare = screen.getByText("Compare versions").closest("details")!;
  compare.open = true;
  fireEvent(compare, new Event("toggle"));
  // The words come from Holt, without the commands.
  const diff = await screen.findByLabelText("Diff");
  expect(within(diff).getByText(`-${file(1, "resume")}/txt`)).toBeTruthy();
  expect(within(diff).getByText(`+${file(2, "resume")}/txt`)).toBeTruthy();
  click("Cover letter");
  expect(await screen.findByText("The cover letter is the same in both.")).toBeTruthy();
});

it("keeps the last PDF and the text when an edit does not compile, and saves it only when asked", async () => {
  const { sent, state, id } = rolePage({}, { line: 2 });
  const old = await screen.findByText(/^Resume PDF:/);
  type("resume", "\\broken");
  click("Compile");
  expect((await screen.findByRole("alert")).textContent).toContain(
    "This does not compile (line 2).",
  );
  expect(old.isConnected).toBe(true);
  expect(sourceBox("resume").value).toBe("\\broken");
  expect(versionBox().value).toBe("1");
  click("Save without a PDF");
  expect(await screen.findByText("Saved as version 2.")).toBeTruthy();
  expect(sent.at(-1)).toMatchObject({
    path: `/applications/${id}/versions`,
    body: { version: 1, part: "resume", source: "\\broken" },
  });
  expect(screen.queryByRole("button", { name: "Save without a PDF" })).toBeNull();
  expect(sourceBox("resume").value).toBe("\\broken");
  // The next compile starts from the version that was saved.
  state.failure = undefined;
  type("resume", "\\mended");
  click("Compile");
  await screen.findByText("Saved as version 3.");
  expect(sent.at(-1)!.body["version"]).toBe(2);
});

it("says why a prepared version has no PDF", async () => {
  const error = { code: "tex" as const, message: "Undefined control sequence.", line: 3 };
  const latex = version({ pdfs: { ...version().pdfs, resume: { pages: null, error } } });
  rolePage({ versions: [latex] });
  expect((await screen.findByRole("alert")).textContent).toContain(
    "This does not compile (line 3).",
  );
  expect(screen.getByRole("tab", { name: "LaTeX" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByRole("button", { name: "Save without a PDF" })).toBeNull();
});

it("opens the last working PDF after reopening a newer version without a PDF", async () => {
  const first = version();
  const edited = version({
    version: 2,
    resume: "saved without a PDF",
    pdfs: { ...first.pdfs, resume: { pages: null, error: null } },
  });
  const { id } = rolePage({ latest_version: 2, versions: [edited, first] });
  expect(
    await screen.findByText(`Resume PDF: /applications/${id}/versions/1/resume/pdf`),
  ).toBeTruthy();
  expect(screen.getByText("The PDF is from version 1.")).toBeTruthy();
  expect(sourceBox("resume").value).toBe(edited.resume);
  expect(versionBox().value).toBe("2");
});

it("asks before unsaved text is lost, and keeps it when a new version arrives", async () => {
  const answer = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { data, state } = rolePage({
    versions: [version({ version: 2 }), version()],
    latest_version: 2,
    latest_run: run({ state: "running", step: "pdf" }),
  });
  expect(await screen.findByText("Step 4 of 4: making the PDF…")).toBeTruthy();
  await screen.findByText(/^Resume PDF:/);
  type("resume", "mine");
  const leave = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leave);
  expect(leave.defaultPrevented).toBe(true);
  fireEvent.change(versionBox(), { target: { value: "1" } });
  fireEvent.click(screen.getByRole("link", { name: "← All roles" }));
  expect(answer).toHaveBeenCalledTimes(2);
  expect(sourceBox("resume").value).toBe("mine");

  // Prepare finishes meanwhile.
  data.role = {
    ...state.role,
    latest_run: run(),
    latest_version: 3,
    versions: [version({ version: 3, resume: "new" }), ...state.role.versions],
  };
  expect(await screen.findByText(/Version 3 is ready\./, {}, { timeout: 4000 })).toBeTruthy();
  expect(sourceBox("resume").value).toBe("mine");
  answer.mockReturnValue(true);
  fireEvent.change(versionBox(), { target: { value: "3" } });
  await waitFor(() => expect(sourceBox("resume").value).toBe("new"));
  answer.mockClear();
  fireEvent.click(screen.getByRole("link", { name: "← All roles" }));
  expect(answer).not.toHaveBeenCalled();
  answer.mockRestore();
});

it("shows and compares a Markdown version of before, and does not edit it", async () => {
  const versions = [
    markdownVersion({ version: 2, resume: "# Quarry Finch\n\nRebuilt it." }),
    markdownVersion(),
  ];
  rolePage({ versions, latest_version: 2 });
  expect(await screen.findByRole("heading", { name: "Quarry Finch" })).toBeTruthy();
  expect(screen.getByText(/from before Holt wrote LaTeX/)).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: /LaTeX source/ })).toBeNull();
  for (const format of ["PDF", "Markdown"]) {
    expect(screen.getByRole("link", { name: `Download the resume as ${format}` })).toBeTruthy();
  }
  const compare = screen.getByText("Compare versions").closest("details")!;
  compare.open = true;
  fireEvent(compare, new Event("toggle"));
  expect(within(await screen.findByLabelText("Diff")).getByText("+Rebuilt it.")).toBeTruthy();
});

it("takes a template of the owner's own, says what is wrong with it, and removes it", async () => {
  const context = profile();
  const builtIn = context.templates.resume;
  let answer: Response | undefined = Response.json(
    { error: "invalid_template", problems: ["There is no \\begin{document}."] },
    { status: 400 },
  );
  const sent = serve({ context }, (method, _path, body) => {
    if (answer !== undefined) return answer;
    const { name, source } = body as { name: string; source: string };
    const error = { code: "tex", message: "Undefined control sequence.", line: 4 };
    const own = { name, source, pages: null, error };
    const resume = method === "DELETE" ? builtIn : own;
    return { ...context, templates: { ...context.templates, resume } };
  });
  page("/applier/profile");
  const templates = await screen.findByRole("region", { name: "Templates" });
  expect(within(templates).getAllByText(/Choose Use my own to add a .tex file/)).toHaveLength(2);
  click("Use my own resume template");
  const file = new File(["Hello"], "Mein Lebenslauf (neu).tex");
  fireEvent.change(screen.getByLabelText("Choose a .tex file"), { target: { files: [file] } });
  const box = screen.getByLabelText<HTMLTextAreaElement>("Or paste the LaTeX");
  await waitFor(() => expect(box.value).toBe("Hello"));
  click("Save template");
  expect((await screen.findByRole("alert")).textContent).toBe("There is no \\begin{document}.");
  const broken = new File([new Uint8Array([0x63, 0xe9])], "latin.tex");
  fireEvent.change(screen.getByLabelText("Choose a .tex file"), { target: { files: [broken] } });
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("UTF-8"));
  expect(box.value).toBe("Hello");

  answer = undefined;
  click("Save template");
  expect(
    await screen.findByText(/does not compile \(line 4\)\. Edit, replace or remove/),
  ).toBeTruthy();
  expect(sent.at(-1)).toEqual({
    method: "PUT",
    path: "/templates/resume",
    body: { name: "Mein Lebenslauf -neu-.tex", source: "Hello" },
  });
  expect(sourceBox("resume template").value).toBe("Hello");
  expect(screen.getByRole("button", { name: "Save and compile" })).toBeTruthy();
  click("Remove");
  click("Remove");
  await waitFor(() =>
    expect(within(templates).getAllByText(/Choose Use my own to add a .tex file/)).toHaveLength(2),
  );
  expect(sent.at(-1)!.method).toBe("DELETE");
});

it("shows the last PDF of a template whose new source does not compile", async () => {
  const context = profile();
  const error = { code: "tex" as const, message: "Undefined control sequence.", line: 4 };
  const source = context.templates.resume.source;
  context.templates.resume = { name: "mine.tex", source, pages: 1, error };
  serve({ context });
  page("/applier/profile");
  fireEvent.click(await screen.findByRole("button", { name: "View the resume template" }));
  expect(await screen.findByText(`Resume template PDF: /templates/resume/pdf`)).toBeTruthy();
  expect(screen.getByText("The PDF is from the last version that compiled.")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("This does not compile (line 4).");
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
        ...plainMessage,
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

it("asks about a highlighted line, and stays with it for the next question", async () => {
  const shown = preparedRole(3);
  let failing = true;
  const sent = serve({ index: indexOf([shown]), role: shown }, (_method, path) => {
    if (!path.endsWith("/lines")) return shown;
    return failing ? Response.json({ error: "no_lines" }, { status: 404 }) : { start: 4, end: 5 };
  });
  page(`/applier/roles/${shown.id}`);
  fireEvent.click(await screen.findByRole("button", { name: "Discuss a line of the Resume" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/could not tell which lines/);
  failing = false;
  click("Discuss a line of the Resume");
  const box = await screen.findByLabelText("Your question, or what to change");
  expect(sent.at(-1)).toEqual({
    method: "POST",
    path: `/applications/${shown.id}/versions/1/resume/lines`,
    body: PASSAGE,
  });
  expect(screen.queryByText(/could not tell which lines/)).toBeNull();
  const selection = {
    kind: "document",
    version: 1,
    part: "resume",
    start: 4,
    end: 5,
    text: "Wind gauge",
  };
  for (const text of ["Shorter.", "Shorter still."]) {
    fireEvent.change(box, { target: { value: text } });
    click("Ask");
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(""));
    expect(sent.at(-1)!.body).toMatchObject({ text, selection });
  }
  click("Ask about the whole role");
  fireEvent.change(screen.getByLabelText("Ask about this role"), { target: { value: "Well?" } });
  click("Ask");
  await waitFor(() => expect(sent.at(-1)!.body["text"]).toBe("Well?"));
  expect(sent.at(-1)!.body).not.toHaveProperty("selection");
});

it("does not offer to discuss a PDF that is not of the saved text", async () => {
  rolePage();
  await screen.findByRole("button", { name: "Discuss a line of the Resume" });
  fireEvent.click(screen.getByRole("tab", { name: "LaTeX" }));
  fireEvent.change(screen.getByLabelText("LaTeX source of the resume"), {
    target: { value: "changed" },
  });
  fireEvent.click(screen.getByRole("tab", { name: "PDF" }));
  expect(screen.queryByRole("button", { name: "Discuss a line of the Resume" })).toBeNull();
});

describe("a suggested edit", () => {
  const EDIT: ApplierSuggestion = {
    state: "open",
    part: "resume",
    version: 1,
    start: 4,
    end: 4,
    before: "Built a gauge.",
    after: `Built ${HOSTILE} two gauges.`,
    saved_version: null,
  };
  const AT = "2026-12-17T10:00:00.000Z";
  const withEdit = (over: Partial<ApplierSuggestion> = {}) =>
    preparedRole(3, {
      messages: [
        {
          id: 7,
          author: "holt",
          text: "Here.",
          created_at: AT,
          selection: null,
          suggestion: { ...EDIT, ...over },
        },
      ],
    });
  async function open(role: ApplierApplication, onChange: () => unknown = () => ({})) {
    const sent = serve({ index: indexOf([role]), role }, onChange);
    page(`/applier/roles/${role.id}`);
    fireEvent.click(await screen.findByRole("tab", { name: "Chat" }));
    return {
      sent,
      card: screen.getByRole("region", { name: "Suggested edit of the resume" }),
    };
  }

  it("shows the lines before and after as text, and is accepted without sending any", async () => {
    const next = withEdit({ state: "accepted", saved_version: 2 });
    next.versions.unshift(version({ version: 2, source: "owner" }));
    next.latest_version = 2;
    const { sent, card } = await open(withEdit(), () => ({
      ok: true,
      version: 2,
      application: next,
    }));
    const [before, after] = card.querySelectorAll("dd");
    expect(before!.textContent).toBe(EDIT.before);
    expect(after!.textContent).toBe(EDIT.after);
    expect(card.querySelector("img")).toBeNull();
    expect(before!.querySelector("del")).toBeTruthy();
    expect(after!.querySelector("ins")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Accept" }));
    expect(await screen.findByText("Accepted. It is version 2.")).toBeTruthy();
    expect(sent).toEqual([
      { method: "POST", path: `/applications/${next.id}/suggestions/7/accept`, body: {} },
    ]);
    expect(within(card).queryByRole("button", { name: "Accept" })).toBeNull();
    expect((screen.getByLabelText("Version") as HTMLSelectElement).value).toBe("2");
  });

  it("stays open when the edit does not compile, and says why", async () => {
    const { card } = await open(withEdit(), () => ({
      ok: false,
      error: { code: "tex", message: "Undefined control sequence.", line: 4 },
    }));
    fireEvent.click(within(card).getByRole("button", { name: "Accept" }));
    expect((await within(card).findByRole("alert")).textContent).toBe(
      "Nothing was saved, because it does not compile: Undefined control sequence.",
    );
    expect(within(card).getByRole("button", { name: "Reject" })).toBeTruthy();
  });

  it("can be rejected", async () => {
    const { sent, card } = await open(withEdit(), () => withEdit({ state: "rejected" }));
    fireEvent.click(within(card).getByRole("button", { name: "Reject" }));
    expect(await screen.findByText("Rejected. Nothing was changed.")).toBeTruthy();
    expect(sent[0]!.path).toMatch(/\/suggestions\/7\/reject$/);
  });

  it("says when the lines have changed since", async () => {
    const { card } = await open(withEdit(), () =>
      Response.json({ error: "lines_changed" }, { status: 409 }),
    );
    fireEvent.click(within(card).getByRole("button", { name: "Accept" }));
    expect((await within(card).findByRole("alert")).textContent).toMatch(/have changed since/);
  });

  it("cannot be accepted when Holt refused it", async () => {
    const { card } = await open(withEdit({ state: "refused", after: "" }));
    expect(within(card).getByText(/Holt refused this edit/)).toBeTruthy();
    expect(within(card).getByText("These lines are taken out.")).toBeTruthy();
    expect(within(card).queryByRole("button")).toBeNull();
  });
});

it("takes a highlighted passage of the posting to the chat", async () => {
  const shown = preparedRole(3, { posting: "We need a tide keeper. Bring a lamp." });
  const sent = serve({ index: indexOf([shown]), role: shown }, () => shown);
  page(`/applier/roles/${shown.id}`);
  fireEvent.click(await screen.findByRole("tab", { name: "Posting" }));
  const words = screen.getByText(shown.posting).firstChild!;
  const select = (node: Node, start: number, end: number) => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    fireEvent(document, new Event("selectionchange"));
  };
  // A selection elsewhere on the page is none of its business.
  select(screen.getByRole("heading", { level: 1 }).firstChild!, 0, 5);
  expect(screen.queryByRole("button", { name: "Discuss" })).toBeNull();
  select(words, 23, 36);
  click("Discuss");
  fireEvent.change(await screen.findByLabelText("Your question, or what to change"), {
    target: { value: "Why?" },
  });
  click("Ask");
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]!.body["selection"]).toEqual({ kind: "posting", text: "Bring a lamp." });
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
  const about = await screen.findByRole("region", { name: "Experience" });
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

it("wraps a long fact and keeps it one line, saved by Enter", async () => {
  const context = profile();
  const sent = serve({ context }, () => context);
  page("/applier/profile");
  const box = (await screen.findByLabelText("Work authorization")) as HTMLTextAreaElement;
  expect(box.tagName).toBe("TEXTAREA");
  expect(box.maxLength).toBe(300);
  fireEvent.change(box, { target: { value: "Citizen.\r\nNo visa needed." } });
  expect(box.value).toBe("Citizen. No visa needed.");
  // Not cancelled would mean a line break is typed into the box.
  expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(false);
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]!.body).toEqual({
    ...context.facts,
    work_authorization: "Citizen. No visa needed.",
  });
});

it("jumps to a section of My profile without leaving the page", async () => {
  serve({ context: profile() });
  page("/applier/profile");
  const jumps = await screen.findByRole("navigation", { name: "Profile sections" });
  const sections: [string, string][] = [
    ["Key facts", "Your key facts"],
    ["Experience", "Experience"],
    ["Instructions", "Instructions"],
    ["Templates", "Templates"],
  ];
  for (const [button, heading] of sections) {
    fireEvent.click(within(jumps).getByRole("button", { name: button }));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: heading }));
  }
});

it("saves a long profile whole and refuses one that is too long, without cutting it", async () => {
  const context = profile({ documents: [] });
  const sent = serve({ context }, () => context);
  page("/applier/profile");
  fireEvent.click(await screen.findByRole("button", { name: "Write Experience" }));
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
