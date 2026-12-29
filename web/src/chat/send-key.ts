import type { KeyboardEvent as ReactKeyboardEvent } from "react";

const isTouchDevice = (): boolean =>
  typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

/** Enter sends, and with Shift or Alt it is a new line. On a phone it is always a new line. */
export function isSendKey(event: ReactKeyboardEvent): boolean {
  if (event.key !== "Enter" || event.nativeEvent.isComposing) return false;
  return event.ctrlKey || event.metaKey || (!isTouchDevice() && !event.shiftKey && !event.altKey);
}
