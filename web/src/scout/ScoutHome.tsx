/** Scout's dashboard: start something, choose a pick, see who answered. */
import type {
  ChatModelChoice,
  ChatModelsResponse,
  ProjectDto,
  ScoutSummaryResponse,
  SessionsResponse,
} from "@holt/shared";
import { useMemo, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { ModelPicker } from "../components/ModelPicker.js";
import { collectPickItems } from "../pick-helpers.js";
import type { PullsState } from "../pulls/use-pulls.js";
import { Replies } from "./Replies.js";
import { StartBar } from "./StartBar.js";

export function ScoutHome({
  scout,
  sessions,
  projects,
  models,
  pulls,
  compact = false,
  onModel,
  onStarted,
  onUnauthorized,
  children,
}: {
  scout: ScoutSummaryResponse | null;
  sessions: SessionsResponse | null;
  projects: readonly ProjectDto[];
  models: ChatModelsResponse | null;
  pulls: PullsState;
  /** On a narrow screen, where the replies have a page of their own. */
  compact?: boolean;
  onModel: (choice: ChatModelChoice) => void;
  onStarted: () => Promise<void>;
  onUnauthorized: () => void;
  /** The picks. */
  children: ReactNode;
}) {
  const { state, key } = useLocation();
  const start = (state as { start?: unknown } | null)?.start;
  const picks = useMemo(() => collectPickItems(scout?.inbox ?? []), [scout]);
  const first = models?.providers[0];
  const choice =
    models?.last_choice ??
    (first === undefined
      ? null
      : { provider: first.provider, model: first.default_model, effort: first.default_effort });
  return (
    <div className="scout-home">
      <h1 className="visually-hidden">OSS Scout</h1>
      <div className="scout-start">
        <StartBar
          // Asked for again, it begins again.
          key={typeof start === "string" ? key : "start"}
          picks={picks}
          projects={projects}
          sessions={sessions}
          models={models}
          compact={compact}
          initial={typeof start === "string" ? start : ""}
          onStarted={onStarted}
          onUnauthorized={onUnauthorized}
        />
        {models === null || choice === null ? null : (
          <div className="scout-model" role="group" aria-label="Default chat model">
            <span>New chats use</span>
            <ModelPicker
              providers={models.providers}
              choice={choice}
              placement="down"
              onSelect={onModel}
            />
          </div>
        )}
      </div>
      <div className="scout-columns">
        <section className="scout-column" aria-labelledby="scout-picks-heading">
          <div className="scout-column-head">
            <h2 id="scout-picks-heading">Picks</h2>
          </div>
          {children}
        </section>
        {compact ? null : <Replies pulls={pulls} sessions={sessions?.sessions ?? []} />}
      </div>
    </div>
  );
}
