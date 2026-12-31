/** `/arena/setups`: the setups, and whether each can run now. */
import type { PageProps } from "./ArenaPage.js";
import { ArenaLink } from "./common.js";
import { describeRecipe, formatDuration } from "./format.js";
import { useReadiness } from "./NewMatch.js";

export function SetupsPage({ catalog, onUnauthorized }: PageProps) {
  // No task is chosen here, so the first one stands for a short run.
  const task = catalog.tasks?.[0];
  const { reasonOf } = useReadiness(catalog.recipes, task?.id ?? "", [], onUnauthorized);
  const recipes = catalog.recipes ?? [];
  return (
    <div className="arena-stack">
      <div className="arena-filter">
        <p className="arena-lead">
          A setup is a model, how hard it thinks, and any instructions, skills or helpers it gets.
        </p>
        <ArenaLink to="/arena/setups/new" className="btn-secondary">
          Add a setup
        </ArenaLink>
      </div>
      {recipes.length === 0 ? (
        <p>
          {catalog.recipes === null
            ? "The setups could not be loaded. Reload the page to try again."
            : "There are no setups yet. Add two to compare them."}
        </p>
      ) : (
        <div className="arena-frame">
          <table className="arena-table arena-table--setups">
            <thead>
              <tr>
                <th scope="col">Setup</th>
                <th scope="col">Can it run now?</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {recipes.map((recipe) => {
                const reason = reasonOf(`${recipe.id}@${recipe.version}`);
                return (
                  <tr key={recipe.id} className="arena-row-link">
                    <th scope="row">
                      <ArenaLink to={`/arena/setups/${recipe.id}`}>{recipe.name}</ArenaLink>
                      <span className="arena-note">
                        {[
                          ...describeRecipe(recipe, catalog.providers),
                          ...(recipe.version > 1 ? [`version ${recipe.version}`] : []),
                        ].join(" · ")}
                      </span>
                    </th>
                    <td>
                      {reason === undefined ? (
                        <span className="arena-quiet">Not known</span>
                      ) : (
                        <span className="arena-ready" data-ready={reason === null}>
                          {reason ?? "Ready"}
                        </span>
                      )}
                    </td>
                    <td className="arena-row-actions">
                      <ArenaLink
                        to={`/arena/setups/new?copy=${recipe.id}`}
                        className="btn-secondary"
                        aria-label={`Duplicate ${recipe.name}`}
                      >
                        Duplicate
                      </ArenaLink>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {recipes.length === 0 || task === undefined ? null : (
        <p className="arena-note">
          Checked for a run of up to {formatDuration(task.time_limit_seconds * 1000)}. A longer task
          can need a newer sign-in. New match checks the task you choose.
        </p>
      )}
    </div>
  );
}
