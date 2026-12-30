// A list of the composer stays inside the window; on a phone the CSS makes it a sheet.
// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Menu, Option } from "../src/components/ModelPicker.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;

/** Opens a 304 by 360 list from a button, in a window of 800 by 600. */
function open(x: number, y: number, placement: "up" | "down") {
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.className === "model-picker-popover" ? rect(x, 0, 304, 360) : rect(x, y, 100, 40);
  });
  const menu = (isOpen: boolean) => (
    <Menu
      label="Choose permission"
      listLabel="Permission"
      text="Read"
      open={isOpen}
      onOpen={() => {}}
      disabled={false}
      placement={placement}
    >
      <Option name="Read" selected onPick={() => {}} />
    </Menu>
  );
  render(menu(true));
  return screen.getByRole("listbox").parentElement!.style;
}

describe("Menu placement", () => {
  it("opens to the other side when that has more room, and scrolls within it", () => {
    const style = open(20, 250, "up");
    expect(style.bottom).toBe("auto");
    expect(style.top).toBe("48px");
    expect(style.maxHeight).toBe("294px");
  });

  it("keeps the asked side when the list fits there", () => {
    const style = open(20, 500, "up");
    expect(style.top).toBe("auto");
    expect(style.bottom).toBe("48px");
    expect(style.maxHeight).toBe("360px");
  });

  it("does not pass the right edge", () => {
    // 800 wide, less the list and the gap, measured from the button's control at 650.
    expect(open(650, 500, "up").left).toBe("-162px");
  });

  it("leaves a phone's sheet to the style sheet", () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    expect(open(20, 250, "up").cssText).toBe("");
  });
});
