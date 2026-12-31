import { createServer } from "node:http";
import { verifyApiKey } from "./auth.mjs";

const MAX_JSON_BODY_BYTES = 64 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        const err = new Error("Payload too large");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export function renderDirectoryPage(title, fileNames) {
  const items = fileNames.map((name) => `<li><a href="/files/${name}">${name}</a></li>`).join("\n");
  return `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><ul>\n${items}\n</ul></body></html>`;
}

export function sendFileDownload(req, res, buf, contentType = "application/octet-stream") {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, max-age=60");
  res.setHeader("Accept-Ranges", "bytes");

  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === "string") {
    const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader.trim());
    if (!match) {
      res.writeHead(416, { "Content-Range": `bytes */${buf.length}` });
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start > end || end >= buf.length) {
      res.writeHead(416, { "Content-Range": `bytes */${buf.length}` });
      res.end();
      return;
    }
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
      if (req.method === "POST" && url.pathname === "/shares") {
        const token = req.headers["x-session-token"];
        const auth = sessions.authenticate(token);
        if (!auth && !verifyApiKey(req.headers["x-api-key"], apiKey)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const body = await readJsonBody(req);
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
        const share = shares.consume(shareId);
        if (!share) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        const data = storage.get(share.relPath);
        if (!data) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing file" }));
          return;
        }
        sendFileDownload(req, res, data);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    } catch (err) {
      const code = err && typeof err.statusCode === "number" ? err.statusCode : 500;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : "server error" }));
    }
  });
}
