import {
  APPLIER_CELL_CHARS,
  APPLIER_DOCUMENT_BYTES,
  APPLIER_SELECTION_CHARS,
  applierApplicationSchema,
  applierIndexSchema,
  type ApplierApplication,
  type ApplierSelection,
} from "@holt/shared";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Link, useNavigate } from "react-router-dom";
import { z } from "zod";
import { apiRequest } from "../api.js";
import { usePhone } from "../phone.js";
import {
  API,
  daysSince,
  errorText,
  formatDay,
  isActive,
  roleApi,
  roleTitle,
  useApplierData,
  useNarrow,
  type AuthProps,
} from "./data.js";
import { DocumentsPanel } from "./DocumentsPanel.js";
import { FitPanel } from "./FitPanel.js";
import { HighlightBar, useHighlight } from "./highlight.js";
import {
  hasRoleNotes,
  Loading,
  ModelBar,
  PrepareButton,
  RoleNotes,
  StageSelect,
  useRoleActions,
  type RoleActions,
} from "./parts.js";
import { QuestionsPanel } from "./QuestionsPanel.js";
import { useUnsavedGuard } from "./unsaved.js";

const okSchema = z.object({ ok: z.literal(true) });

const TABS = { documents: "Documents", fit: "Fit", posting: "Posting", chat: "Chat" };
type Tab = keyof typeof TABS;

const isBusy = (role: ApplierApplication) =>
  isActive(role.latest_run) || isActive(role.question_run);

const DETAILS = [
  ["role", "Role"],
  ["company", "Company"],
  ["link", "Link to the posting"],
  ["source", "Source"],
  ["location", "Location"],
  ["deadline", "Deadline"],
] as const;

function DetailsForm({
  role,
  actions,
  onClose,
}: {
  role: ApplierApplication;
  actions: RoleActions;
  onClose: () => void;
}) {
  const [dirty, setDirty] = useState(false);
  useUnsavedGuard(dirty);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim();
    const isSaved = await actions.update({
      role: text("role"),
      company: text("company"),
      link: text("link"),
      source: text("source"),
      location: text("location"),
      deadline: text("deadline") || null,
    });
    if (isSaved) {
      setDirty(false);
      onClose();
    }
  }
  return (
    <form
      className="applier-panel applier-stack"
      aria-label="Details"
      onChange={() => setDirty(true)}
      onSubmit={(event) => void save(event)}
    >
      <div className="applier-field-grid">
        {DETAILS.map(([name, label]) => (
          <label key={name} className="applier-field">
            {label}
            <input
              className="text-field"
              name={name}
              type={name === "link" ? "url" : name === "deadline" ? "date" : "text"}
              maxLength={name === "role" || name === "company" ? 160 : APPLIER_CELL_CHARS}
              autoFocus={name === "role"}
              defaultValue={role[name] ?? ""}
            />
          </label>
        ))}
      </div>
      <div className="applier-actions">
        <button className="btn-primary" disabled={actions.busy}>
          Save details
        </button>
        <button type="button" className="btn-quiet" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const textOf = (range: Range): string | undefined => range.toString().trim() || undefined;

/** The posting is somebody else's text: always shown as plain characters. */
function PostingPanel({
  role,
  actions,
  onSaved,
  onDiscuss,
}: {
  role: ApplierApplication;
  actions: RoleActions;
  onSaved: () => void;
  onDiscuss: (selection: ApplierSelection) => void;
}) {
  const shown = useRef<HTMLDivElement>(null);
  const [highlighted, letGo] = useHighlight(shown, textOf);
  const [edited, setDraft] = useState<string>();
  const draft = edited ?? (role.needs_posting ? "" : undefined);
  const [error, setError] = useState("");
  useUnsavedGuard(edited !== undefined && edited !== role.posting);
  if (draft === undefined) {
    return (
      <div className="applier-stack">
        <div className="applier-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setError("");
              setDraft(role.posting);
            }}
          >
            Edit posting
          </button>
        </div>
        <p className="field-hint">Highlight a passage to discuss it in Chat.</p>
        <div className="applier-posting" ref={shown}>
          {role.posting}
        </div>
        {highlighted !== undefined && (
          <HighlightBar
            text={highlighted}
            onDiscuss={() => {
              letGo();
              if (highlighted.length > APPLIER_SELECTION_CHARS) {
                setError("This is too much to discuss at once. Highlight a shorter passage.");
                return;
              }
              setError("");
              onDiscuss({ kind: "posting", text: highlighted });
            }}
          />
        )}
        {error && (
          <p className="applier-error" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (draft === undefined) return;
    if (draft.length > APPLIER_DOCUMENT_BYTES) {
      setError("This posting is longer than 64 KB, so it was not saved.");
      return;
    }
    if (await actions.update({ posting: draft })) {
      setDraft(undefined);
      onSaved();
    }
  }
  return (
    <form className="applier-stack" onSubmit={(event) => void save(event)}>
      <label className="applier-field">
        Text of the posting
        <textarea
          className="text-field"
          rows={18}
          required
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      {role.needs_posting && (
        <p className="field-hint">
          Open the posting&apos;s page, copy the whole posting and paste it here. Then Holt can
          prepare this role.
        </p>
      )}
      {(error || actions.error) && (
        <p className="applier-error" role="alert">
          {error || actions.error}
        </p>
      )}
      <div className="applier-actions">
        <button className="btn-primary" disabled={actions.busy}>
          Save posting
        </button>
        {!role.needs_posting && (
          <button type="button" className="btn-quiet" onClick={() => setDraft(undefined)}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function Tabs({
  tabs,
  current,
  onPick,
}: {
  tabs: readonly Tab[];
  current: Tab;
  onPick: (tab: Tab) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  function onKeyDown(event: ReactKeyboardEvent) {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = tabs[(tabs.indexOf(current) + step + tabs.length) % tabs.length]!;
    onPick(next);
    bar.current?.querySelector<HTMLElement>(`#role-tab-${next}`)?.focus();
  }
  return (
    <div
      ref={bar}
      className="page-tabs applier-role-tabs"
      role="tablist"
      aria-label="About this role"
      onKeyDown={onKeyDown}
    >
      {tabs.map((tab) => (
        <button
          key={tab}
          id={`role-tab-${tab}`}
          type="button"
          role="tab"
          className="page-tab"
          aria-selected={tab === current}
          aria-controls={`role-panel-${tab}`}
          tabIndex={tab === current ? 0 : -1}
          onClick={() => onPick(tab)}
        >
          {TABS[tab]}
        </button>
      ))}
    </div>
  );
}

function sentText(role: ApplierApplication): string | undefined {
  if (role.sent === null) return undefined;
  const { version, date } = role.sent;
  const days = daysSince(date);
  const what = version === null ? "a resume not made in Holt" : `version ${version}`;
  const ago = days === 0 ? "today" : `${days} ${days === 1 ? "day" : "days"} ago`;
  return `You sent ${what} on ${formatDay(date)}${role.status === "applied" ? `, ${ago}` : ""}.`;
}

export function RolePage({ id, onUnauthorized }: AuthProps & { id: string }) {
  const page = useApplierData(roleApi(id), applierApplicationSchema, onUnauthorized, isBusy);
  const tracker = useApplierData(API, applierIndexSchema, onUnauthorized);
  const narrow = useNarrow();
  const phone = usePhone();
  const navigate = useNavigate();
  const [chosen, setPicked] = useState<Tab>();
  const [isEditing, setIsEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  /** What the next question is about. */
  const [selection, setSelection] = useState<ApplierSelection>();
  const choice = tracker.data?.choice ?? null;
  const role = page.data;
  const latestVersion = role?.latest_version;
  useEffect(() => {
    setSelection(undefined);
  }, [latestVersion]);
  const actions = useRoleActions(role, choice, page.setData, onUnauthorized);
  // Each has its own errors, shown where the owner is looking.
  const postingActions = useRoleActions(role, choice, page.setData, onUnauthorized);
  const questionActions = useRoleActions(role, choice, page.setData, onUnauthorized);

  const back = (
    <Link className="applier-back" to="/applier">
      ← All roles
    </Link>
  );
  if (role === undefined) {
    return (
      <div className="applier-stack">
        {back}
        <Loading error={page.error} retry={page.reload} />
      </div>
    );
  }

  const picked = chosen ?? (role.needs_posting ? "posting" : "documents");
  const tab = !narrow && picked === "documents" ? "fit" : picked;
  const models = tracker.data?.models ?? [];
  const discuss = (next: ApplierSelection) => {
    setSelection(next);
    setPicked("chat");
  };
  const sent = sentText(role);
  const panel = (name: Tab, children: ReactNode) => {
    // On a wide page the documents stand beside the tabs. Panels only hide, so that
    // nothing the owner has typed is lost by looking at another one.
    const isBeside = name === "documents" && !narrow;
    return (
      <section
        key={name}
        id={`role-panel-${name}`}
        className="applier-role-panel"
        data-panel={name === "documents" ? "documents" : "side"}
        {...(isBeside
          ? { "aria-label": "Documents" }
          : { role: "tabpanel", "aria-labelledby": `role-tab-${name}` })}
        hidden={!isBeside && tab !== name}
      >
        {children}
      </section>
    );
  };

  const handleDelete = async () => {
    setDeleting(true);
    setDeleteError("");
    try {
      await apiRequest(roleApi(role.id), {
        method: "DELETE",
        json: {},
        schema: okSchema,
        onUnauthorized,
      });
      void navigate("/applier");
    } catch (failure) {
      setDeleteError(errorText(failure));
      setDeleting(false);
    }
  };

  const links = (
    <div className="applier-actions applier-role-links">
      {role.link !== null && (
        <a href={role.link} target="_blank" rel="noopener noreferrer">
          Open the posting&apos;s page
        </a>
      )}
      {!isEditing && (
        <button type="button" className="btn-quiet" onClick={() => setIsEditing(true)}>
          Edit details
        </button>
      )}
      {confirmDelete ? (
        <>
          <button
            type="button"
            className="btn-secondary applier-danger"
            disabled={deleting}
            onClick={() => void handleDelete()}
          >
            {deleting ? "Deleting…" : "Confirm delete"}
          </button>
          <button
            type="button"
            className="btn-quiet"
            disabled={deleting}
            onClick={() => setConfirmDelete(false)}
          >
            Cancel
          </button>
        </>
      ) : (
        <button
          type="button"
          className="btn-quiet applier-danger"
          disabled={deleting}
          onClick={() => setConfirmDelete(true)}
        >
          Delete role
        </button>
      )}
    </div>
  );
  const details = isEditing && (
    <DetailsForm role={role} actions={actions} onClose={() => setIsEditing(false)} />
  );

  return (
    <div className="applier-stack">
      {back}
      <header className="applier-role-head">
        <div>
          <h1 className="page-title">{roleTitle(role)}</h1>
          <p className="applier-role-line">
            {[role.company || "Company not named yet", role.location].filter(Boolean).join(" · ")}
            {role.deadline !== null && ` · Deadline ${formatDay(role.deadline)}`}
          </p>
          <div className="applier-actions applier-role-stage">
            <StageSelect role={role} actions={actions} />
            {sent && <p className="applier-meta">{sent}</p>}
          </div>
          {!phone && links}
        </div>
        <div className="applier-role-controls">
          {tracker.data && (
            <ModelBar
              index={tracker.data}
              onIndex={tracker.setData}
              onUnauthorized={onUnauthorized}
            />
          )}
          <PrepareButton role={role} actions={actions} choice={choice} />
          {role.status === "dealbreaker" && !isActive(role.latest_run) && (
            <button
              type="button"
              className="btn-secondary"
              disabled={actions.busy || choice === null || role.needs_posting}
              onClick={() => void actions.prepare(true)}
            >
              Prepare anyway
            </button>
          )}
        </div>
      </header>
      {hasRoleNotes(role, actions) && <RoleNotes role={role} actions={actions} />}
      {(page.error || tracker.error || deleteError) && (
        <p className="applier-error" role="alert">
          {deleteError || page.error || tracker.error}
        </p>
      )}
      {!phone && details}
      <div className="applier-role-body">
        <Tabs
          tabs={narrow ? ["documents", "fit", "posting", "chat"] : ["fit", "posting", "chat"]}
          current={tab}
          onPick={setPicked}
        />
        {panel(
          "documents",
          <DocumentsPanel
            role={role}
            models={models}
            onChange={page.setData}
            onDiscuss={discuss}
            onUnauthorized={onUnauthorized}
          />,
        )}
        {panel("fit", <FitPanel role={role} actions={actions} />)}
        {panel(
          "posting",
          <>
            {/* A phone has no room for them above the tabs. */}
            {phone && links}
            {phone && details}
            <PostingPanel
              role={role}
              actions={postingActions}
              onSaved={() => setPicked("posting")}
              onDiscuss={discuss}
            />
          </>,
        )}
        {panel(
          "chat",
          <QuestionsPanel
            role={role}
            choice={choice}
            actions={questionActions}
            selection={selection}
            onSelection={setSelection}
            onChange={page.setData}
            onUnauthorized={onUnauthorized}
          />,
        )}
      </div>
    </div>
  );
}
