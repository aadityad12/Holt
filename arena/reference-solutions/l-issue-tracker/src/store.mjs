import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { matchesQuery, parseQuery } from "./query.mjs";

export const VALID_STATUSES = new Set(["open", "in_progress", "closed"]);
export const PRIORITY_RANK = Object.freeze({
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});
const LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export class TrackerError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "TrackerError";
    this.code = code;
    this.details = details;
  }
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cloneIssue(issue) {
  return {
    ...issue,
    labels: [...issue.labels],
    blocked_by: [...issue.blocked_by],
    comments: issue.comments.map((c) => ({ ...c })),
  };
}

function toIsoNow(nowFn) {
  const raw = nowFn();
  const dt = raw instanceof Date ? raw : new Date(raw);
  if (!Number.isFinite(dt.getTime())) {
    throw new TrackerError("VALIDATION", "Clock returned invalid date");
  }
  return dt.toISOString();
}

export function validateTitle(title) {
  if (typeof title !== "string") {
    throw new TrackerError("VALIDATION", "title must be a string");
  }
  const trimmed = title.trim();
  if (trimmed.length === 0 || trimmed.length > 200) {
    throw new TrackerError("VALIDATION", "title must be 1 to 200 non-whitespace characters");
  }
  return trimmed;
}

export function validateBody(body) {
  if (body === undefined) return "";
  if (typeof body !== "string") {
    throw new TrackerError("VALIDATION", "body must be a string");
  }
  return body;
}

export function validateStatus(status) {
  if (status === undefined) return "open";
  if (typeof status !== "string" || !VALID_STATUSES.has(status)) {
    throw new TrackerError("VALIDATION", `Invalid status: ${String(status)}`);
  }
  return status;
}

export function validatePriority(priority) {
  if (priority === undefined) return "medium";
  if (typeof priority !== "string" || !Object.hasOwn(PRIORITY_RANK, priority)) {
    throw new TrackerError("VALIDATION", `Invalid priority: ${String(priority)}`);
  }
  return priority;
}

export function validateLabels(labels) {
  if (labels === undefined) return [];
  if (!Array.isArray(labels)) {
    throw new TrackerError("VALIDATION", "labels must be an array");
  }
  const out = new Set();
  for (const raw of labels) {
    if (typeof raw !== "string") {
      throw new TrackerError("VALIDATION", "each label must be a string");
    }
    const norm = raw.trim().toLowerCase();
    if (!LABEL_RE.test(norm)) {
      throw new TrackerError("VALIDATION", `Invalid label: ${raw}`);
    }
    out.add(norm);
  }
  return [...out].sort(cmpStr);
}

export function validateAssignee(assignee) {
  if (assignee === undefined || assignee === null) return null;
  if (typeof assignee !== "string" || assignee.trim().length === 0) {
    throw new TrackerError("VALIDATION", "assignee must be a non-empty string or null");
  }
  return assignee.trim();
}

export function validateBlockedBy(blockedBy, issuesMap, selfId = null) {
  if (blockedBy === undefined) return [];
  if (!Array.isArray(blockedBy)) {
    throw new TrackerError("VALIDATION", "blocked_by must be an array");
  }
  const unique = new Set();
  for (const dep of blockedBy) {
    if (!Number.isInteger(dep) || dep < 1) {
      throw new TrackerError("VALIDATION", `Invalid blocker id: ${String(dep)}`);
    }
    if (selfId !== null && dep === selfId) {
      throw new TrackerError("CYCLE", `Issue ${selfId} cannot block itself`);
    }
    if (!issuesMap.has(dep)) {
      throw new TrackerError("VALIDATION", `Unknown blocker issue id: ${dep}`);
    }
    unique.add(dep);
  }
  return [...unique].sort((a, b) => a - b);
}

export function detectCycleInMap(issuesMap) {
  // 0 unvisited, 1 visiting, 2 done
  const state = new Map();
  function dfs(id) {
    state.set(id, 1);
    const issue = issuesMap.get(id);
    if (issue) {
      for (const dep of issue.blocked_by) {
        const s = state.get(dep) ?? 0;
        if (s === 1) return true;
        if (s === 0 && dfs(dep)) return true;
      }
    }
    state.set(id, 2);
    return false;
  }
  for (const id of issuesMap.keys()) {
    if ((state.get(id) ?? 0) === 0 && dfs(id)) return true;
  }
  return false;
}

export function isIssueBlocked(issue, issuesMap) {
  if (issue.status === "closed") return false;
  for (const depId of issue.blocked_by) {
    const dep = issuesMap.get(depId);
    if (dep && dep.status !== "closed") return true;
  }
  return false;
}

export function openTracker(dir, options = {}) {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new TrackerError("VALIDATION", "dir must be a non-empty path");
  }
  const nowFn = options.now ?? (() => new Date());
  mkdirSync(dir, { recursive: true });
  const dataPath = join(dir, "tracker.json");

  let nextId = 1;
  const issues = new Map();

  if (existsSync(dataPath)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(dataPath, "utf8"));
    } catch {
      throw new TrackerError("VALIDATION", "Corrupt tracker.json");
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      !Number.isInteger(parsed.next_id) ||
      parsed.next_id < 1 ||
      !Array.isArray(parsed.issues)
    ) {
      throw new TrackerError("VALIDATION", "Invalid tracker.json schema");
    }
    nextId = parsed.next_id;
    for (const item of parsed.issues) {
      issues.set(item.id, cloneIssue(item));
    }
  }

  function save() {
    const ordered = [...issues.values()].sort((a, b) => a.id - b.id);
    const payload = `${JSON.stringify({ schema_version: 1, next_id: nextId, issues: ordered })}\n`;
    const tempPath = join(dir, `.tracker.${randomUUID()}.tmp`);
    writeFileSync(tempPath, payload, "utf8");
    renameSync(tempPath, dataPath);
  }

  const tracker = {
    create(input) {
      if (input === null || typeof input !== "object" || Array.isArray(input)) {
        throw new TrackerError("VALIDATION", "Issue input must be an object");
      }
      const title = validateTitle(input.title);
      const body = validateBody(input.body);
      const status = validateStatus(input.status);
      const priority = validatePriority(input.priority);
      const labels = validateLabels(input.labels);
      const assignee = validateAssignee(input.assignee);
      const id = nextId;
      const blocked_by = validateBlockedBy(input.blocked_by, issues, id);
      const nowIso = toIsoNow(nowFn);

      const issue = {
        id,
        title,
        body,
        status,
        priority,
        labels,
        assignee,
        blocked_by,
        created_at: nowIso,
        updated_at: nowIso,
        closed_at: status === "closed" ? nowIso : null,
        comments: [],
      };
      nextId += 1;
      issues.set(id, issue);
      save();
      return cloneIssue(issue);
    },

    get(id) {
      if (!Number.isInteger(id) || id < 1) return null;
      const found = issues.get(id);
      return found ? cloneIssue(found) : null;
    },

    update(id, patch) {
      if (!Number.isInteger(id) || !issues.has(id)) {
        throw new TrackerError("NOT_FOUND", `Issue ${id} not found`);
      }
      if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
        throw new TrackerError("VALIDATION", "Patch must be an object");
      }
      const current = issues.get(id);
      const next = cloneIssue(current);

      if (Object.hasOwn(patch, "title")) next.title = validateTitle(patch.title);
      if (Object.hasOwn(patch, "body")) next.body = validateBody(patch.body);
      if (Object.hasOwn(patch, "status")) next.status = validateStatus(patch.status);
      if (Object.hasOwn(patch, "priority")) next.priority = validatePriority(patch.priority);
      if (Object.hasOwn(patch, "labels")) next.labels = validateLabels(patch.labels);
      if (Object.hasOwn(patch, "assignee")) next.assignee = validateAssignee(patch.assignee);
      if (Object.hasOwn(patch, "blocked_by")) {
        next.blocked_by = validateBlockedBy(patch.blocked_by, issues, id);
      }

      // Check cycle on tentative map
      const trial = new Map(issues);
      trial.set(id, next);
      if (detectCycleInMap(trial)) {
        throw new TrackerError("CYCLE", `Updating issue ${id} creates a dependency cycle`);
      }

      const nowIso = toIsoNow(nowFn);
      next.updated_at = nowIso;
      if (next.status === "closed" && current.status !== "closed") {
        next.closed_at = nowIso;
      } else if (next.status !== "closed") {
        next.closed_at = null;
      }

      issues.set(id, next);
      save();
      return cloneIssue(next);
    },

    delete(id) {
      if (!Number.isInteger(id) || !issues.has(id)) return false;
      issues.delete(id);
      for (const other of issues.values()) {
        if (other.blocked_by.includes(id)) {
          other.blocked_by = other.blocked_by.filter((dep) => dep !== id);
        }
      }
      save();
      return true;
    },

    addComment(id, commentInput) {
      if (!Number.isInteger(id) || !issues.has(id)) {
        throw new TrackerError("NOT_FOUND", `Issue ${id} not found`);
      }
      if (
        commentInput === null ||
        typeof commentInput !== "object" ||
        Array.isArray(commentInput)
      ) {
        throw new TrackerError("VALIDATION", "Comment must be an object");
      }
      if (typeof commentInput.author !== "string" || commentInput.author.trim().length === 0) {
        throw new TrackerError("VALIDATION", "Comment author must be a non-empty string");
      }
      if (typeof commentInput.body !== "string" || commentInput.body.trim().length === 0) {
        throw new TrackerError("VALIDATION", "Comment body must be a non-empty string");
      }
      const issue = issues.get(id);
      const nowIso = toIsoNow(nowFn);
      const commentId =
        issue.comments.length === 0 ? 1 : issue.comments[issue.comments.length - 1].id + 1;
      const comment = {
        id: commentId,
        author: commentInput.author.trim(),
        body: commentInput.body.trim(),
        created_at: nowIso,
      };
      issue.comments.push(comment);
      issue.updated_at = nowIso;
      save();
      return { ...comment };
    },

    list(listOptions = {}) {
      const sort = listOptions.sort ?? "id";
      const order = listOptions.order ?? "asc";
      const offset = listOptions.offset ?? 0;
      const limit = listOptions.limit;

      if (!["id", "priority", "created_at", "updated_at"].includes(sort)) {
        throw new TrackerError("VALIDATION", `Invalid sort field: ${String(sort)}`);
      }
      if (order !== "asc" && order !== "desc") {
        throw new TrackerError("VALIDATION", `Invalid sort order: ${String(order)}`);
      }
      if (!Number.isInteger(offset) || offset < 0) {
        throw new TrackerError("VALIDATION", "offset must be a non-negative integer");
      }
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
        throw new TrackerError("VALIDATION", "limit must be a non-negative integer");
      }

      const ast =
        typeof listOptions.query === "string" && listOptions.query.trim().length > 0
          ? parseQuery(listOptions.query)
          : null;

      let matched = [...issues.values()];
      if (ast !== null) {
        const ctx = { issuesById: issues };
        matched = matched.filter((issue) => matchesQuery(issue, ast, ctx));
      }

      const dirSign = order === "asc" ? 1 : -1;
      matched.sort((a, b) => {
        let cmp = 0;
        if (sort === "id") {
          cmp = a.id - b.id;
        } else if (sort === "priority") {
          cmp = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        } else if (sort === "created_at") {
          cmp = cmpStr(a.created_at, b.created_at);
        } else if (sort === "updated_at") {
          cmp = cmpStr(a.updated_at, b.updated_at);
        }
        if (cmp !== 0) return cmp * dirSign;
        return a.id - b.id;
      });

      const total = matched.length;
      const sliced =
        limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + limit);
      return {
        issues: sliced.map(cloneIssue),
        total,
      };
    },

    stats() {
      const byPriority = { low: 0, medium: 0, high: 0, critical: 0 };
      const labelCounts = new Map();
      let open = 0;
      let in_progress = 0;
      let closed = 0;
      let blocked = 0;
      let comments = 0;

      for (const issue of issues.values()) {
        if (issue.status === "open") open += 1;
        else if (issue.status === "in_progress") in_progress += 1;
        else if (issue.status === "closed") closed += 1;

        if (isIssueBlocked(issue, issues)) blocked += 1;
        byPriority[issue.priority] += 1;
        comments += issue.comments.length;
        for (const label of issue.labels) {
          labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
        }
      }

      const by_label = {};
      for (const label of [...labelCounts.keys()].sort(cmpStr)) {
        by_label[label] = labelCounts.get(label);
      }

      return {
        total: issues.size,
        open,
        in_progress,
        closed,
        blocked,
        comments,
        by_priority: byPriority,
        by_label,
      };
    },

    /** Internal snapshot helpers used by transfer.mjs for atomic imports. */
    _snapshot() {
      return {
        nextId,
        issues: new Map([...issues.entries()].map(([k, v]) => [k, cloneIssue(v)])),
        nowIso: () => toIsoNow(nowFn),
      };
    },

    _commit(newIssuesMap, newNextId) {
      issues.clear();
      for (const [k, v] of newIssuesMap.entries()) {
        issues.set(k, cloneIssue(v));
      }
      nextId = newNextId;
      save();
    },
  };

  return tracker;
}
