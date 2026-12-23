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
  const cells = (row: HTMLElement) => within(row).getAllByRole("cell");
  // The row says once that its sample is too small.
  expect(cells(nine!)[0]!.textContent).toBe("9too few");
  expect(within(nine!).getAllByText(/too few/)).toHaveLength(1);
  expect(cells(nine!)[1]!.textContent).toBe("5 of 9");
  expect(cells(ten!)[0]!.textContent).toBe("10");
  expect(cells(ten!)[1]!.textContent).toBe("5 of 10likely 24% to 76%");
  // A figure with a smaller sample than its row says so itself.
  expect(cells(ten!)[3]!.textContent).toContain("$0.75");
  expect(cells(ten!)[3]!.textContent).toContain("price unknown for 2 more PRs");
  expect(cells(ten!)[3]!.textContent).toContain("too few (3 PRs)");
  expect(cells(ten!)[4]!.textContent).toBe("20 minmostly 15 min to 23 min");
  expect(screen.queryByText(/best|better|winner/i)).toBeNull();

  expect(screen.queryByText("Review rounds")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show other figures" }));
  const more = screen.getAllByRole("row")[4]!;
  const figure = (name: string) =>
    within(more).getByText(name).parentElement!.querySelector("dd")!.textContent;
  expect(figure("Changes requested")).toBe("unknown");
  expect(figure("Review rounds")).toContain("unknown");
  expect(figure("Cost per session")).toContain("price unknown for 1");
  expect(figure("Tokens per session")).toBe("1.2Kmostly 900 to 1.4K");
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
  fireEvent.click(screen.getByRole("button", { name: "Model and task" }));
  expect(screen.getByText(/draft · test/)).toBeDefined();
  expect(screen.getByRole("link", { name: "Download CSV" }).getAttribute("href")).toBe(
    "/api/evaluations.csv",
  );

  fireEvent.click(screen.getByRole("button", { name: "Update results" }));
  expect(await screen.findByText("Results updated.")).toBeDefined();
  expect(fetch).toHaveBeenLastCalledWith(
    "/api/evaluations/rebuild",
    expect.objectContaining({ method: "POST" }),
  );
});
