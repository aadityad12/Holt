/** The code and the issue beside a chat, one above the other. */
import type { InboxItem, PullDto, SessionDto } from "@holt/shared";
import { useMemo, useState } from "react";
import type { useChanges } from "../changes/Changes.js";
import { CodePane } from "./CodePane.js";
import { ContextPane, type ContextTab, type Place } from "./ContextPane.js";
import { keepIssue, keptIssue, type BenchLayout, type Pane } from "./layout.js";
import { repoOfSession } from "./repos.js";
import { Splitter } from "./Splitter.js";

/** The paths in a briefing's code locations, which come as text or as objects with a path. */
export function pathsOfBriefing(item: InboxItem | null): string[] {
  const briefing = item?.["briefing"] as Record<string, unknown> | null | undefined;
  const listed = briefing?.["code_locations"] ?? [];
  const found = JSON.stringify(listed).match(/[\w@.+-]+(?:\/[\w@.+-]+)+/g) ?? [];
  return [...new Set(found)].slice(0, 12);
}

export default function Bench({
  session,
  item,
  pull,
  first,
  changes,
  working,
  layout,
  view,
  onView,
  onLayout,
  onQuote,
  onUnauthorized,
}: {
  session: SessionDto;
  /** The pick the chat began with. */
  item: InboxItem | null;
  pull: PullDto | undefined;
  first: ContextTab | null;
  changes: ReturnType<typeof useChanges>;
  working: boolean;
  layout: BenchLayout;
  /** On a narrow screen the one that is shown, if it is one of these two. */
  view?: Pane;
  onView?: (view: Pane) => void;
  onLayout: (layout: BenchLayout) => void;
  onQuote: (text: string) => void;
  onUnauthorized: () => void;
}) {
  const suggested = useMemo(() => pathsOfBriefing(item), [item]);
  const narrow = view !== undefined;
  // On a narrow screen each is loaded once it is looked at, and then stays: what was typed and
  // scrolled to is still there.
  const [seen, setSeen] = useState({ code: false, issue: false });
  for (const pane of ["code", "issue"] as const) {
    const shown = narrow ? view === pane : layout.panes[pane];
    if (shown && !seen[pane]) setSeen({ ...seen, [pane]: true });
  }
  const { code, issue } = narrow ? seen : layout.panes;
  const [added, setAdded] = useState(() => keptIssue(session.id));
  const issueKey = session.key ?? pull?.item_key ?? added;
  const [goTo, setGoTo] = useState<Place | null>(null);
  const both = code && issue && !narrow;
  // With nothing to read yet, the code has the room.
  const bare = issueKey === null && pull === undefined;
  return (
    <div
      className="bench-side"
      hidden={view === "chat"}
      style={
        both
          ? {
              gridTemplateRows: bare
                ? "minmax(0, 1fr) 1px auto"
                : `minmax(0, ${layout.codeShare}fr) 1px minmax(0, ${1 - layout.codeShare}fr)`,
            }
          : undefined
      }
    >
      {code ? (
        <div className="bench-pane" hidden={narrow && view !== "code"}>
          <CodePane
            compact={narrow}
            visible={!narrow || view === "code"}
            sessionId={session.id}
            changes={changes}
            working={working}
            suggested={suggested}
            goTo={goTo}
            tree={layout.tree}
            onTree={(tree) => onLayout({ ...layout, tree })}
            onQuote={onQuote}
            onUnauthorized={onUnauthorized}
          />
        </div>
      ) : null}
      {both && bare ? (
        <div className="bench-line" />
      ) : both ? (
        <Splitter
          label="Height of the code"
          across={false}
          share={layout.codeShare}
          onShare={(codeShare) => onLayout({ ...layout, codeShare })}
        />
      ) : null}
      {issue ? (
        <div className="bench-pane" hidden={narrow && view !== "issue"}>
          <ContextPane
            session={session}
            repo={repoOfSession(session)}
            pull={pull}
            first={first}
            issueKey={issueKey}
            onIssue={(key) => {
              keepIssue(session.id, key);
              setAdded(key);
            }}
            onGoTo={(place) => {
              // Its own each time, so that the same place can be asked for again.
              setGoTo({ ...place });
              if (onView !== undefined) onView("code");
              else if (!code) onLayout({ ...layout, panes: { ...layout.panes, code: true } });
            }}
            onQuote={onQuote}
            onUnauthorized={onUnauthorized}
          />
        </div>
      ) : null}
    </div>
  );
}
