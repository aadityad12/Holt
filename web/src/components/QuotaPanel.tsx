/** The jobs Holt starts from the owner's limits: what waits, what was chosen, and the rules. */
import type {
  QuotaApp,
  QuotaDecision,
  QuotaResponse,
  QuotaRule,
  QuotaSettings,
} from "@holt/shared";
import { useEffect, useState } from "react";
import { UnauthorizedError } from "../api.js";
import { fetchQuota, saveQuota } from "../api/usage.js";
import { relativeTime } from "../relative-time.js";
import { LoadError } from "./LoadError.js";
import { Disclosure, SettingsForm } from "./SettingsForm.js";

type AppView = QuotaResponse["apps"][number];

const JOBS: Record<QuotaApp, string> = {
  applier: "Applier, Prepare all",
  inbox: "Inbox summaries",
};
const ONE_JOB: Record<QuotaDecision["app"], string> = {
  applier: "A role in Prepare all",
  inbox: "An Inbox summary",
  arena: "An Arena match",
  chat: "A chat you left",
};
const REASONS: Record<QuotaDecision["reason"], string> = {
  under: "there is room",
  leftover: "the quota resets soon",
  no_reading: "no recent reading, so none was used",
  all_over: "every subscription it may use is full",
  no_room: "too much is used already",
  no_estimate: "no earlier run shows what it uses",
  too_big: "it may not fit in what is left",
  too_long: "it may not end before the reset",
};
const formatTime = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function appState({ waiting, next, first, held_until }: AppView): string {
  if (first === null) return "No provider can run these";
  const jobs = waiting === 0 ? "None waiting" : `${waiting} waiting`;
  if (next !== null) return `${jobs}. The next one uses ${next}`;
  if (held_until === null) return `${jobs}. A new one would wait for room`;
  return `${jobs} for room, until ${formatTime.format(held_until * 1000)} at the latest`;
}

function decisionText({ app, outcome, provider, reason }: QuotaDecision): string {
  const what =
    outcome === "wait"
      ? "waits"
      : outcome === "go_on"
        ? "went on"
        : provider === null
          ? "started"
          : `started on ${provider}`;
  return `${ONE_JOB[app]} ${what}: ${reason === "all_over" && outcome === "start" ? "all are full, and you let it run" : REASONS[reason]}.`;
}

function RulesForm({
  settings,
  save,
}: {
  settings: QuotaSettings;
  save: (change: QuotaSettings) => Promise<{ saved: boolean }>;
}) {
  return (
    <SettingsForm<QuotaSettings>
      save={save}
      button="Save"
      change={(form) => ({
        threshold_percent: Number(form.get("threshold")),
        leftover: form.get("leftover") !== null,
        leftover_hours: Number(form.get("hours")),
      })}
    >
      <label className="usage-field">
        Full at % used
        <input
          name="threshold"
          type="number"
          inputMode="numeric"
          min="1"
          max="99"
          defaultValue={settings.threshold_percent}
          required
        />
      </label>
      <label className="usage-field">
        Hours before a reset
        <input
          name="hours"
          type="number"
          inputMode="numeric"
          min="1"
          max="24"
          defaultValue={settings.leftover_hours}
          required
        />
      </label>
      <label className="usage-check">
        <input name="leftover" type="checkbox" defaultChecked={settings.leftover} />
        Use quota up in those hours
      </label>
    </SettingsForm>
  );
}

function AppForm({
  view,
  save,
}: {
  view: AppView;
  save: (change: QuotaRule) => Promise<{ saved: boolean }>;
}) {
  const [also, setAlso] = useState(view.also);
  return (
    <section className="limit-item" aria-label={JOBS[view.app]}>
      <h3>{JOBS[view.app]}</h3>
      <SettingsForm<QuotaRule>
        save={save}
        button="Save"
        change={(form) => ({
          app: view.app,
          when_low: form.get("low") === "wait" ? "wait" : "run",
          also,
        })}
      >
        <label className="usage-field">
          {view.others.length === 0 ? "When it is full" : "When all are full"}
          <select name="low" defaultValue={view.when_low}>
            <option value="run">Run anyway</option>
            <option value="wait">Wait for room</option>
          </select>
        </label>
        {view.others.length === 0 ? null : (
          <fieldset className="usage-checks">
            <legend>After {view.first ?? "its own"}, it may use</legend>
            {view.others.map((name) => {
              const at = also.indexOf(name);
              return (
                <label key={name} className="usage-check">
                  <input
                    type="checkbox"
                    checked={at >= 0}
                    onChange={(event) => {
                      const on = event.target.checked;
                      setAlso((last) =>
                        on ? [...last, name] : last.filter((other) => other !== name),
                      );
                    }}
                  />
                  {name}
                  {at >= 0 && also.length > 1 ? ` (choice ${at + 2})` : ""}
                </label>
              );
            })}
          </fieldset>
        )}
      </SettingsForm>
    </section>
  );
}

export function QuotaPanel({ now, onUnauthorized }: { now: number; onUnauthorized: () => void }) {
  const [data, setData] = useState<QuotaResponse>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Read again with the limits above it.
  useEffect(() => {
    const controller = new AbortController();
    void fetchQuota({ signal: controller.signal, onUnauthorized }).then(
      (answer) => {
        if (controller.signal.aborted) return;
        setData(answer);
        setFailed(false);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted && !(failure instanceof UnauthorizedError)) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [now, attempt, onUnauthorized]);

  const save = async (change: QuotaSettings | QuotaRule) => {
    setData(await saveQuota(change, { onUnauthorized }));
    return { saved: true };
  };

  return (
    <section aria-labelledby="quota-heading">
      <h2 id="quota-heading" className="usage-section-title">
        Jobs Holt starts
      </h2>
      {failed && (
        <LoadError
          message="Unable to load the jobs."
          onRetry={() => setAttempt((last) => last + 1)}
        />
      )}
      {data !== undefined && (
        <>
          <dl className="quota-jobs">
            {data.apps.map((view) => (
              <div key={view.app}>
                <dt>{JOBS[view.app]}</dt>
                <dd>{appState(view)}</dd>
              </div>
            ))}
            {data.matches > 0 && (
              <div>
                <dt>Arena matches</dt>
                <dd>{data.matches} waiting for quota that is left over</dd>
              </div>
            )}
          </dl>
          <div className="usage-disclosures">
            <Disclosure title="Last choices">
              {data.decisions.length === 0 ? (
                <p className="usage-note">No choice yet.</p>
              ) : (
                <ul>
                  {data.decisions.map((decision, at) => (
                    <li key={at}>
                      {decisionText(decision)}
                      <span className="usage-note quota-readings">
                        {relativeTime(decision.at)}. {decision.readings}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Disclosure>
            <Disclosure title="Rules for these jobs">
              <p className="usage-note">
                A job goes to the next subscription it may use when its own is this full. If you let
                Holt use quota up, jobs may go to 95% and chats you left may go on in the hours
                before a reset, and Arena matches can wait for it. A reading older than 30 minutes
                is never used.
              </p>
              <RulesForm settings={data.settings} save={save} />
              <div className="limit-items">
                {data.apps.map((view) => (
                  <AppForm key={view.app} view={view} save={save} />
                ))}
              </div>
            </Disclosure>
          </div>
        </>
      )}
    </section>
  );
}
