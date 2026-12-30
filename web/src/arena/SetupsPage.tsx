/** `/arena/setups`: view configured setups and open any setup to edit as a new version. */
import { Link } from "react-router-dom";
import { describeRecipe, plural, type Catalog } from "./format.js";

export function SetupsPage({ catalog }: { catalog: Catalog }) {
  const recipes = catalog.recipes ?? [];
  return (
    <section aria-labelledby="arena-setups-heading">
      <p>
        <Link to="/arena" className="arena-back">
          All matches
        </Link>
      </p>
      <div className="arena-head">
        <h1 id="arena-setups-heading" className="page-title">
          Setups
        </h1>
        <Link to="/arena/setups/new" className="btn-link">
          Add a setup
        </Link>
      </div>
      {catalog.recipes === null ? (
        <div className="card">
          <p>The list of setups could not be loaded. Reload the page to try again.</p>
        </div>
      ) : recipes.length === 0 ? (
        <div className="card arena-empty">
          <h2>No setups yet</h2>
          <p>
            A setup pairs a model, effort level, optional extra instructions, skill files, and
            helper agents so you can compare it fairly across matches.
          </p>
          <Link to="/arena/setups/new" className="btn-link">
            Add a setup
          </Link>
        </div>
      ) : (
        <div className="row-list">
          {recipes.map((recipe) => {
            const details = describeRecipe(recipe, catalog.providers);
            const parts = [
              `v${recipe.version}`,
              ...(details === undefined ? [] : [details]),
              `${recipe.provider_account} account`,
              ...(recipe.skill_files.length > 0
                ? [plural(recipe.skill_files.length, "skill file")]
                : []),
            ];
            return (
              <article key={recipe.id} className="card session-row">
                <div className="session-row-main">
                  <h2 className="feed-card-title">
                    <Link
                      to={`/arena/setups/${encodeURIComponent(recipe.id)}`}
                      className="session-row-link"
                    >
                      {recipe.name}
                    </Link>
                  </h2>
                  <p className="item-row-meta">
                    {parts.map((part) => (
                      <span key={part} className="meta-part">
                        {part}
                      </span>
                    ))}
                  </p>
                </div>
                <Link
                  to={`/arena/setups/${encodeURIComponent(recipe.id)}`}
                  className="btn-secondary"
                >
                  Edit
                </Link>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
