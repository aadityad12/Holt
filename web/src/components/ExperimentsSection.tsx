import type {
  ChatProviderModelsDto,
  CreateExperimentRequest,
  ExperimentDto,
  ExperimentVariable,
} from "@holt/shared";
import { useId, useState, type FormEvent } from "react";
import { ApiResponseError, UnauthorizedError } from "../api.js";
import { postExperiment, postStopExperiment } from "../api/evaluations.js";
import { SafeMarkdown } from "./SafeMarkdown.js";
import { providerName } from "./usage-format.js";

const MIN_COMPARE = 10;
const MIN_DIFF = 30;

function sideName(arm: ExperimentDto["arms"][number]): string {
  return arm.model === null
    ? providerName(arm.provider)
    : `${arm.model} (${providerName(arm.provider)})`;
}

const sessions = (count: number) => `${count} ${count === 1 ? "session" : "sessions"}`;

/** Whether there is enough to compare yet, and what is missing. */
function progress(experiment: ExperimentDto): string {
  const smallest = Math.min(experiment.arms[0].included, experiment.arms[1].included);
  if (smallest < MIN_COMPARE) {
    return `Too few to compare. Each side needs at least ${MIN_COMPARE} counted sessions.`;
  }
  if (smallest < MIN_DIFF) {
    return `An early comparison is in the report. ${MIN_DIFF} on each side make it firmer.`;
  }
  return "Ready to compare. The result is in the report.";
}

function leftOut(experiment: ExperimentDto): string | null {
  const excluded = experiment.arms[0].excluded + experiment.arms[1].excluded;
  const parts = [
    ...(excluded > 0 ? [`${sessions(excluded)} not counted`] : []),
    ...(experiment.skipped > 0 ? [`${sessions(experiment.skipped)} left out by you`] : []),
  ];
  return parts.length === 0 ? null : `${parts.join(", ")}.`;
}

export interface ExperimentsSectionProps {
  experiments: readonly ExperimentDto[];
  taskKinds: readonly string[];
  providers: readonly ChatProviderModelsDto[];
  onChanged: () => void;
  onUnauthorized: () => void;
}

export function ExperimentsSection({
  experiments,
  taskKinds,
  providers,
  onChanged,
  onUnauthorized,
}: ExperimentsSectionProps) {
  const headingId = useId();

  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [taskKind, setTaskKind] = useState("");
  const [variable, setVariable] = useState<ExperimentVariable>("model");
  const [modelProvider, setModelProvider] = useState("");
  const [armAModel, setArmAModel] = useState("");
  const [armBModel, setArmBModel] = useState("");
  const [armAProvider, setArmAProvider] = useState("");
  const [armBProvider, setArmBProvider] = useState("");
  const [reports, setReports] = useState<
    Record<number, { loading: boolean; markdown?: string; error?: string }>
  >({});

  const availableProviders = providers.filter((p) => p.unavailable === undefined);
  const activeTaskKind = taskKinds.includes(taskKind) ? taskKind : (taskKinds[0] ?? "");
  const effectiveModelProvider =
    availableProviders.find((p) => p.provider === modelProvider) ?? availableProviders[0];
  const providerModels = (effectiveModelProvider?.models ?? []).filter((m) => m.id !== "default");
  const effectiveArmAModel = providerModels.some((m) => m.id === armAModel)
    ? armAModel
    : (providerModels[0]?.id ?? "");
  const effectiveArmBModel = providerModels.some((m) => m.id === armBModel)
    ? armBModel
    : (providerModels[1]?.id ?? providerModels[0]?.id ?? "");

  const effectiveArmAProvider = availableProviders.some((p) => p.provider === armAProvider)
    ? armAProvider
    : (availableProviders[0]?.provider ?? "");
  const effectiveArmBProvider = availableProviders.some((p) => p.provider === armBProvider)
    ? armBProvider
    : (availableProviders[1]?.provider ?? availableProviders[0]?.provider ?? "");

  const canCreate = availableProviders.length > 0 && taskKinds.length > 0;

  const toggleReport = async (id: number) => {
    if (reports[id] !== undefined) {
      setReports((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      return;
    }
    setReports((current) => ({ ...current, [id]: { loading: true } }));
    try {
      const response = await fetch(`/api/evaluations/report.md?experiment=${id}`, {
        credentials: "same-origin",
      });
      if (response.status === 401) {
        onUnauthorized();
        return;
      }
      if (!response.ok) {
        setReports((current) => ({
          ...current,
          [id]: { loading: false, error: "Unable to load report." },
        }));
        return;
      }
      const markdown = await response.text();
      setReports((current) => ({ ...current, [id]: { loading: false, markdown } }));
    } catch {
      setReports((current) => ({
        ...current,
        [id]: { loading: false, error: "Unable to load report." },
      }));
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canCreate) return;
    const body: CreateExperimentRequest =
      variable === "model"
        ? {
            name: name.trim(),
            variable: "model",
            task_kind: activeTaskKind,
            arms: [
              { provider: effectiveModelProvider!.provider, model: effectiveArmAModel },
              { provider: effectiveModelProvider!.provider, model: effectiveArmBModel },
            ],
          }
        : {
            name: name.trim(),
            variable: "provider",
            task_kind: activeTaskKind,
            arms: [
              { provider: effectiveArmAProvider, model: null },
              { provider: effectiveArmBProvider, model: null },
            ],
          };
    setBusy(true);
    setError("");
    try {
      await postExperiment(body, { onUnauthorized });
      setName("");
      setCreating(false);
      onChanged();
    } catch (err: unknown) {
      if (!(err instanceof UnauthorizedError)) {
        setError(
          err instanceof ApiResponseError
            ? (err.detail ?? "Unable to create experiment.")
            : "Unable to create experiment.",
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const stop = async (id: number) => {
    setBusy(true);
    setError("");
    try {
      await postStopExperiment(id, { onUnauthorized });
      onChanged();
    } catch (err: unknown) {
      if (!(err instanceof UnauthorizedError)) {
        setError(
          err instanceof ApiResponseError
            ? (err.detail ?? "Unable to stop experiment.")
            : "Unable to stop experiment.",
        );
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" aria-labelledby={headingId}>
      <h2 id={headingId}>Experiments</h2>
      <p className="usage-note">
        For one kind of task, Holt gives half of your new chats to each of two models or providers,
        so the comparison is fair.
      </p>
      {canCreate && !creating && (
        <div className="usage-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => {
              setError("");
              setCreating(true);
            }}
          >
            New experiment
          </button>
        </div>
      )}

      {error !== "" && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}

      {creating && canCreate && (
        <form onSubmit={(event) => void submit(event)}>
          <div className="usage-fields">
            <label className="usage-field">
              Name
              <input
                type="text"
                maxLength={120}
                required
                placeholder="Sonnet or Opus for docs"
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="usage-field">
              Kind of task
              <select
                value={activeTaskKind}
                disabled={busy}
                onChange={(event) => setTaskKind(event.target.value)}
              >
                {taskKinds.map((kind) => (
                  <option key={kind} value={kind}>
                    {kind}
                  </option>
                ))}
              </select>
            </label>
            <label className="usage-field">
              Compare
              <select
                value={variable}
                disabled={busy}
                onChange={(event) => setVariable(event.target.value as ExperimentVariable)}
              >
                <option value="model">Two models</option>
                <option value="provider" disabled={availableProviders.length < 2}>
                  Two providers
                </option>
              </select>
            </label>
            {variable === "model" ? (
              <>
                <label className="usage-field">
                  Provider
                  <select
                    value={effectiveModelProvider?.provider ?? ""}
                    disabled={busy}
                    onChange={(event) => setModelProvider(event.target.value)}
                  >
                    {availableProviders.map((p) => (
                      <option key={p.provider} value={p.provider}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="usage-field">
                  First model
                  <select
                    value={effectiveArmAModel}
                    disabled={busy}
                    onChange={(event) => setArmAModel(event.target.value)}
                  >
                    {providerModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.display_name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="usage-field">
                  Second model
                  <select
                    value={effectiveArmBModel}
                    disabled={busy}
                    onChange={(event) => setArmBModel(event.target.value)}
                  >
                    {providerModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.display_name}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            ) : (
              <>
                <label className="usage-field">
                  First provider
                  <select
                    value={effectiveArmAProvider}
                    disabled={busy}
                    onChange={(event) => setArmAProvider(event.target.value)}
                  >
                    {availableProviders.map((p) => (
                      <option key={p.provider} value={p.provider}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="usage-field">
                  Second provider
                  <select
                    value={effectiveArmBProvider}
                    disabled={busy}
                    onChange={(event) => setArmBProvider(event.target.value)}
                  >
                    {availableProviders.map((p) => (
                      <option key={p.provider} value={p.provider}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
          </div>
          <div className="usage-actions">
            <button type="submit" className="btn-primary" disabled={busy || name.trim() === ""}>
              Start experiment
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => setCreating(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {experiments.length > 0 && (
        <ul className="experiments">
          {experiments.map((experiment) => {
            const note = leftOut(experiment);
            return (
              <li key={experiment.id}>
                <h3>{experiment.name}</h3>
                <p className="usage-note">
                  {experiment.status === "running" ? "Running" : "Stopped"} · {experiment.task_kind}{" "}
                  tasks
                </p>
                <dl className="usage-detail">
                  {experiment.arms.map((arm) => (
                    <div key={arm.id}>
                      <dt>{sideName(arm)}</dt>
                      <dd>{sessions(arm.included)}</dd>
                    </div>
                  ))}
                </dl>
                <p>{progress(experiment)}</p>
                {note !== null && <p className="usage-note">{note}</p>}
                <div className="usage-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void toggleReport(experiment.id)}
                  >
                    {reports[experiment.id] !== undefined ? "Hide report" : "View report"}
                  </button>
                  <a
                    className="btn-secondary"
                    href={`/api/evaluations/report.md?experiment=${experiment.id}`}
                    download
                  >
                    Download report
                  </a>
                  <a
                    className="btn-quiet"
                    href={`/api/evaluations/report.md?experiment=${experiment.id}&public=1`}
                    download
                  >
                    Version to share
                  </a>
                  {experiment.status === "running" && (
                    <button
                      type="button"
                      className="btn-quiet"
                      disabled={busy}
                      onClick={() => void stop(experiment.id)}
                    >
                      Stop
                    </button>
                  )}
                </div>
                {reports[experiment.id] !== undefined && (
                  <div className="experiment-report">
                    {reports[experiment.id]!.loading ? (
                      <p className="usage-note" role="status">
                        Loading report…
                      </p>
                    ) : reports[experiment.id]!.error !== undefined ? (
                      <p className="error-text" role="alert">
                        {reports[experiment.id]!.error}
                      </p>
                    ) : (
                      <SafeMarkdown>{reports[experiment.id]!.markdown ?? ""}</SafeMarkdown>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
