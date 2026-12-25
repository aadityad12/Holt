// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkBriefing } from "../src/components/WorkBriefing.js";

const ITEM = {
  key: "o/r#1",
  slug: "o__r__1",
  summary: "It crashes.",
  why: "It is small.",
  project_intro: "A database.",
  field: { label: "Databases", why: "You asked for it." },
  plan_steps: ["Write a test.", "Fix it."],
  briefing: { difficulty: "Medium", time_estimate: "2 h", tests: { command: "pnpm test" } },
};
const SYNC = { last_ok_at: null, last_error: null, commit: null, schema: "ok" };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("asks again after a failure, then puts the facts in one line and the plan first", async () => {
  const answers = [new Response("{}", { status: 500 }), Response.json({ item: ITEM, sync: SYNC })];
  vi.stubGlobal("fetch", async () => answers.shift());
  const { container } = render(
    <WorkBriefing slug="o__r__1" mode="draft" embedded onUnauthorized={() => undefined} />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByText("Write a test.");
  expect([...container.querySelectorAll(".work-facts dd")].map((node) => node.textContent)).toEqual(
    ["Medium", "2 h", "Databases"],
  );
  expect(screen.getAllByRole("heading", { level: 3 }).map((node) => node.textContent)).toEqual([
    "Plan",
    "Summary",
    "Tests",
    "Why this one",
    "Why this field",
    "About the project",
  ]);
});
