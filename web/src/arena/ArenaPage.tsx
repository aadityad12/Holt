/** The Arena pages: the same task given to two or more setups, and which did best. */
import { useCallback } from "react";
import { Link, Route, Routes } from "react-router-dom";
import { ApiResponseError, fetchArenaRecipes, fetchArenaTasks, fetchChatModels } from "../api.js";
import { LoadFailure, Loading, useLoad, type AuthProps } from "./common.js";
import type { Catalog } from "./format.js";
import { MatchPage } from "./MatchPage.js";
import { NewMatch } from "./NewMatch.js";
import { EditSetup, NewSetup } from "./NewSetup.js";
import { Overview } from "./Overview.js";
import { SetupsPage } from "./SetupsPage.js";
import "../styles/arena.css";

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

export function ArenaPage({ onUnauthorized }: AuthProps) {
  const load = useCallback(
    (signal: AbortSignal) => loadCatalog({ signal, onUnauthorized }),
    [onUnauthorized],
  );
  const { data: catalog, failure, reload, setData } = useLoad(load);

  if (catalog === undefined) {
    const absent = failure instanceof ApiResponseError && failure.status === 404;
    return (
      <section className="arena-page" aria-labelledby="arena-loading">
        <h1 id="arena-loading" className="page-title">
          Arena
        </h1>
        {failure === undefined ? (
          <Loading>Loading Arena…</Loading>
        ) : absent ? (
          <p className="page-lead">Arena is not available on this Holt.</p>
        ) : (
          <LoadFailure failure={failure} fallback="Unable to load Arena." onRetry={reload} />
        )}
      </section>
    );
  }
  const props = { catalog, onUnauthorized };
  return (
    <div className="arena-page">
      <Routes>
        <Route index element={<Overview {...props} />} />
        <Route path="new" element={<NewMatch {...props} />} />
        <Route path="setups" element={<SetupsPage catalog={catalog} />} />
        <Route
          path="setups/new"
          element={
            <NewSetup
              {...props}
              onAdded={(recipe) =>
                setData({ ...catalog, recipes: [...(catalog.recipes ?? []), recipe] })
              }
            />
          }
        />
        <Route
          path="setups/:id"
          element={
            <EditSetup
              {...props}
              onUpdated={(recipe) =>
                setData({
                  ...catalog,
                  recipes: (catalog.recipes ?? []).map((entry) =>
                    entry.id === recipe.id ? recipe : entry,
                  ),
                })
              }
            />
          }
        />
        <Route path=":id" element={<MatchPage {...props} />} />
        <Route
          path="*"
          element={
            <p>
              Page not found. <Link to="/arena">All matches</Link>
            </p>
          }
        />
      </Routes>
    </div>
  );
}
