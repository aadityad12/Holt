import { vi } from "vitest";

/** A phone of 390 by 844 px for what asks: media queries, the back gesture and the keyboard. */
export function stubPhone() {
  const watchers: { onclose: (() => void) | null; destroy: () => void }[] = [];
  class CloseWatcher {
    onclose: (() => void) | null = null;
    destroy = vi.fn();
    constructor() {
      watchers.push(this);
    }
  }
  const viewport = Object.assign(new EventTarget(), {
    width: 390,
    height: 844,
    scale: 1,
    offsetTop: 0,
  });
  vi.stubGlobal("CloseWatcher", CloseWatcher);
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(max-width: 640px)" || query === "(pointer: coarse)",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  const resizeTo = (width: number, height: number) => {
    Object.assign(viewport, { width, height });
    viewport.dispatchEvent(new Event("resize"));
  };
  return { watchers, resizeTo };
}
