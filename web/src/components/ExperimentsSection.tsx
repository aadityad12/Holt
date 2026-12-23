import type {
  ChatProviderModelsDto,
  CreateExperimentRequest,
  ExperimentDto,
  ExperimentVariable,
} from "@holt/shared";
import { useId, useState, type FormEvent } from "react";
import { ApiResponseError, postExperiment, postStopExperiment, UnauthorizedError } from "../api.js";

const MIN_COMPARE = 10;
const MIN_DIFF = 30;

function armLabel(arm: ExperimentDto["arms"][number]): string {
  return arm.model === null ? arm.provider : `${arm.provider} / ${arm.model}`;
}

function sampleStatus(experiment: ExperimentDto): string {
  const smallest = Math.min(experiment.arms[0].included, experiment.arms[1].included);
  if (smallest < MIN_COMPARE) return "too few to compare";
  if (smallest < MIN_DIFF) return "inconclusive";
  return "30+ per arm";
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
  const nameId = useId();
  const taskKindId = useId();
  const variableId = useId();
  const providerId = useId();
  const armAModelId = useId();
  const armBModelId = useId();
  const armAProviderId = useId();
  const armBProviderId = useId();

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

  const activeTaskKind = taskKinds.includes(taskKind) ? taskKind : (taskKinds[0] ?? "");
  const effectiveModelProvider =
    providers.find((p) => p.provider === modelProvider) ?? providers[0];
  const providerModels = effectiveModelProvider?.models ?? [];
  const effectiveArmAModel = providerModels.some((m) => m.id === armAModel)
    ? armAModel
    : (providerModels[0]?.id ?? "");
  const effectiveArmBModel = providerModels.some((m) => m.id === armBModel)
    ? armBModel
    : (providerModels[1]?.id ?? providerModels[0]?.id ?? "");

  const effectiveArmAProvider = providers.some((p) => p.provider === armAProvider)
    ? armAProvider
    : (providers[0]?.provider ?? "");
  const effectiveArmBProvider = providers.some((p) => p.provider === armBProvider)
    ? armBProvider
    : (providers[1]?.provider ?? providers[0]?.provider ?? "");

  const canCreate = providers.length > 0 && taskKinds.length > 0;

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
    <div className="card experiments-card" aria-labelledby={headingId}>
      <div className="usage-toolbar">
        <div>
          <h2 id={headingId}>Experiments</h2>
          <p className="evaluation-sample">
            Server-assigned A/B tests (permuted blocks of 4) on one task kind.
          </p>
        </div>
        {canCreate && (
          <button
            type="button"
            className="btn-secondary"
            aria-expanded={creating}
            disabled={busy}
            onClick={() => {
              setError("");
              setCreating((open) => !open);
            }}
          >
            {creating ? "Close form" : "New experiment"}
          </button>
        )}
      </div>

      {error !== "" && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}

      {creating && canCreate && (
        <form className="experiment-form" onSubmit={(event) => void submit(event)}>
          <div className="experiment-form-grid">
            <label className="experiment-field" htmlFor={nameId}>
              <span>Name</span>
              <input
                id={nameId}
                type="text"
                maxLength={120}
                required
                placeholder="e.g. Sonnet vs Opus on docs"
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="experiment-field" htmlFor={taskKindId}>
              <span>Task kind</span>
              <select
                id={taskKindId}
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
            <label className="experiment-field" htmlFor={variableId}>
              <span>Variable</span>
              <select
                id={variableId}
                value={variable}
                disabled={busy}
                onChange={(event) => setVariable(event.target.value as ExperimentVariable)}
              >
                <option value="model">Model</option>
                <option value="provider" disabled={providers.length < 2}>
                  Provider
                </option>
              </select>
            </label>
            {variable === "model" ? (
              <>
                <label className="experiment-field" htmlFor={providerId}>
                  <span>Provider</span>
                  <select
                    id={providerId}
                    value={effectiveModelProvider?.provider ?? ""}
                    disabled={busy}
                    onChange={(event) => setModelProvider(event.target.value)}
                  >
                    {providers.map((p) => (
                      <option key={p.provider} value={p.provider}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="experiment-field" htmlFor={armAModelId}>
                  <span>Arm A model</span>
                  <select
                    id={armAModelId}
                    value={effectiveArmAModel}
                    disabled={busy}
                    onChange={(event) => setArmAModel(event.target.value)}
                  >
                    {providerModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.display_name} ({m.id})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="experiment-field" htmlFor={armBModelId}>
                  <span>Arm B model</span>
                  <select
                    id={armBModelId}
                    value={effectiveArmBModel}
                    disabled={busy}
                    onChange={(event) => setArmBModel(event.target.value)}
                  >
                    {providerModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.display_name} ({m.id})
                      </option>
                    ))}
                  </select>
                </label>
              </>
            ) : (
              <>
                <label className="experiment-field" htmlFor={armAProviderId}>
                  <span>Arm A provider</span>
                  <select
                    id={armAProviderId}
                    value={effectiveArmAProvider}
                    disabled={busy}
                    onChange={(event) => setArmAProvider(event.target.value)}
                  >
                    {providers.map((p) => (
                      <option key={p.provider} value={p.provider}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="experiment-field" htmlFor={armBProviderId}>
                  <span>Arm B provider</span>
                  <select
                    id={armBProviderId}
                    value={effectiveArmBProvider}
                    disabled={busy}
                    onChange={(event) => setArmBProvider(event.target.value)}
                  >
                    {providers.map((p) => (
                      <option key={p.provider} value={p.provider}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
          </div>
          <div className="evaluation-actions">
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

      {experiments.length === 0 ? (
        <p className="page-lead">No experiments yet.</p>
      ) : (
        <ul className="experiments-list">
          {experiments.map((experiment) => {
            const excluded = experiment.arms[0].excluded + experiment.arms[1].excluded;
            return (
              <li key={experiment.id} className="experiment-item">
                <div className="experiment-item-head">
                  <strong className="experiment-item-name">{experiment.name}</strong>
                  <div className="feed-badges">
                    <span className="badge">
                      {experiment.status === "running" ? "Running" : "Stopped"}
                    </span>
                    <span className="badge">{experiment.task_kind}</span>
                    <span className="badge">{sampleStatus(experiment)}</span>
                  </div>
                </div>
                <p className="evaluation-sample">
                  Arm A: {armLabel(experiment.arms[0])} (included {experiment.arms[0].included} of{" "}
                  {experiment.arms[0].assigned}) · Arm B: {armLabel(experiment.arms[1])} (included{" "}
                  {experiment.arms[1].included} of {experiment.arms[1].assigned})
                  {excluded > 0 ? ` · ${excluded} excluded` : ""}
                  {experiment.skipped > 0 ? ` · ${experiment.skipped} skipped` : ""}
                </p>
                <div className="evaluation-actions">
                  <a
                    className="btn-secondary"
                    href={`/api/evaluations/report.md?experiment=${experiment.id}`}
                    download
                  >
                    Download report
                  </a>
                  <a
                    className="btn-secondary"
                    href={`/api/evaluations/report.md?experiment=${experiment.id}&public=1`}
                    download
                  >
                    Public report
                  </a>
                  {experiment.status === "running" && (
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={busy}
                      onClick={() => void stop(experiment.id)}
                    >
                      Stop
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
