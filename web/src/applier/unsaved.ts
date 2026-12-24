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

/**
 * Asks before Back leaves unsaved text. It listens from the start: a browser calls the
 * listeners of `popstate` in the order they were added, and one that comes after the router's
 * is too late to keep the page.
 */
if (typeof window !== "undefined") {
  window.addEventListener("popstate", (event) => {
    if (unsaved === 0) return;
    const next = historyIndex();
    if (!isReturning && (next === guarded || mayDropChanges())) return;
    event.stopImmediatePropagation();
    if (!isReturning) window.history.go(guarded - next);
    isReturning = !isReturning;
  });
}

/**
 * While `isUnsaved`, asks before the page is left: by closing the tab, by a link, or with Back.
 * The router can only block a move in its data mode, which Holt does not use, so links and
 * Back are caught before the router sees them.
 */
export function useUnsavedGuard(isUnsaved: boolean): void {
  useEffect(() => {
    if (!isUnsaved) return undefined;
    unsaved += 1;
    guarded = historyIndex();
    const onUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    const onClick = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (!(link instanceof HTMLAnchorElement) || link.target === "_blank") return;
      if (event.ctrlKey || event.metaKey || event.shiftKey) return;
      // A download leaves the page where it is.
      const isDownload = link.pathname.startsWith("/api/");
      if (link.origin !== window.location.origin || isDownload || mayDropChanges()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      unsaved -= 1;
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [isUnsaved]);
}
