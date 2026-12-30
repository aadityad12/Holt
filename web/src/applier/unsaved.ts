import { useEffect } from "react";

const QUESTION = "Your changes are not saved. Leave them?";

/** Asks before text that is not saved anywhere is lost. */
export const mayDropChanges = (): boolean => window.confirm(QUESTION);

const historyIndex = (): number => (window.history.state as { idx?: number } | null)?.idx ?? 0;

/** The place in the history of the page with unsaved text. */
let guarded = 0;
/** How many texts on the page are unsaved. */
let unsaved = 0;
let isReturning = false;

const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();

const onDocumentClick = (event: MouseEvent) => {
  if (unsaved === 0) return;
  const link = (event.target as Element | null)?.closest?.("a[href]");
  if (!(link instanceof HTMLAnchorElement) || link.target === "_blank") return;
  if (event.ctrlKey || event.metaKey || event.shiftKey) return;
  // A download leaves the page where it is.
  const isDownload = link.pathname.startsWith("/api/");
  if (link.origin !== window.location.origin || isDownload || mayDropChanges()) return;
  event.preventDefault();
  event.stopPropagation();
};

/**
 * Asks before Back leaves unsaved text. It listens from the start: a browser calls the
 * listeners of `popstate` in the order they were added, and one that comes after the router's
 * is too late to keep the page.
 */
if (typeof window !== "undefined") {
  window.addEventListener("popstate", (event) => {
    if (unsaved === 0) {
      isReturning = false;
      return;
    }
    const next = historyIndex();
    if (isReturning) {
      isReturning = false;
      return;
    }
    if (next === guarded || mayDropChanges()) return;
    event.stopImmediatePropagation();
    const delta = guarded - next;
    if (delta !== 0) {
      isReturning = true;
      window.history.go(delta);
    }
  });
}

/**
 * While `isUnsaved`, asks before the page is left: by closing the tab, by a link, or with Back.
 * Uses a single ref-counted listener pair so multiple active editors never show duplicate dialogs.
 */
export function useUnsavedGuard(isUnsaved: boolean): void {
  useEffect(() => {
    if (!isUnsaved) return undefined;
    if (unsaved === 0) {
      window.addEventListener("beforeunload", onBeforeUnload);
      document.addEventListener("click", onDocumentClick, true);
    }
    unsaved += 1;
    guarded = historyIndex();
    return () => {
      unsaved -= 1;
      if (unsaved === 0) {
        isReturning = false;
        window.removeEventListener("beforeunload", onBeforeUnload);
        document.removeEventListener("click", onDocumentClick, true);
      }
    };
  }, [isUnsaved]);
}
