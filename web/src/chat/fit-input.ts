import { useCallback, useEffect, type RefObject } from "react";

/** As tall as its words, up to `max` pixels. */
function fit(element: HTMLTextAreaElement, max: number): void {
  element.style.height = "auto";
  element.style.height = `${Math.min(element.scrollHeight, max)}px`;
}

/** Keeps a message box as tall as its words. Returns the box's ref, which also fills `input`. */
export function useFitInput(
  input: RefObject<HTMLTextAreaElement | null>,
  text: string,
  max: number,
): (element: HTMLTextAreaElement | null) => (() => void) | undefined {
  useEffect(() => {
    if (input.current !== null) fit(input.current, max);
  }, [input, text, max]);

  // And again when its width changes, as the words then wrap elsewhere. A ref, as the box comes
  // and goes. Only a new width counts: the height set here is a change of size too.
  return useCallback(
    (element) => {
      input.current = element;
      if (element === null) return undefined;
      // It may come with text in it, which then does not change.
      fit(element, max);
      if (typeof ResizeObserver === "undefined") return undefined;
      let width = element.clientWidth;
      let frame = 0;
      const observer = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        // In the next frame, so that the observer's own delivery changes no size.
        frame = requestAnimationFrame(() => {
          if (element.clientWidth === width) return;
          fit(element, max);
          width = element.clientWidth;
        });
      });
      observer.observe(element);
      return () => {
        observer.disconnect();
        cancelAnimationFrame(frame);
        input.current = null;
      };
    },
    [input, max],
  );
}
