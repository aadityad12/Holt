import { createServer } from "node:http";
import { verifyApiKey } from "./auth.mjs";

const MAX_JSON_BODY_BYTES = 64 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (message, statusCode) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = statusCode;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        fail("Payload too large", 413);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          fail("JSON body must be an object", 400);
          return;
        }
        settled = true;
        resolve(parsed);
      } catch {
        fail("Invalid JSON body", 400);
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function renderDirectoryPage(title, fileNames) {
  const items = fileNames.map((name) => `<li><a href="/files/${name}">${name}</a></li>`).join("\n");
  return `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><ul>\n${items}\n</ul></body></html>`;
}

function parseByteRange(rangeHeader, totalLength) {
  if (totalLength === 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return null;
  const [, startStr, endStr] = match;
  if (startStr === "" && endStr === "") return null;

  let start;
  let end;
  if (startStr === "") {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalLength - suffix);
    end = totalLength - 1;
  } else if (endStr === "") {
    start = Number(startStr);
    if (!Number.isSafeInteger(start) || start >= totalLength) return null;
    end = totalLength - 1;
  } else {
    start = Number(startStr);
    end = Number(endStr);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
    if (start > end || start >= totalLength) return null;
    end = Math.min(end, totalLength - 1);
  }
  return { start, end };
}

export function sendFileDownload(req, res, buf, contentType = "application/octet-stream") {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, max-age=60");
  res.setHeader("Accept-Ranges", "bytes");

  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === "string") {
    const parsed = parseByteRange(rangeHeader, buf.length);
    if (!parsed) {
      res.writeHead(416, { "Content-Range": `bytes */${buf.length}` });
      res.end();
      return;
    }
    const { start, end } = parsed;
    const slice = buf.subarray(start, end);
    res.writeHead(206, {
      "Content-Type": contentType,
      "Content-Range": `bytes ${start}-${end}/${buf.length}`,
      "Content-Length": String(slice.length),
    });
    res.end(slice);
    return;
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(buf.length),
  });
  res.end(buf);
}

export function createFileShareServer({ storage, shares, sessions, apiKey }) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/files/")) {
        let relPath;
        try {
          relPath = decodeURIComponent(url.pathname.slice("/files/".length));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid file path encoding" }));
          return;
        }
        const data = storage.get(relPath);
        if (!data) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        sendFileDownload(req, res, data);
        return;
      }
      if (req.method === "POST" && url.pathname === "/shares") {
        const token = req.headers["x-session-token"];
        const auth = sessions.authenticate(token);
        if (!auth && !verifyApiKey(req.headers["x-api-key"], apiKey)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.path !== "string" || body.path.trim().length === 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "path must be a non-empty string" }));
          return;
        }
        if (!storage.has(body.path)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "file not found" }));
          return;
        }
        const share = shares.create(body.path, {
          maxDownloads: body.maxDownloads,
          ttlMs: body.ttlMs,
        });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ share }));
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/download/")) {
        const shareId = url.pathname.slice("/download/".length);
        const peeked = shares.peek(shareId);
        if (!peeked) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        const data = storage.get(peeked.relPath);
        if (!data) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing file" }));
          return;
        }
        const consumed = shares.consume(shareId);
        if (!consumed) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        sendFileDownload(req, res, data);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    } catch (err) {
      const isClientErr =
        (err &&
          typeof err.statusCode === "number" &&
          err.statusCode >= 400 &&
          err.statusCode < 500) ||
        err instanceof RangeError;
      const code =
        err && typeof err.statusCode === "number"
          ? err.statusCode
          : err instanceof RangeError
            ? 400
            : 500;
      const headers = { "Content-Type": "application/json" };
      if (code === 413) headers.Connection = "close";
      res.writeHead(code, headers);
      res.end(
        JSON.stringify({
          error: isClientErr && err instanceof Error ? err.message : "internal server error",
        }),
      );
    }
  });
}
