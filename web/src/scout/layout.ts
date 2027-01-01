/** What a browser remembers of Scout's screens. It is only a convenience: nothing depends on it. */
import { useCallback, useState } from "react";

function read(key: string): unknown {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

/** A value kept in this browser. `parse` makes one of whatever was found there. */
export function useKept<T>(key: string, parse: (found: unknown) => T): [T, (value: T) => void] {
  const [value, setValue] = useState(() => parse(read(key)));
  const put = useCallback(
    (next: T) => {
      setValue(next);
      try {
        window.localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Private browsing.
      }
    },
    [key],
  );
  return [value, put];
}

export interface Panes {
  chat: boolean;
  code: boolean;
  issue: boolean;
}
export type Pane = keyof Panes;

export interface BenchLayout {
  panes: Panes;
  /** The conversation's share of the width, and the code's of the height beside it. */
  chatShare: number;
  codeShare: number;
  /** The list of files beside the code. Closed until the owner opens it. */
  files: boolean;
}

const share = (value: unknown, usual: number): number =>
  typeof value === "number" && value >= 0.2 && value <= 0.8 ? value : usual;

export function parseLayout(found: unknown): BenchLayout {
  const kept = (typeof found === "object" && found !== null ? found : {}) as Partial<BenchLayout>;
  const panes = (kept.panes ?? {}) as Partial<Panes>;
  const shown = {
    chat: panes.chat !== false,
    code: panes.code !== false,
    issue: panes.issue !== false,
  };
  return {
    panes: Object.values(shown).some(Boolean) ? shown : { chat: true, code: true, issue: true },
    chatShare: share(kept.chatShare, 0.34),
    codeShare: share(kept.codeShare, 0.56),
    files: kept.files === true,
  };
}

/** Shows or hides a pane. The last one cannot be hidden. */
export function togglePane(panes: Panes, pane: Pane): Panes {
  const next = { ...panes, [pane]: !panes[pane] };
  return Object.values(next).some(Boolean) ? next : panes;
}

/** With nothing to read in it, the issue's pane stays closed until it is asked for. */
export function shownPanes(panes: Panes, bare: boolean, asked: boolean): Panes {
  if (!bare) return panes;
  const shown = { ...panes, issue: asked };
  return Object.values(shown).some(Boolean) ? shown : { ...shown, chat: true };
}

export const parseFlag = (found: unknown): boolean => found === true;

/** The issue the owner put beside a chat that did not begin with one. */
const issueSlot = (sessionId: string) => `holt:scout:issue:${sessionId}`;
export function keptIssue(sessionId: string): string | null {
  const found = read(issueSlot(sessionId));
  return typeof found === "string" ? found : null;
}
export function keepIssue(sessionId: string, key: string): void {
  try {
    window.localStorage.setItem(issueSlot(sessionId), JSON.stringify(key));
  } catch {
    // Private browsing.
  }
}
