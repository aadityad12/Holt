/** The Arena pages: the same task given to several setups, how good each is and what it costs. */
import type { ArenaMatchesResponse } from "@holt/shared";
import { useCallback } from "react";
import { NavLink, Route, Routes, useLocation } from "react-router-dom";
import { ApiResponseError, fetchChatModels } from "../api.js";
import { fetchArenaMatches, fetchArenaRecipes, fetchArenaTasks } from "../api/arena.js";
import { LoadError } from "../components/LoadError.js";
import {
  ArenaLink,
  isActive,
  Loading,
  refusalText,
  useLoad,
  type AuthProps,
  type Loaded,
} from "./common.js";
import type { Catalog } from "./format.js";
import { MatchPage } from "./MatchPage.js";
import { NewMatch } from "./NewMatch.js";
import { NewTask } from "./NewTask.js";
import { ResultsPage } from "./ResultsPage.js";
import { RunPage } from "./RunPage.js";
import { EditSetup, NewSetup } from "./SetupEditor.js";
import { SetupsPage } from "./SetupsPage.js";
import { TaskPage, TasksPage } from "./TasksPage.js";
import "../styles/arena.css";

/** What every Arena page has at hand. */
export interface PageProps extends AuthProps {
  catalog: Catalog;
  matches: Loaded<ArenaMatchesResponse>;
  /** After a task or setup was made, changed or deleted. */
  updateCatalog: (change: Partial<Catalog>) => void;
}

async function loadCatalog(options: {
  signal: AbortSignal;
  onUnauthorized: () => void;
}): Promise<Catalog> {
  const [tasks, recipes, models] = await Promise.allSettled([
    fetchArenaTasks(options),
    fetchArenaRecipes(options),
    fetchChatModels(options),
  ]);
  // One of the two missing still leaves results to read; both missing is no Arena.
  if (tasks.status === "rejected" && recipes.status === "rejected") throw recipes.reason;
  return {
    tasks: tasks.status === "fulfilled" ? tasks.value.tasks : null,
    recipes: recipes.status === "fulfilled" ? recipes.value.recipes : null,
    providers: models.status === "fulfilled" ? models.value.providers : [],
  };
}

/** A match that runs or stops changes by itself, and a waiting one may start by itself. */
const isChanging = ({ matches, waiting = [] }: ArenaMatchesResponse) =>
  waiting.length > 0 || matches.some(isActive);

export function ArenaPage({ onUnauthorized }: AuthProps) {
  const { pathname } = useLocation();
  const load = useCallback(
    (signal: AbortSignal) => loadCatalog({ signal, onUnauthorized }),
    [onUnauthorized],
  );
  const { data: catalog, failure, reload: reloadCatalog, setData: setCatalog } = useLoad(load);
  const loadMatches = useCallback(
    (signal: AbortSignal) => fetchArenaMatches({ signal, onUnauthorized }),
    [onUnauthorized],
  );
  const isTab = /^\/arena(?:\/tasks|\/setups)?\/?$/.test(pathname);
  // The tabs, a new match and a task show something of the matches. The other pages do not.
  const hasMatches = isTab || /^\/arena\/(?:new|tasks\/(?!new\/?$)[^/]+)\/?$/.test(pathname);
  const matches = useLoad(loadMatches, isChanging, hasMatches ? pathname : null);

  const running = matches.data?.matches.find(isActive);
  if (catalog === undefined) {
    const isAbsent = failure instanceof ApiResponseError && failure.status === 404;
    return (
      <section className="arena-page" aria-labelledby="arena-heading">
        <h1 id="arena-heading" className="page-title">
          Arena
        </h1>
        {failure === undefined ? (
          <Loading>Loading Arena…</Loading>
        ) : isAbsent ? (
          <p className="page-lead">Arena is not available on this Holt.</p>
        ) : (
          <LoadError
            message={refusalText(failure, "Unable to load Arena.")}
            onRetry={reloadCatalog}
          />
        )}
      </section>
    );
  }
  const props: PageProps = {
    catalog,
    matches,
    updateCatalog: (change) => setCatalog({ ...catalog, ...change }),
    onUnauthorized,
  };
  const isResults = /^\/arena\/?$/.test(pathname);
  return (
    <div className="arena-page">
      {isTab ? (
        <>
          <div className="arena-head">
            <h1 className="page-title">Arena</h1>
            <div className="arena-actions">
              {running === undefined || isResults ? null : (
                <ArenaLink to={`/arena/${running.id}`}>Match running</ArenaLink>
              )}
              {/* Before the first match, the page below has it. Without a setup, it leads nowhere. */}
              {(isResults && matches.data?.matches.length === 0) ||
              catalog.recipes?.length === 0 ? null : (
                <ArenaLink to="/arena/new" className="btn-primary">
                  New match
                </ArenaLink>
              )}
            </div>
          </div>
          <nav className="page-tabs" aria-label="Arena">
            <NavLink to="/arena" end className="page-tab">
              Results
            </NavLink>
            <NavLink to="/arena/tasks" className="page-tab">
              Tasks
            </NavLink>
            <NavLink to="/arena/setups" className="page-tab">
              Setups
            </NavLink>
          </nav>
        </>
      ) : null}
      <Routes>
        <Route index element={<ResultsPage {...props} />} />
        <Route path="new" element={<NewMatch {...props} />} />
        <Route path="tasks" element={<TasksPage {...props} />} />
        <Route path="tasks/new" element={<NewTask {...props} />} />
        <Route path="tasks/:id" element={<TaskPage {...props} />} />
        <Route path="setups" element={<SetupsPage {...props} />} />
        <Route path="setups/new" element={<NewSetup {...props} />} />
        <Route path="setups/:id" element={<EditSetup {...props} />} />
        <Route path=":id" element={<MatchPage {...props} />} />
        <Route path=":id/runs/:runId" element={<RunPage {...props} />} />
        <Route
          path="*"
          element={
            <p>
              Page not found. <ArenaLink to="/arena">Go to the results</ArenaLink>
            </p>
          }
        />
      </Routes>
    </div>
  );
}
