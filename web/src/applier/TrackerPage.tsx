import {
  APPLIER_CELL_CHARS,
  APPLIER_PARALLEL,
  applierApplicationSummarySchema,
  applierIndexSchema,
  extractFirstHttpUrl,
  isLinkOnlyText,
  type ApplierApplication,
  type ApplierApplicationSummary,
  type ApplierColumn,
  type ApplierIndex,
  type ApplierUpdate,
  type ChatModelChoice,
} from "@holt/shared";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { apiRequest } from "../api.js";
import { AddRole, type NewRole } from "./AddRole.js";
import { ColumnsEditor } from "./ColumnsEditor.js";
import {
  API,
  columnLabel,
  daysSince,
  errorText,
  formatDay,
  isActive,
  modelText,
  roleTitle,
  scoreText,
  STAGE_GROUPS,
  useApplierData,
  useNarrow,
  type AuthProps,
} from "./data.js";
import { savedPosting } from "./save.js";
import { SaveToHolt } from "./SaveToHolt.js";
import {
  ActionMenu,
  hasRoleNotes,
  Loading,
  ModelBar,
  MoreDots,
  PrepareButton,
  RoleNotes,
  StageSelect,
  useRoleActions,
  type MenuItem,
  type RoleActions,
} from "./parts.js";

const PREPARE_ALL_LIMIT = 200;
const isBusy = (index: ApplierIndex) =>
  index.applications.some(({ latest_run }) => isActive(latest_run));
const roles = (count: number) => `${count} ${count === 1 ? "role" : "roles"}`;

/** A cell the owner fills in: it reads as text and turns into a field when picked. */
function EditCell({
  label,
  value,
  shown = value,
  type = "text",
  disabled,
  onSave,
}: {
  label: string;
  value: string;
  shown?: string;
  type?: "text" | "date";
  disabled: boolean;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string>();
  if (draft === undefined) {
    return (
      <button
        type="button"
        className="applier-cell"
        data-empty={value === ""}
        aria-label={value === "" ? `Add ${label}` : `${label}: ${shown}. Change`}
        disabled={disabled}
        onClick={() => setDraft(value)}
      >
        {value === "" ? "Add" : shown}
      </button>
    );
  }
  const save = () => {
    setDraft(undefined);
    if (draft.trim() !== value) onSave(draft.trim());
  };
  return (
    <input
      className="text-field applier-cell-input"
      autoFocus
      type={type}
      aria-label={label}
      maxLength={APPLIER_CELL_CHARS}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={save}
      onKeyDown={(event) => {
        if (event.key === "Enter") save();
        if (event.key === "Escape") setDraft(undefined);
      }}
    />
  );
}

function Score({ role }: { role: ApplierApplicationSummary }) {
  if (role.score_override !== null) {
    return (
      <span className="applier-score">
        <strong className="applier-fit">{scoreText(role.score_override)}</strong>
        <span className="applier-meta">
          Yours. {role.score === null ? "Holt has no score yet" : `Holt's: ${role.score}`}
        </span>
      </span>
    );
  }
  return role.score === null ? (
    <span className="applier-meta">Not scored</span>
  ) : (
    <strong className="applier-fit">{scoreText(role.score)}</strong>
  );
}

const isOut = (role: ApplierApplicationSummary) =>
  ["applied", "assessment", "interview", "offer"].includes(role.status);

function Sent({ role }: { role: ApplierApplicationSummary }) {
  if (role.sent !== null) {
    return (
      <span className="applier-score">
        <span>{role.sent.version === null ? "Not from Holt" : `Version ${role.sent.version}`}</span>
        <span className="applier-meta">{formatDay(role.sent.date)}</span>
      </span>
    );
  }
  return <span className="applier-meta">{isOut(role) ? "Not recorded" : "Not sent"}</span>;
}

function sinceText(date: string): string {
  const days = daysSince(date);
  return days === 0 ? "Sent today" : `${days} ${days === 1 ? "day" : "days"} since sent`;
}

function Cell({
  column,
  role,
  actions,
  models,
}: {
  column: ApplierColumn;
  role: ApplierApplicationSummary;
  actions: RoleActions;
  models: ApplierIndex["models"];
}): ReactNode {
  const save = (change: ApplierUpdate) => void actions.update(change as { link?: string });
  const edit = { label: columnLabel(column).toLowerCase(), disabled: actions.busy };
  switch (column.id) {
    case "company":
      return role.company || <span className="applier-meta">Not named yet</span>;
    case "role":
      return (
        <Link className="applier-role-link" to={`/applier/roles/${role.id}`}>
          {roleTitle(role)}
        </Link>
      );
    case "status":
      return (
        <span className="applier-score">
          <StageSelect role={role} actions={actions} />
          {role.status === "applied" && role.sent !== null && (
            <span className="applier-meta">{sinceText(role.sent.date)}</span>
          )}
        </span>
      );
    case "score":
      return <Score role={role} />;
    case "sent":
      return <Sent role={role} />;
    case "source":
    case "location": {
      const field = column.id;
      return (
        <EditCell {...edit} value={role[field]} onSave={(value) => save({ [field]: value })} />
      );
    }
    case "deadline":
      return (
        <EditCell
          {...edit}
          type="date"
          value={role.deadline ?? ""}
          shown={role.deadline === null ? "" : formatDay(role.deadline)}
          onSave={(value) => save({ deadline: value === "" ? null : value })}
        />
      );
    case "model":
      return role.latest_run === null ? (
        <span className="applier-meta">None yet</span>
      ) : (
        modelText(role.latest_run, models)
      );
    default:
      return (
        <EditCell
          {...edit}
          label={columnLabel(column)}
          value={role.cells[column.id] ?? ""}
          onSave={(value) => save({ cells: { [column.id]: value } })}
        />
      );
  }
}

function Row({
  role,
  columns,
  index,
  isCard,
  onChange,
  onUnauthorized,
}: AuthProps & {
  role: ApplierApplicationSummary;
  columns: readonly ApplierColumn[];
  index: ApplierIndex;
  isCard: boolean;
  onChange: (next: ApplierApplication) => void;
}) {
  const navigate = useNavigate();
  const actions = useRoleActions(role, index.choice, onChange, onUnauthorized);
  const cell = (column: ApplierColumn) => (
    <Cell column={column} role={role} actions={actions} models={index.models} />
  );
  const items: MenuItem[] = [
    { label: "Open role", onPick: () => void navigate(`/applier/roles/${role.id}`) },
  ];
  if (role.link !== null) {
    const { link } = role;
    items.push({
      label: "Open the posting's page",
      onPick: () => window.open(link, "_blank", "noopener,noreferrer"),
    });
  }
  const isRunning = isActive(role.latest_run);
  if (!isRunning && role.status !== "queued") {
    const isBlocked = role.status === "dealbreaker";
    items.push({
      label: isBlocked
        ? "Prepare anyway"
        : role.latest_version === null
          ? "Prepare"
          : "Prepare again",
      disabled: actions.busy || index.choice === null || role.needs_posting,
      onPick: () => void actions.prepare(isBlocked),
    });
  }
  const buttons = (
    <div className="applier-row-actions">
      {role.needs_posting ? (
        <Link
          className="btn-primary"
          to={`/applier/roles/${role.id}`}
          aria-label={`Add the posting: ${roleTitle(role)}`}
        >
          Add posting
        </Link>
      ) : isRunning || role.status === "queued" ? (
        <PrepareButton role={role} actions={actions} choice={index.choice} />
      ) : (
        role.status === "ready" && (
          <Link
            className="btn-primary"
            to={`/applier/roles/${role.id}`}
            aria-label={`Review: ${roleTitle(role)}`}
          >
            Review
          </Link>
        )
      )}
      <ActionMenu label={`More for ${roleTitle(role)}`} items={items}>
        <MoreDots />
      </ActionMenu>
    </div>
  );
  const notes = hasRoleNotes(role, actions) ? <RoleNotes role={role} actions={actions} /> : null;

  if (isCard) {
    const company = columns.find(({ id }) => id === "company");
    return (
      <li className="applier-card" data-stage={role.status}>
        <div className="applier-card-head">
          <h2>{cell({ id: "role", label: null, shown: true })}</h2>
          {company && <p>{cell(company)}</p>}
        </div>
        <dl>
          {columns
            .filter(({ id }) => id !== "role" && id !== "company")
            // Before anything is sent the status says so already.
            .filter(({ id }) => id !== "sent" || role.sent !== null || isOut(role))
            .map((column) => (
              <div key={column.id} data-column={column.id}>
                <dt>{columnLabel(column)}</dt>
                <dd>{cell(column)}</dd>
              </div>
            ))}
        </dl>
        {notes}
        {buttons}
      </li>
    );
  }
  return (
    <tbody data-stage={role.status} aria-label={roleTitle(role)}>
      <tr>
        {columns.map((column) =>
          column.id === "role" ? (
            <th key={column.id} scope="row">
              {cell(column)}
            </th>
          ) : (
            <td key={column.id}>{cell(column)}</td>
          ),
        )}
        <td className="applier-actions-cell">{buttons}</td>
      </tr>
      {notes && (
        <tr className="applier-notes-row">
          <td colSpan={columns.length + 1}>{notes}</td>
        </tr>
      )}
    </tbody>
  );
}

function PrepareAll({
  ids,
  index,
  onIndex,
  onClose,
  onUnauthorized,
}: AuthProps & {
  ids: readonly string[];
  index: ApplierIndex & { choice: ChatModelChoice };
  onIndex: (next: ApplierIndex) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function start() {
    setBusy(true);
    setError("");
    try {
      onIndex(
        await apiRequest(`${API}/prepare`, {
          method: "POST",
          json: { ids, choice: index.choice },
          schema: applierIndexSchema,
          onUnauthorized,
        }),
      );
      onClose();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  return (
    <section className="applier-panel applier-stack" aria-labelledby="prepare-all">
      <h2 id="prepare-all">
        Prepare {roles(ids.length)} with {modelText(index.choice, index.models)}?
      </h2>
      <p>
        These are the roles in Queued. Holt works on {APPLIER_PARALLEL} at a time, and the others
        wait for their turn. You can stop each one.
      </p>
      {error && (
        <p className="applier-error" role="alert">
          {error}
        </p>
      )}
      <div className="applier-actions">
        <button
          type="button"
          className="btn-primary"
          autoFocus
          disabled={busy || ids.length === 0}
          onClick={() => void start()}
        >
          Prepare {roles(ids.length)}
        </button>
        <button type="button" className="btn-quiet" onClick={onClose}>
          Cancel
        </button>
      </div>
    </section>
  );
}

/** What My profile still needs before Prepare can do all of its work. */
function ProfileGap({ profile }: { profile: ApplierIndex["profile"] }) {
  let text: string | undefined;
  if (!profile.about) {
    text = "Prepare writes only from your own facts, and About me is still empty.";
  } else if (!profile.work_authorization || !profile.degree) {
    const missing = [
      ...(profile.work_authorization ? [] : ["work authorization"]),
      ...(profile.degree ? [] : ["degree"]),
    ];
    text = `Holt cannot look for dealbreakers properly without your ${missing.join(" and ")}.`;
  }
  return text === undefined ? null : (
    <p className="applier-verdict" data-verdict="unclear">
      {text} <Link to="/applier/profile">Open My profile</Link>
    </p>
  );
}

function prefillOf(state: unknown): NewRole | undefined {
  const text = (state as { prefillPosting?: unknown } | null)?.prefillPosting;
  if (typeof text !== "string" || text === "") return undefined;
  const link = extractFirstHttpUrl(text);
  return { link: link ?? "", posting: isLinkOnlyText(text, link) ? "" : text };
}

export function TrackerPage({ onUnauthorized }: AuthProps) {
  const tracker = useApplierData(API, applierIndexSchema, onUnauthorized, isBusy);
  const isCard = useNarrow();
  const { state, hash } = useLocation();
  const navigate = useNavigate();
  const [saved] = useState(() => savedPosting(hash));
  const [prefill] = useState(() => saved ?? prefillOf(state));
  const [panel, setPanel] = useState<"add" | "columns" | "prepare" | "save" | undefined>(
    prefill === undefined ? undefined : "add",
  );
  const [notice, setNotice] = useState(
    saved === undefined ? "" : "This is the text of the page you were on. Check it, then add it.",
  );
  // The posting leaves the address, and with it the browser's history.
  useEffect(() => {
    if (hash !== "") void navigate({ hash: "" }, { replace: true, state });
  }, [hash, state, navigate]);
  const index = tracker.data;
  if (index === undefined) return <Loading error={tracker.error} retry={tracker.reload} />;

  const { applications, choice } = index;
  const columns = index.columns.filter(({ shown }) => shown);
  const queued = applications
    .filter(({ status, needs_posting }) => status === "queued" && !needs_posting)
    .slice(0, PREPARE_ALL_LIMIT)
    .map(({ id }) => id);
  const change = (next: ApplierApplication) => {
    const summary = applierApplicationSummarySchema.parse(next);
    tracker.setData(
      (prior) =>
        prior && {
          ...prior,
          applications: prior.applications.some(({ id }) => id === summary.id)
            ? prior.applications.map((role) => (role.id === summary.id ? summary : role))
            : [summary, ...prior.applications],
        },
    );
  };
  const close = () => {
    setNotice("");
    setPanel(undefined);
  };
  const rows = STAGE_GROUPS.flatMap(({ title, stages }) => {
    const group = stages.flatMap((stage) => applications.filter(({ status }) => status === stage));
    if (group.length === 0) return [];
    return [
      ...(isCard
        ? []
        : [
            <tbody key={title} className="applier-group">
              <tr>
                <th scope="colgroup" colSpan={columns.length + 1}>
                  {title} <span className="applier-group-count">{group.length}</span>
                </th>
              </tr>
            </tbody>,
          ]),
      ...group.map((role) => (
        <Row
          key={role.id}
          role={role}
          columns={columns}
          index={index}
          isCard={isCard}
          onChange={change}
          onUnauthorized={onUnauthorized}
        />
      )),
    ];
  });

  return (
    <div className="applier-stack">
      <div className="applier-toolbar">
        <ModelBar index={index} onIndex={tracker.setData} onUnauthorized={onUnauthorized} />
        <div className="applier-toolbar-actions">
          <button
            type="button"
            className="btn-primary"
            aria-expanded={panel === "add"}
            onClick={() => {
              setNotice("");
              setPanel("add");
            }}
          >
            Add role
          </button>
          <ActionMenu
            label="More for the tracker"
            items={[
              {
                label:
                  choice === null || queued.length === 0
                    ? "Prepare all (no queued roles)"
                    : `Prepare all: ${roles(queued.length)} with ${modelText(choice, index.models)}`,
                disabled: choice === null || queued.length === 0,
                onPick: () => setPanel("prepare"),
              },
              { label: "Change columns", onPick: () => setPanel("columns") },
              { label: "Save from LinkedIn or Handshake", onPick: () => setPanel("save") },
            ]}
          >
            <MoreDots />
          </ActionMenu>
        </div>
      </div>
      <ProfileGap profile={index.profile} />
      <p className={notice ? "applier-meta" : "visually-hidden"} role="status">
        {notice}
      </p>
      {panel === "add" && (
        <AddRole
          initial={prefill ?? { link: "", posting: "" }}
          onUnauthorized={onUnauthorized}
          onCancel={close}
          onLinkAdded={change}
          onAdded={(role) => {
            change(role);
            close();
            setNotice(`${roleTitle(role)} was added.`);
          }}
        />
      )}
      {panel === "save" && <SaveToHolt onClose={close} />}
      {panel === "columns" && (
        <ColumnsEditor
          columns={index.columns}
          onIndex={tracker.setData}
          onClose={close}
          onUnauthorized={onUnauthorized}
        />
      )}
      {panel === "prepare" && choice !== null && (
        <PrepareAll
          ids={queued}
          index={{ ...index, choice }}
          onIndex={tracker.setData}
          onClose={close}
          onUnauthorized={onUnauthorized}
        />
      )}
      {tracker.error && (
        <p className="applier-error" role="alert">
          {tracker.error} The list may be out of date.
        </p>
      )}
      {applications.length === 0 ? (
        panel !== "add" && (
          <div className="applier-empty">
            <h2>No roles yet</h2>
            <p>
              Add the link of a job posting, or its text. Prepare then looks for dealbreakers,
              scores how well you fit, and writes a resume and cover letter for it.
            </p>
          </div>
        )
      ) : isCard ? (
        <ul className="applier-cards" aria-label="Roles">
          {rows}
        </ul>
      ) : (
        <div className="applier-table-frame">
          <table className="applier-table">
            <caption className="visually-hidden">Roles</caption>
            <thead>
              <tr>
                {columns.map((column) => (
                  <th key={column.id} scope="col">
                    {columnLabel(column)}
                  </th>
                ))}
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            {rows}
          </table>
        </div>
      )}
    </div>
  );
}
