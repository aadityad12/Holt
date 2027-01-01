// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useFitInput } from "../src/chat/fit-input.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Box({ start }: { start: string }) {
  const [text, setText] = useState(start);
  const input = useRef<HTMLTextAreaElement>(null);
  return (
    <textarea
      ref={useFitInput(input, text, 100)}
      value={text}
      onChange={(event) => setText(event.target.value)}
    />
  );
}

it("is as tall as its words from the start, up to its limit", () => {
  // jsdom has no layout: twenty pixels a line.
  vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(function (
    this: HTMLTextAreaElement,
  ) {
    return this.value.split("\n").length * 20;
  });
  render(<Box start={"one\ntwo\nthree"} />);
  const box = screen.getByRole("textbox");
  expect(box.style.height).toBe("60px");
  fireEvent.change(box, { target: { value: "one\n".repeat(30) } });
  expect(box.style.height).toBe("100px");
  fireEvent.change(box, { target: { value: "one" } });
  expect(box.style.height).toBe("20px");
});
