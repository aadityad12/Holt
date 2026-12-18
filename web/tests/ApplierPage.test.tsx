// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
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
