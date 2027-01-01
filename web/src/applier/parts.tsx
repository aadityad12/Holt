/** What the tracker and the role page share. */
import {
  APPLIER_STAGES,
  applierApplicationSchema,
  applierIndexSchema,
  type ApplierApplication,
  type ApplierApplicationSummary,
  type ApplierIndex,
  type ApplierStatus,
  type ApplierUpdate,
  type ChatModelChoice,
} from "@holt/shared";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { apiRequest } from "../api.js";
import { ModelPicker } from "../components/ModelPicker.js";
import {
  API,
  asksWhatWasSent,
  errorText,
  isActive,
  roleApi,
  RUN_FAILURES,
  STAGE_LABELS,
  STEPS,
  today,
} from "./data.js";

export function Loading({ error, retry }: { error: string; retry: () => void }) {
  return error ? (
    <div className="applier-stack">
      <p className="applier-error" role="alert">
        {error}
      </p>
      <button className="btn-secondary" type="button" onClick={retry}>
        Try again
      </button>
    </div>
  ) : (
    <div className="applier-loading">
      <p role="status">Loading…</p>
    </div>
  );
}

/** Everything the owner can do to one role, and how the last of it went. */
export function useRoleActions(
  role: ApplierApplicationSummary | undefined,
  choice: ChatModelChoice | null,
  onChange: (next: ApplierApplication) => void,
  onUnauthorized: () => void,
) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** The stage that waits for the owner to say what was sent. */
  const [pending, setPending] = useState<ApplierStatus>();

  async function send(method: string, path: string, json: unknown): Promise<boolean> {
    if (role === undefined) return false;
    setBusy(true);
    setError("");
    try {
      onChange(
        await apiRequest(`${roleApi(role.id)}${path}`, {
          method,
          json,
          schema: applierApplicationSchema,
          onUnauthorized,
        }),
      );
      return true;
    } catch (failure) {
      setError(errorText(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const update = (change: Omit<ApplierUpdate, "link"> & { link?: string }) =>
    send("PATCH", "", change);
  return {
    busy,
    error,
    pending,
    send,
    update,
    prepare: (anyway = false) => send("POST", "/runs", { choice, anyway }),
    stop: (kind: "prepare" | "question") => send("POST", "/stop", { kind }),
    pickStage(status: ApplierStatus) {
      if (role === undefined || status === "preparing") return;
      if (asksWhatWasSent(role, status)) {
        setPending(status);
        return;
      }
      setPending(undefined);
      void update({ status });
    },
    async recordSent(sent: NonNullable<ApplierUpdate["sent"]>) {
      if (pending === undefined || pending === "preparing") return;
      if (await update({ status: pending, sent })) setPending(undefined);
    },
    cancelSent: () => setPending(undefined),
  };
}
export type RoleActions = ReturnType<typeof useRoleActions>;

export function StageSelect({
  role,
  actions,
}: {
  role: ApplierApplicationSummary;
  actions: RoleActions;
}) {
  const value = actions.pending ?? role.status;
  return (
    <select
      className="applier-stage"
      data-stage={value}
      aria-label={`Status of ${role.role || "this role"}`}
      value={value}
      disabled={actions.busy || role.status === "preparing"}
      onChange={(event) => actions.pickStage(event.target.value as ApplierStatus)}
    >
      {APPLIER_STAGES.filter((stage) => stage !== "preparing" || role.status === "preparing").map(
        (stage) => (
          <option
            key={stage}
            value={stage}
            disabled={stage === "ready" && role.latest_version === null}
          >
            {STAGE_LABELS[stage]}
          </option>
        ),
      )}
    </select>
  );
}

export function SentForm({
  role,
  actions,
}: {
  role: ApplierApplicationSummary;
  actions: RoleActions;
}) {
  const [version, setVersion] = useState(String(role.latest_version ?? ""));
  const [date, setDate] = useState(today);
  if (actions.pending === undefined) return null;
  const versions = Array.from(
    { length: role.latest_version ?? 0 },
    (_, index) => (role.latest_version ?? 0) - index,
  );
  function submit(event: FormEvent) {
    event.preventDefault();
    void actions.recordSent({ version: version === "" ? null : Number(version), date });
  }
  return (
    <form className="applier-sent-form" onSubmit={submit} aria-label="What you sent">
      <label>
        Which version did you send?
        <select
          className="text-field"
          autoFocus
          value={version}
          onChange={(event) => setVersion(event.target.value)}
        >
          {versions.map((number) => (
            <option key={number} value={number}>
              Version {number}
            </option>
          ))}
          <option value="">A resume not made in Holt</option>
        </select>
      </label>
      <label>
        Sent on
        <input
          className="text-field"
          type="date"
          required
          max={today()}
          value={date}
          onChange={(event) => setDate(event.target.value)}
        />
      </label>
      <div className="applier-actions">
        <button className="btn-primary" disabled={actions.busy}>
          Move to {STAGE_LABELS[actions.pending]}
        </button>
        <button className="btn-quiet" type="button" onClick={actions.cancelSent}>
          Cancel
        </button>
      </div>
      <p className="field-hint">This record is kept as it is and does not change later.</p>
    </form>
  );
}

const CHECKS = { work_authorization: "Work authorization", degree: "Degree" } as const;
const BEFORE_SENDING: readonly ApplierStatus[] = ["queued", "preparing", "ready", "dealbreaker"];

export function hasRoleNotes(role: ApplierApplicationSummary, actions: RoleActions): boolean {
  const run = role.latest_run;
  const checks = Object.values(run?.check ?? {});
  return (
    role.needs_posting ||
    actions.error !== "" ||
    actions.pending !== undefined ||
    (run !== null && run.state !== "completed") ||
    (BEFORE_SENDING.includes(role.status) && checks.some(({ verdict }) => verdict !== "clear"))
  );
}

/** How Prepare is going or went, what stands in the way, and what Holt still has to ask. */
export function RoleNotes({
  role,
  actions,
}: {
  role: ApplierApplicationSummary;
  actions: RoleActions;
}) {
  const run = role.latest_run;
  const check = BEFORE_SENDING.includes(role.status) ? run?.check : undefined;
  return (
    <div className="applier-notes">
      <SentForm key={actions.pending} role={role} actions={actions} />
      {role.needs_posting && (
        <p className="applier-verdict" data-verdict="unclear">
          <strong>Needs posting text.</strong> Holt could not read it from the link.
        </p>
      )}
      {isActive(run) && (
        <p role="status">
          {run?.state === "queued"
            ? run.held
              ? "Waiting for room in your subscription. Usage, Limits says until when."
              : "Waiting for its turn…"
            : `${run?.step ? STEPS[run.step] : "Starting"}…`}
        </p>
      )}
      {run?.state === "stopped" && (
        <p className="applier-meta">
          Preparing was stopped. Nothing was lost; you can start again.
        </p>
      )}
      {(run?.state === "failed" || run?.state === "interrupted") && (
        <p className="applier-error">
          Preparing did not finish. {RUN_FAILURES[run.reason ?? "provider"]} You can try again.
        </p>
      )}
      {check &&
        (["work_authorization", "degree"] as const).map((key) => {
          const { verdict, quote, reason } = check[key];
          if (verdict === "clear") return null;
          return (
            <div key={key} className="applier-verdict" data-verdict={verdict}>
              <p>
                <strong>
                  {verdict === "dealbreaker" ? "Dealbreaker" : "Please check"}: {CHECKS[key]}
                </strong>{" "}
                {reason}
              </p>
              {quote && (
                <blockquote>
                  <span className="visually-hidden">The posting says: </span>“{quote}”
                </blockquote>
              )}
            </div>
          );
        })}
      {actions.error && (
        <p className="applier-error" role="alert">
          {actions.error}
        </p>
      )}
    </div>
  );
}

export function PrepareButton({
  role,
  actions,
  choice,
}: {
  role: ApplierApplicationSummary;
  actions: RoleActions;
  choice: ChatModelChoice | null;
}) {
  const name = role.role || "this role";
  if (isActive(role.latest_run)) {
    return (
      <button
        type="button"
        className="btn-secondary"
        aria-label={`Stop preparing ${name}`}
        disabled={actions.busy}
        onClick={() => void actions.stop("prepare")}
      >
        Stop
      </button>
    );
  }
  if (role.status === "dealbreaker" || role.needs_posting) return null;
  const again = role.latest_version !== null;
  return (
    <button
      type="button"
      className={!again && role.status === "queued" ? "btn-primary" : "btn-secondary"}
      aria-label={`${again ? "Prepare again" : "Prepare"}: ${name}`}
      disabled={actions.busy || choice === null}
      onClick={() => void actions.prepare()}
    >
      {again ? "Prepare again" : "Prepare"}
    </button>
  );
}

/** The one model and effort choice for Applier. Every later run uses it. */
export function ModelBar({
  index,
  onIndex,
  onUnauthorized,
}: {
  index: ApplierIndex;
  onIndex: (next: ApplierIndex) => void;
  onUnauthorized: () => void;
}) {
  const [saving, setSaving] = useState<ChatModelChoice>();
  const [error, setError] = useState("");
  const choice = saving ?? index.choice;

  async function select(next: ChatModelChoice) {
    setSaving(next);
    setError("");
    try {
      onIndex(
        await apiRequest(`${API}/choice`, {
          method: "PUT",
          json: next,
          schema: applierIndexSchema,
          onUnauthorized,
        }),
      );
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(undefined);
    }
  }

  if (choice === null) {
    return <p className="applier-meta">No model is set up for Applier, so Prepare is off.</p>;
  }
  return (
    <div className="applier-model">
      <span className="applier-model-label">Prepare with</span>
      <ModelPicker
        providers={index.models}
        choice={choice}
        disabled={saving !== undefined}
        placement="down"
        onSelect={(next) => void select(next)}
      />
      {error && (
        <p className="applier-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export interface MenuItem {
  label: string;
  onPick: () => void;
  disabled?: boolean;
}

/** A button that opens a short list of actions. Placed by hand, so no table cuts it off. */
export function ActionMenu({
  label,
  items,
  children,
}: {
  label: string;
  items: readonly MenuItem[];
  children: ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const count = items.length;
  const [place, setPlace] = useState<{ right: number; top?: number; bottom?: number }>();

  const isOpen = place !== undefined;
  /** Beside the button, above it when there is no room below. */
  const follow = useCallback(() => {
    const box = trigger.current?.getBoundingClientRect();
    if (box === undefined || box.bottom < 0 || box.top > window.innerHeight) {
      setPlace(undefined);
      return;
    }
    const right = Math.max(8, document.documentElement.clientWidth - box.right);
    const isLow = box.bottom + count * 48 + 80 > window.innerHeight;
    setPlace(
      isLow ? { right, bottom: window.innerHeight - box.top + 4 } : { right, top: box.bottom + 4 },
    );
  }, [count]);

  useEffect(() => {
    if (!isOpen) return undefined;
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]:enabled')?.focus();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !menu.current?.contains(target)) {
        setPlace(undefined);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
  }, [isOpen, follow]);

  function onKeyDown(event: ReactKeyboardEvent) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      setPlace(undefined);
      trigger.current?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const entries = [
      ...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:enabled') ?? []),
    ];
    const at = entries.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    entries[(at + step + entries.length) % entries.length]?.focus();
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="applier-menu-trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? id : undefined}
        onClick={() => (isOpen ? setPlace(undefined) : follow())}
      >
        {children}
      </button>
      {isOpen && (
        <div
          ref={menu}
          id={id}
          role="menu"
          aria-label={label}
          className="applier-menu"
          style={place}
          onKeyDown={onKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                setPlace(undefined);
                trigger.current?.focus();
                item.onPick();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

export const MoreDots = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="5" cy="12" r="2" />
    <circle cx="12" cy="12" r="2" />
    <circle cx="19" cy="12" r="2" />
  </svg>
);
