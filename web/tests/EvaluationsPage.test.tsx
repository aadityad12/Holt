// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { EvaluationsPage } from "../src/components/EvaluationsPage.js";
import { EVALUATIONS } from "./fixtures/evaluations.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows counts for sparse samples and 95% intervals from ten observations", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(EVALUATIONS)),
  );
  render(
    <MemoryRouter initialEntries={["/evaluations"]}>
      <EvaluationsPage onUnauthorized={vi.fn()} />
    </MemoryRouter>,
  );
  await screen.findByRole("table");
  const [, nine, ten] = screen.getAllByRole("row");
  const nineTests = within(nine!).getAllByRole("cell")[1]!;
  const tenTests = within(ten!).getAllByRole("cell")[1]!;
  expect(nineTests.textContent).toContain("5 of 9");
  expect(nineTests.textContent).toContain("n = 9 · too few");
  expect(nineTests.textContent).not.toContain("%");
  expect(tenTests.textContent).toContain("5 of 10");
  expect(tenTests.textContent).toContain("95% interval 24% to 76%");
  expect(tenTests.textContent).not.toContain("too few");
  expect(within(ten!).getAllByRole("cell")[6]!.textContent).toContain("n/a");
  expect(within(ten!).getByText("Price unknown for 1")).toBeDefined();
  expect(within(ten!).getByText(/IQR 900 to 1,400/)).toBeDefined();
});

it("switches the grouping, rebuilds through the owner API, and links to the CSV", async () => {
  const fetch = vi.fn(async () => Response.json(EVALUATIONS));
  vi.stubGlobal("fetch", fetch);
  render(
    <MemoryRouter initialEntries={["/evaluations"]}>
      <EvaluationsPage onUnauthorized={vi.fn()} />
    </MemoryRouter>,
  );
  await screen.findByRole("table");
  fireEvent.click(screen.getByRole("button", { name: "Project mode and task kind" }));
  expect(screen.getByText("draft / test")).toBeDefined();
  expect(screen.getByRole("link", { name: "Download CSV" }).getAttribute("href")).toBe(
    "/api/evaluations.csv",
  );

  fireEvent.click(screen.getByRole("button", { name: "Rebuild outcomes" }));
  expect(await screen.findByText("Outcomes rebuilt.")).toBeDefined();
  expect(fetch).toHaveBeenLastCalledWith(
    "/api/evaluations/rebuild",
    expect.objectContaining({ method: "POST" }),
  );
});
