/** What only a phone has: its width, its back gesture and its on-screen keyboard. */
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, type To } from "react-router-dom";
import { useMediaQuery } from "./use-media-query.js";

/** The width of the phone rules in the stylesheets. */
export const PHONE = "(max-width: 640px)";
/** Less than any keyboard, and more than an address bar that comes and goes. */
const KEYBOARD_PX = 150;

export const usePhone = (): boolean => useMediaQuery(PHONE);

interface CloseWatcher {
  onclose: (() => void) | null;
  destroy: () => void;
}

/**
 * On a phone the back gesture closes what is open over the page, and does not leave the page.
 * A browser without CloseWatcher goes back, as it does without this.
 */
export function useBackCloses(open: boolean, close: () => void): void {
  const phone = usePhone();
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    const Watcher = (window as { CloseWatcher?: new () => CloseWatcher }).CloseWatcher;
    if (!open || !phone || Watcher === undefined) return undefined;
    const watcher = new Watcher();
    watcher.onclose = () => latest.current();
    return () => watcher.destroy();
  }, [open, phone]);
}

/** The state of an address that was opened from the one it leads back to. */
export const OPENED = { opened: true };

/** Leads to `to`: back in the history when it is there, so that the back gesture does not find
 * it twice. */
export function useReturn(to: To): () => void {
  const navigate = useNavigate();
  const { state } = useLocation() as { state: Partial<typeof OPENED> | null };
  return () => void (state?.opened === true ? navigate(-1) : navigate(to, { replace: true }));
}

/** Whether the on-screen keyboard is up: much less of the page is visible than has been. */
export function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return undefined;
    let width = 0;
    let tallest = 0;
    const update = () => {
      // Pinch zoom shrinks the visual viewport too.
      if (viewport.scale > 1.01) return;
      // Turned on its side, or another window: what was seen before says nothing.
      if (viewport.width !== width) {
        width = viewport.width;
        tallest = 0;
      }
      tallest = Math.max(tallest, viewport.height);
      setOpen(tallest - viewport.height > KEYBOARD_PX);
    };
    update();
    viewport.addEventListener("resize", update);
    return () => viewport.removeEventListener("resize", update);
  }, []);
  return open;
}
