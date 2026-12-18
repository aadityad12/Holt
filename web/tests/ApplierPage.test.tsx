// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { ApplierPage } from "../src/applier/ApplierPage.js";

const ID = "8e718c66-f784-4c6f-9906-0ec20c9e927f";
const API = "/api/applier";
const DETAIL = `${API}/applications/${ID}`;
const V1 = {
  version: 1,
  source: "agent",
  created_at: "2026-12-17T10:00:00.000Z",
  resume: "# Quarry Finch\n\nCalibrated the wind gauge.",
  cover_letter: "Hello Brindle Comet Cartography.",
  choices: [
    { document: "unknown-clouds.md", item: "Cloud mapping", reason: "The posting asks for it." },
  ],
  missing_documents: ["unknown-clouds.md"],
};

function page(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/applier/*" element={<ApplierPage onUnauthorized={vi.fn()} />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("flags missing source documents alongside the pasted posting, without loading remote images", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) =>
      Response.json(
        path === DETAIL
          ? {
              id: ID,
              date: "2026-12-17",
              company: "Brindle Comet Cartography",
              role: "Cloud Orchard Technician",
              status: "drafting",
              posting: "Maintain a floating orchard.",
              latest_run: null,
              versions: [
                { ...V1, resume: V1.resume + "\n\n![Sky](https://orchard.invalid/pixel)" },
              ],
            }
          : { applications: [], providers: ["orchard"] },
      ),
    ),
  );
  page(`/applier/applications/${ID}`);
  expect(await screen.findByText("Missing context document unknown-clouds.md")).toBeTruthy();
  expect(screen.getByText("Maintain a floating orchard.")).toBeTruthy();
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.getByRole("link", { name: "Export resume as PDF" }).getAttribute("href")).toBe(
    `${DETAIL}/versions/1/resume/pdf`,
  );
});

it("saves an edit as a new version and shows the diff in either direction", async () => {
  const application = {
    id: ID,
    date: "2026-12-17",
    company: "Brindle Comet Cartography",
    role: "Cloud Orchard Technician",
    status: "drafting",
    posting: "Maintain a floating orchard.",
    latest_run: null,
    versions: [V1],
  };
  const fetch = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === `${DETAIL}/versions` && options?.method === "POST") {
      const draft = JSON.parse(String(options.body)) as Pick<
        typeof V1,
        "resume" | "cover_letter" | "choices"
      >;
      return Response.json({
        ...application,
        versions: [{ ...V1, ...draft, version: 2, source: "owner" }, V1],
      });
    }
    return Response.json(
      path === DETAIL ? application : { applications: [], providers: ["orchard"] },
    );
  });
  vi.stubGlobal("fetch", fetch);
  page(`/applier/applications/${ID}`);
  fireEvent.click(await screen.findByRole("button", { name: "Edit version" }));
  fireEvent.change(screen.getByLabelText("Resume Markdown"), {
    target: { value: "# Quarry Finch\n\nRebuilt the wind gauge." },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save new version" }));

  expect(await screen.findByRole("heading", { name: "Compare versions" })).toBeTruthy();
  const diff = screen.getByLabelText("Diff");
  expect(within(diff).getByText("-Calibrated the wind gauge.")).toBeTruthy();
  expect(within(diff).getByText("+Rebuilt the wind gauge.")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Version"), { target: { value: "1" } });
  expect(screen.getByText("Calibrated the wind gauge.", { exact: true })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("From"), { target: { value: "2" } });
  fireEvent.change(screen.getByLabelText("To"), { target: { value: "1" } });
  expect(
    within(screen.getByLabelText("Diff")).getByText("+Calibrated the wind gauge."),
  ).toBeTruthy();
});

const APPLICATION = {
  id: ID,
  date: "2026-12-17",
  company: "Brindle Comet Cartography",
  role: "Cloud Orchard Technician",
  status: "drafting",
  posting: "Maintain a floating orchard.",
  latest_run: null,
  versions: [V1],
};
const LIMIT = 1024 * 1024;

it("lists unusable library files with the reason and removes one after confirmation", async () => {
  const documents = [
    { name: "glass orchard.md", text: "Built a seed sorter." },
    { name: "huge.md", error: "too_large" },
    { name: "latin1.md", error: "not_utf8" },
  ];
  const fetch = vi.fn(async (_path: string, options?: RequestInit) => {
    if (options?.method === "DELETE") {
      const { name } = JSON.parse(String(options.body)) as { name: string };
      return Response.json({
        documents: documents.filter((entry) => entry.name !== name),
        size: { bytes: 400, limit: LIMIT },
      });
    }
    return Response.json({ documents, size: { bytes: 400, limit: LIMIT } });
  });
  vi.stubGlobal("fetch", fetch);
  page("/applier/context");
  expect(await screen.findByText("cannot be used: larger than 64 KiB.")).toBeTruthy();
  expect(screen.getByText("cannot be used: not UTF-8 text.")).toBeTruthy();
  // A flagged file is never opened in the editor.
  expect(screen.queryByRole("button", { name: "huge.md" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Remove huge.md" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove file" }));
  expect(await screen.findByText("Document removed.")).toBeTruthy();
  expect(screen.queryByText("huge.md")).toBeNull();
  expect(fetch).toHaveBeenLastCalledWith(
    `${API}/context`,
    expect.objectContaining({ method: "DELETE", body: JSON.stringify({ name: "huge.md" }) }),
  );
});

it("warns as the library nears what one draft can carry, and alerts past it", async () => {
  let bytes = Math.round(LIMIT * 0.85);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        documents: [{ name: "log.md", text: "Fictional log." }],
        size: { bytes, limit: LIMIT },
      }),
    ),
  );
  page("/applier/context");
  expect(
    await screen.findByText(
      "The library uses 85% of what one draft can carry. A long posting may not fit.",
    ),
  ).toBeTruthy();
  cleanup();
  bytes = LIMIT + 1;
  page("/applier/context");
  expect((await screen.findByText(/larger than one draft can carry/)).getAttribute("role")).toBe(
    "alert",
  );
});

it("explains why the last run failed from its reason code", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) =>
      Response.json(
        path === DETAIL
          ? {
              ...APPLICATION,
              latest_run: {
                id: "1c1a3e0f-6a51-4c55-9a39-0c7e2f6a9a10",
                state: "failed",
                provider: "orchard",
                reason: "timeout",
              },
            }
          : { applications: [], providers: ["orchard"] },
      ),
    ),
  );
  page(`/applier/applications/${ID}`);
  expect(
    await screen.findByText(
      "The draft could not be saved. The provider did not finish within 5 minutes.",
    ),
  ).toBeTruthy();
});

it("shows the context_too_large refusal when a draft cannot fit", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, options?: RequestInit) => {
      if (options?.method === "POST") {
        return Response.json({ error: "context_too_large" }, { status: 409 });
      }
      return Response.json(
        path === DETAIL ? APPLICATION : { applications: [], providers: ["orchard"] },
      );
    }),
  );
  page(`/applier/applications/${ID}`);
  fireEvent.click(await screen.findByRole("button", { name: "Draft again" }));
  expect(
    await screen.findByText(
      "The context library and posting are too large for one draft. Shorten or remove documents.",
    ),
  ).toBeTruthy();
});

it("resets the compared pair to the two latest versions when a new one is saved", async () => {
  const v2 = { ...V1, version: 2, source: "owner", resume: "# Quarry Finch\n\nRebuilt it." };
  let versions = [v2, V1];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, options?: RequestInit) => {
      if (path === `${DETAIL}/versions` && options?.method === "POST") {
        versions = [{ ...v2, version: 3, resume: "# Quarry Finch\n\nTuned it." }, ...versions];
      }
      return Response.json(
        path.startsWith(DETAIL)
          ? { ...APPLICATION, versions }
          : { applications: [], providers: ["orchard"] },
      );
    }),
  );
  page(`/applier/applications/${ID}`);
  const from = (await screen.findByLabelText("From")) as HTMLSelectElement;
  fireEvent.change(from, { target: { value: "2" } });
  fireEvent.change(screen.getByLabelText("To"), { target: { value: "1" } });
  fireEvent.click(screen.getByRole("button", { name: "Edit version" }));
  fireEvent.click(screen.getByRole("button", { name: "Save new version" }));
  await waitFor(() => {
    expect((screen.getByLabelText("To") as HTMLSelectElement).value).toBe("3");
  });
  expect((screen.getByLabelText("From") as HTMLSelectElement).value).toBe("2");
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
