import type { FastifyInstance } from "fastify";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import { markup } from "../html.js";
import { PairingLimiter, redeemPairingCode } from "./pairing.js";
import { peerOf } from "./rules.js";
import { sessionCookie } from "./sessions.js";

/**
 * The pairing routes. They pass the identity and Origin rules but need no
 * cookie, because they create it (see rules.ts):
 *
 *   GET  /pair      a small static page with one form
 *   GET  /pair.js   the page's only script, which posts the form as JSON
 *   POST /api/pair  {code, device_label} -> a session cookie
 */

export interface PairingRouteDependencies {
  db: Db;
  audit: AuditFn;
  limiter: PairingLimiter;
  now: () => number;
}

/** The longest device label. Longer ones are refused. */
export const MAX_DEVICE_LABEL_CHARS = 64;
const DEFAULT_DEVICE_LABEL = "device";

/** The answer to every failed attempt, whatever the reason, so none reveals whether a code exists. */
const PAIRING_FAILED = { error: "pairing_failed" } as const;

/**
 * A device label as it is stored: trimmed, at most MAX_DEVICE_LABEL_CHARS
 * characters, without control, format or line-separator characters (it is
 * printed by `holt-admin sessions`). Empty becomes "device". Undefined when it
 * may not be used.
 */
export function cleanDeviceLabel(value: unknown): string | undefined {
  if (value === undefined) {
    return DEFAULT_DEVICE_LABEL;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const label = value.trim();
  if (
    Array.from(label).length > MAX_DEVICE_LABEL_CHARS ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label)
  ) {
    return undefined;
  }
  return label === "" ? DEFAULT_DEVICE_LABEL : label;
}

/** The page's only script. Kept small; it never writes HTML, only text. */
export const PAIR_SCRIPT = `"use strict";
(function () {
  var form = document.getElementById("pair");
  var status = document.getElementById("status");
  if (!form || !status) return;
  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var data = new FormData(form);
    status.textContent = "Checking the code\\u2026";
    fetch("/api/pair", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: String(data.get("code") || ""),
        device_label: String(data.get("device_label") || "")
      })
    }).then(function (response) {
      if (response.ok) {
        status.textContent = "Paired. This browser is signed in.";
        window.location.assign("/audit");
      } else if (response.status === 429) {
        status.textContent = "Too many failed attempts. Wait 10 minutes, then try again.";
      } else {
        status.textContent = "That code did not work. Run holt-admin pair for a new one.";
      }
    }, function () {
      status.textContent = "Holt could not be reached. Try again.";
    });
  });
})();
`;

const PAGE_STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;margin:16px;max-width:28rem;color:#1b1b1b;background:#fff}" +
  "label{display:block;margin:12px 0 4px}input{font:inherit;width:100%;box-sizing:border-box;padding:8px}" +
  "button{font:inherit;margin-top:16px;padding:8px 16px}" +
  "@media (prefers-color-scheme:dark){body{color:#e8e8e8;background:#121212}}";

/** The pairing page. It has no inline script; /pair.js does the posting. */
export function renderPairPage(): string {
  return markup`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Pair this device with Holt</title>
<style>${PAGE_STYLE}</style>
<script src="/pair.js" defer></script>
</head>
<body>
<h1>Pair this device</h1>
<p>On the mini PC, run <code>sudo -u holt holt-admin pair</code> and enter the code it prints. A code works once, for 5 minutes.</p>
<form id="pair">
<label for="code">Pairing code</label>
<input id="code" name="code" required autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="32" placeholder="7K3M-Q9XD-4HTA">
<label for="device_label">Name for this device</label>
<input id="device_label" name="device_label" maxlength="${MAX_DEVICE_LABEL_CHARS}" placeholder="phone">
<button type="submit">Pair</button>
</form>
<p id="status" role="status"></p>
<noscript><p>This page needs JavaScript to send the code.</p></noscript>
</body>
</html>
`.text;
}

/** GET /pair and GET /pair.js. */
export function registerPairPage(app: FastifyInstance): void {
  app.get("/pair", { config: { access: "pairing" } }, async (_request, reply) => {
    return reply
      .header("content-type", "text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .send(renderPairPage());
  });
  app.get("/pair.js", { config: { access: "pairing" } }, async (_request, reply) => {
    return reply
      .header("content-type", "text/javascript; charset=utf-8")
      .header("cache-control", "no-store")
      .send(PAIR_SCRIPT);
  });
}

function pairBody(body: unknown): { code: string; label: string } | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return undefined;
  }
  const fields = body as Record<string, unknown>;
  if (Object.keys(fields).some((key) => key !== "code" && key !== "device_label")) {
    return undefined;
  }
  const code = fields["code"];
  const label = cleanDeviceLabel(fields["device_label"]);
  if (typeof code !== "string" || code.length > 64 || label === undefined) {
    return undefined;
  }
  return { code, label };
}

/** POST /api/pair, registered inside the /api plugin. */
export function registerPairApi(api: FastifyInstance, deps: PairingRouteDependencies): void {
  api.post("/pair", { config: { access: "pairing" }, bodyLimit: 1024 }, async (request, reply) => {
    const parsed = pairBody(request.body);
    if (parsed === undefined) {
      return reply.code(400).send({ error: "bad_request" });
    }
    const lockedMs = deps.limiter.lockedForMs();
    if (lockedMs > 0) {
      return reply
        .code(429)
        .header("retry-after", String(Math.ceil(lockedMs / 1000)))
        .send({ error: "too_many_attempts" });
    }
    const peer = peerOf(request);
    const actor = `owner:${parsed.label}`;
    const result = redeemPairingCode(deps.db, parsed.code, parsed.label, deps.now(), (id) => {
      const written = deps.audit({
        actor,
        action: "pair.ok",
        result: "ok",
        peer,
        target: `session:${id}`,
        detail: { session_id: id },
      });
      return written.ok;
    });
    if (!result.ok) {
      const locked = deps.limiter.recordFailure();
      deps.audit({
        actor,
        action: "pair.failed",
        result: "refused",
        peer,
        detail: { reason: "invalid_code", locked },
      });
      return reply.code(401).send(PAIRING_FAILED);
    }
    return reply.header("set-cookie", sessionCookie(result.secret)).send({ paired: true });
  });
}
