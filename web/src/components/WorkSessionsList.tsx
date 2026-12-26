import {
  isActiveSessionStatus,
  type ProjectDto,
  type ProjectRef,
  type SessionDto,
  type SessionsResponse,
} from "@holt/shared";
import { useState } from "react";
import { Link } from "react-router-dom";
import { canonicalItemKey } from "../pick-helpers.js";
import { projectPagePath } from "../use-projects.js";
import { ChevronRightIcon } from "./icons.js";
import { LoadError } from "./LoadError.js";
import { activeSessionsFirstWaiting, needsOwner, SessionRow } from "./SessionRow.js";

const RECENT_ENDED_LIMIT = 5;

type Filter = "all" | "active" | "ended" | "projects";

const FILTERS: readonly { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "ended", label: "Ended" },
  { value: "projects", label: "Projects" },
];

export interface WorkSessionsListProps {
  sessions: SessionsResponse | null;
  sessionsError: boolean;
  /** Headlines by canonical item key. */
  titles: ReadonlyMap<string, string>;
  /** null while they are not known. */
  projects?: readonly ProjectDto[] | null;
  onRetryProjects?: (() => void) | undefined;
  /** Whether there can be picks to start from. */
  picks?: boolean;
  onRetry: () => void;
}

/** Running sessions by project, by name; those without a project last. */
function byProject(
  sessions: readonly SessionDto[],
): { project: ProjectRef | null; sessions: SessionDto[] }[] {
  const groups = new Map<string, { project: ProjectRef | null; sessions: SessionDto[] }>();
  for (const session of sessions) {
    const project = session.project ?? null;
    const id = project?.id ?? "";
    const group = groups.get(id) ?? { project, sessions: [] };
    group.sessions.push(session);
    groups.set(id, group);
  }
  return [...groups.values()].sort((a, b) =>
    a.project === null || b.project === null
      ? Number(a.project === null) - Number(b.project === null)
      : a.project.name.localeCompare(b.project.name),
  );
}

export function SessionRows({
  sessions,
  titles,
  showProject,
}: {
  sessions: readonly SessionDto[];
  titles: ReadonlyMap<string, string>;
  showProject: boolean;
}) {
  return (
    <div className="row-list">
      {sessions.map((session) => (
        <SessionRow
          key={session.id}
          session={session}
          showProject={showProject}
          title={session.key === null ? undefined : titles.get(canonicalItemKey(session.key))}
        />
      ))}
    </div>
  );
}

export function WorkSessionsList({
  sessions,
  sessionsError,
  titles,
  projects = null,
  onRetryProjects,
  picks = true,
  onRetry,
}: WorkSessionsListProps) {
  const [filter, setFilter] = useState<Filter>("all");

  if (sessions === null) {
    if (sessionsError) {
      return (
        <div className="card">
          <LoadError message="Unable to load sessions." onRetry={onRetry} />
        </div>
      );
    }
    return (
      <div className="card">
        <p className="page-lead">Loading sessions…</p>
      </div>
    );
  }

  const active = activeSessionsFirstWaiting(sessions.sessions);
  const waiting = active.filter((session) => needsOwner(session.status));
  const groups = byProject(active.filter((session) => !needsOwner(session.status)));
  const ended = sessions.sessions.filter((session) => !isActiveSessionStatus(session.status));
  const recentEnded = ended.slice(0, RECENT_ENDED_LIMIT);
  const showActive = filter === "all" || filter === "active";
  const showEnded = filter === "all" || filter === "ended";
  const showProjects = filter === "all" || filter === "projects";
  // Count only rows available in each view.
  const counts: Record<Filter, number | null> = {
    all: active.length + recentEnded.length + (projects?.length ?? 0),
    active: active.length,
    ended: recentEnded.length,
    projects: projects?.length ?? null,
  };

  const historyLink = (
    <p className="work-sessions-history">
      <Link to="/history" className="feed-link">
        View history and transcripts
      </Link>
    </p>
  );

  return (
    <div className="work-sessions">
      {sessionsError ? (
        <div className="feed-notice" role="status">
          <p>Couldn&apos;t refresh sessions.</p>
        </div>
      ) : null}

      <div className="work-filters" role="group" aria-label="Work views">
        {FILTERS.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            className="work-filter"
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {label}
            {counts[value] === null ? null : (
              <>
                {" "}
                <span className="work-filter-count">{counts[value]}</span>
              </>
            )}
          </button>
        ))}
      </div>

      {filter === "projects" ? (
        <p className="work-sessions-new">
          <Link to="/new" state={{ newProject: true }} className="feed-link">
            New project
          </Link>
        </p>
      ) : null}

      {filter === "all" && active.length === 0 && recentEnded.length === 0 ? (
        <div className="card">
          <h2>No sessions yet</h2>
          <p className="page-lead">
            Start a <Link to="/new">new chat</Link>
            {picks ? (
              <>
                {" "}
                or pick an issue from <Link to="/picks">Picks</Link>
              </>
            ) : null}
            .
          </p>
        </div>
      ) : showActive && active.length === 0 ? (
        <div className="card">
          <p className="page-lead work-sessions-empty">
            No active sessions right now. Start a <Link to="/new">new chat</Link>.
          </p>
        </div>
      ) : null}

      {showActive && waiting.length > 0 ? (
        <section className="feed-section" aria-labelledby="work-waiting-heading">
          <h2 id="work-waiting-heading" className="feed-section-title">
            Waiting for you
          </h2>
          <SessionRows sessions={waiting} titles={titles} showProject />
        </section>
      ) : null}

      {(showActive ? groups : []).map(({ project, sessions: running }) => {
        const heading = `work-project-${project?.id ?? "none"}`;
        return (
          <section key={heading} className="feed-section" aria-labelledby={heading}>
            <h2 id={heading} className="feed-section-title project-heading">
              {project === null ? (
                groups.length === 1 ? (
                  "Active sessions"
                ) : (
                  "No project"
                )
              ) : (
                <Link to={projectPagePath(project.id)}>
                  {project.name}
                  <ChevronRightIcon />
                </Link>
              )}
            </h2>
            <SessionRows sessions={running} titles={titles} showProject={false} />
          </section>
        );
      })}

      {showEnded && recentEnded.length > 0 ? (
        <section className="feed-section" aria-labelledby="work-ended-heading">
          <h2 id="work-ended-heading" className="feed-section-title">
            Recent ended sessions
          </h2>
          <SessionRows sessions={recentEnded} titles={titles} showProject />
          {historyLink}
        </section>
      ) : filter === "ended" ? (
        <div className="card">
          <p className="page-lead work-sessions-empty">No recent ended sessions.</p>
          {historyLink}
        </div>
      ) : null}

      {showProjects && projects !== null && projects.length > 0 ? (
        <section className="feed-section" aria-labelledby="work-projects-heading">
          <h2 id="work-projects-heading" className="feed-section-title">
            Projects
          </h2>
          <div className="row-list">
            {projects.map((project) => {
              const running = active.filter((session) => session.project?.id === project.id).length;
              return (
                <article key={project.id} className="card session-row">
                  <div className="session-row-main">
                    <h3 className="feed-card-title">
                      <Link to={projectPagePath(project.id)} className="session-row-link">
                        {project.name}
                      </Link>
                    </h3>
                    <p className="feed-meta">
                      {project.repo === null
                        ? "Folder without a repository"
                        : project.repo === project.name
                          ? "GitHub repository"
                          : project.repo}
                    </p>
                  </div>
                  {running === 0 ? null : <span className="session-state">{running} running</span>}
                </article>
              );
            })}
          </div>
        </section>
      ) : showProjects && onRetryProjects ? (
        <LoadError message="Unable to load projects." onRetry={onRetryProjects} />
      ) : filter === "projects" ? (
        <div className="card">
          <p className="page-lead work-sessions-empty">
            {projects === null ? "Loading projects…" : "No projects yet."}
          </p>
        </div>
      ) : null}
    </div>
  );
}
