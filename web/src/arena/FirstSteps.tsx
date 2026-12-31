/** Before the first match, or without a task or a setup: the one thing to do next. */
import type { ReactNode } from "react";
import { ArenaLink } from "./common.js";
import { variationPath, type Catalog } from "./format.js";

function Step({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section aria-labelledby="arena-first" className="arena-first">
      <h2 id="arena-first" className="arena-section-title">
        {title}
      </h2>
      {note === undefined ? null : <p className="arena-note">{note}</p>}
      <div className="arena-actions">{children}</div>
    </section>
  );
}

export function FirstSteps({ catalog: { tasks, recipes } }: { catalog: Catalog }) {
  if (tasks === null || recipes === null)
    return <p>The tasks or setups could not be loaded. Reload the page to try again.</p>;
  const [only] = recipes;
  if (only === undefined)
    return (
      <Step
        title="Choose a model to start your first comparison"
        note="A setup is a model, how hard it thinks, and any instructions or skills you give it."
      >
        <ArenaLink to="/arena/setups/new" className="btn-primary">
          Create a setup
        </ArenaLink>
      </Step>
    );
  if (tasks.length === 0)
    return (
      <Step title="Create a task from a project to get started">
        <ArenaLink to="/arena/tasks/new" className="btn-primary">
          New task
        </ArenaLink>
      </Step>
    );
  return recipes.length === 1 ? (
    <Step title={`Compare ${only.name} with another model, skill or prompt`}>
      <ArenaLink to={variationPath(only)} className="btn-primary">
        Compare a variation
      </ArenaLink>
      <ArenaLink to="/arena/setups/new">New setup</ArenaLink>
    </Step>
  ) : (
    <Step title="Compare two setups on the same task">
      <ArenaLink to="/arena/new" className="btn-primary">
        New match
      </ArenaLink>
      <ArenaLink to="/arena/tasks/new">Use your own task</ArenaLink>
    </Step>
  );
}
