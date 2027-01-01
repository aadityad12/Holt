/** `/arena/setups`: the setups, each with a way to compare it with a changed one. */
import type { PageProps } from "./ArenaPage.js";
import { ArenaLink } from "./common.js";
import { FirstSteps } from "./FirstSteps.js";
import { describeRecipe, variationPath, type Catalog } from "./format.js";

/** Whether Holt lists the models of the account, and not this one. */
const isModelGone = (account: string, model: string, providers: Catalog["providers"]) =>
  providers.some(
    ({ provider, models }) =>
      provider === account &&
      !models.some(({ id, resolved_model: named }) => id === model || named === model),
  );

export function SetupsPage({ catalog }: PageProps) {
  const { recipes, providers } = catalog;
  if (recipes === null) return <p>The setups could not be loaded. Reload the page to try again.</p>;
  if (recipes.length === 0) return <FirstSteps catalog={catalog} />;
  return (
    <div className="arena-stack">
      <div className="arena-toolbar">
        <ArenaLink to="/arena/setups/new" className="btn-secondary">
          New setup
        </ArenaLink>
      </div>
      <div className="arena-frame">
        <table className="arena-table">
          <thead>
            <tr>
              <th scope="col">Setup</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {recipes.map((recipe) => {
              const detail = [
                ...describeRecipe(recipe, providers),
                ...(recipe.version > 1 ? [`version ${recipe.version}`] : []),
              ].join(" · ");
              return (
                <tr key={recipe.id} className="arena-row-link">
                  <th scope="row">
                    <ArenaLink to={`/arena/setups/${recipe.id}`}>{recipe.name}</ArenaLink>
                    {detail === "" ? null : <span className="arena-note">{detail}</span>}
                    {isModelGone(recipe.provider_account, recipe.model, providers) ? (
                      <span className="arena-broken">This model is not offered now</span>
                    ) : null}
                  </th>
                  <td className="arena-row-actions">
                    <ArenaLink
                      to={variationPath(recipe)}
                      className="btn-secondary"
                      aria-label={`Compare a variation of ${recipe.name}`}
                    >
                      Compare a variation
                    </ArenaLink>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
