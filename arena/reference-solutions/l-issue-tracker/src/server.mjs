import { createServer } from "node:http";
import { TrackerError } from "./store.mjs";
import { exportIssues, importIssues } from "./transfer.mjs";

const MAX_BODY_BYTES = 1024 * 1024;

function readBodyText(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let rejected = false;
    req.on("data", (chunk) => {
      if (rejected) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejected = true;
        const err = new Error("Request body exceeds 1 MiB limit");
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!rejected) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!rejected) reject(err);
    });
  });
}

async function readJsonBody(req) {
  const raw = await readBodyText(req);
  try {
    return JSON.parse(raw);
  } catch {
    throw new TrackerError("VALIDATION", "Invalid JSON body");
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function parseOptionalInt(raw, name) {
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new TrackerError("VALIDATION", `Invalid ${name}: ${raw}`);
  }
  return Number(raw);
}

function statusForError(err) {
  if (err && typeof err.statusCode === "number") return err.statusCode;
  if (err instanceof TrackerError) {
    if (err.code === "NOT_FOUND") return 404;
    if (err.code === "CYCLE") return 409;
    return 400;
  }
  return 500;
}

export function createTrackerServer(tracker) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const { pathname, searchParams } = url;
      const method = req.method ?? "GET";

      if (pathname === "/health") {
        if (method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === "/stats") {
        if (method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
        return sendJson(res, 200, tracker.stats());
      }

      if (pathname === "/export") {
        if (method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
        const format = searchParams.get("format") ?? "json";
        const query = searchParams.get("q") ?? undefined;
        const payload = exportIssues(tracker, {
          format,
          ...(query !== undefined ? { query } : {}),
        });
        const contentType =
          format === "csv"
            ? "text/csv"
            : format === "jsonl"
              ? "application/x-ndjson"
              : "application/json";
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": Buffer.byteLength(payload),
        });
        res.end(payload);
        return;
      }

      if (pathname === "/import") {
        if (method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
        const format = searchParams.get("format") ?? "json";
        const mode = searchParams.get("mode") ?? "append";
        const raw = await readBodyText(req);
        const result = importIssues(tracker, raw, { format, mode });
        return sendJson(res, 200, result);
      }

      if (pathname === "/issues") {
        if (method === "GET") {
          const query = searchParams.get("q") ?? undefined;
          const sort = searchParams.get("sort") ?? undefined;
          const order = searchParams.get("order") ?? undefined;
          const limit = parseOptionalInt(searchParams.get("limit"), "limit");
          const offset = parseOptionalInt(searchParams.get("offset"), "offset");
          const result = tracker.list({
            ...(query !== undefined ? { query } : {}),
            ...(sort !== undefined ? { sort } : {}),
            ...(order !== undefined ? { order } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(offset !== undefined ? { offset } : {}),
          });
          return sendJson(res, 200, result);
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const issue = tracker.create(body);
          return sendJson(res, 201, { issue });
        }
        return sendJson(res, 405, { error: "method not allowed" });
      }

      const commentMatch = /^\/issues\/(\d+)\/comments$/.exec(pathname);
      if (commentMatch) {
        if (method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
        const id = Number(commentMatch[1]);
        const body = await readJsonBody(req);
        const comment = tracker.addComment(id, body);
        return sendJson(res, 201, { comment });
      }

      const issueMatch = /^\/issues\/(\d+)$/.exec(pathname);
      if (issueMatch) {
        const id = Number(issueMatch[1]);
        if (method === "GET") {
          const issue = tracker.get(id);
          if (!issue)
            return sendJson(res, 404, { error: `Issue ${id} not found`, code: "NOT_FOUND" });
          return sendJson(res, 200, { issue });
        }
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const issue = tracker.update(id, body);
          return sendJson(res, 200, { issue });
        }
        if (method === "DELETE") {
          const deleted = tracker.delete(id);
          if (!deleted) {
            return sendJson(res, 404, { error: `Issue ${id} not found`, code: "NOT_FOUND" });
          }
          return sendJson(res, 200, { deleted: true });
        }
        return sendJson(res, 405, { error: "method not allowed" });
      }

      return sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const status = statusForError(err);
      const code = err instanceof TrackerError ? err.code : undefined;
      sendJson(res, status, {
        error: err instanceof Error ? err.message : String(err),
        ...(code ? { code } : {}),
      });
    }
  });

  return {
    server,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
          server.off("error", rejectListen);
          const addr = server.address();
          const boundPort = typeof addr === "object" && addr ? addr.port : port;
          resolveListen({ host, port: boundPort, url: `http://${host}:${boundPort}` });
        });
      });
    },
    close() {
      return new Promise((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}
