// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DemoLabel, IS_DEMO } from "../src/components/DemoLabel.js";

afterEach(cleanup);

describe("DemoLabel", () => {
  it("is off in a build that is not the demo's", () => {
    expect(IS_DEMO).toBe(false);
  });

  it("says Demo, and what that means to a screen reader", () => {
    render(<DemoLabel />);
    expect(
      screen.getByRole("note", { name: "Demo: made-up data, nothing is sent" }),
    ).toHaveProperty("textContent", "Demo · made-up data, nothing is sent");
  });
});
