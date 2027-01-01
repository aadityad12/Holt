/** The code and the issue beside a chat, one above the other. */
import type { InboxItem, PullDto, SessionDto } from "@holt/shared";
import { useMemo, useState } from "react";
import type { useChanges } from "../changes/Changes.js";
import { CodePane } from "./CodePane.js";
import type { Place } from "../github/Conversation.js";
import type { Handoff } from "../pulls/handoff.js";
import { ContextPane, type ContextTab } from "./ContextPane.js";
import type { BenchLayout, Pane } from "./layout.js";
import { repoOfSession } from "./repos.js";
import { shareStyle, Splitter } from "./Splitter.js";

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
  named,
  bare,
  changes,
  working,
  rests,
  layout,
  view,
  onView,
  onLayout,
  onNamed,
  onQuote,
  onHandoff,
  onPullsChanged,
  onUnauthorized,
}: {
  session: SessionDto;
  /** The pick the chat began with. */
  item: InboxItem | null;
  pull: PullDto | undefined;
  first: ContextTab | null;
  /** The issue or pull request the owner named for the chat. */
  named: string | null;
  /** There is nothing to read beside the code yet, so the code has the room. */
  bare: boolean;
  changes: ReturnType<typeof useChanges>;
  working: boolean;
  /** The chat has ended or waits for the owner. Null while that is not known. */
  rests: boolean | null;
  layout: BenchLayout;
  /** On a narrow screen the one that is shown, if it is one of these two. */
  view?: Pane;
  onView?: (view: Pane) => void;
  onLayout: (layout: BenchLayout) => void;
  onNamed: (key: string) => void;
  onQuote: (text: string) => void;
  onHandoff: (pull: PullDto, handoff: Handoff) => Promise<void> | void;
  onPullsChanged?: (() => void) | undefined;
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
  const issueKey = session.key ?? pull?.item_key ?? named;
  const [goTo, setGoTo] = useState<Place | null>(null);
  const both = code && issue && !narrow;
  return (
    <div
      className="bench-side"
      hidden={view === "chat"}
      data-split={both ? (bare ? "bare" : "share") : undefined}
      style={both && !bare ? shareStyle(layout.codeShare) : undefined}
    >
      {code ? (
        <div className="bench-pane" hidden={narrow && view !== "code"}>
          <CodePane
            compact={narrow}
            visible={!narrow || view === "code"}
            sessionId={session.id}
            changes={changes}
            working={working}
            rests={rests}
            suggested={suggested}
            goTo={goTo}
            tree={layout.files}
            onTree={(files) => onLayout({ ...layout, files })}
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
            onIssue={onNamed}
            onGoTo={(place) => {
              // Its own each time, so that the same place can be asked for again.
              setGoTo({ ...place });
              if (onView !== undefined) onView("code");
              else if (!code) onLayout({ ...layout, panes: { ...layout.panes, code: true } });
            }}
            onQuote={onQuote}
            onHandoff={onHandoff}
            onPullsChanged={onPullsChanged}
            onUnauthorized={onUnauthorized}
          />
        </div>
      ) : null}
    </div>
  );
}
