import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuditFn } from "../audit.js";
import { holtLogo } from "../brand.js";
import type { Db } from "../db.js";
import { markup } from "../html.js";
import { PAGE_BASE_STYLE } from "../page-style.js";
import { PAIRING_CODE_LENGTH } from "./codes.js";
import { PairingLimiter, redeemPairingCode, type RedeemResult } from "./pairing.js";
import { peerOf } from "./rules.js";
import { isSessionScope, sessionCookie, type SessionScope } from "./sessions.js";

/**
 * The pairing routes. They pass the identity and Origin rules but need no
 * cookie, because they create it (see rules.ts):
 *
 *   GET  /pair      a small static page with one form
 *   GET  /pair.js   the page's only script, which posts the form as JSON
 *   POST /api/pair  {code, device_label, scope?} -> a session cookie
 *
 * `scope` is what the device expects the code to grant. The laptop usage
 * command sends "usage:push", so a full code typed into it fails like a wrong
 * code and stays unused.
 *
 * Every refusal of POST /api/pair that is not a malformed request is the same
 * 401 (or 429 while locked out), so none tells whether a code was valid: a
 * wrong, expired or used code, and a valid code whose audit row could not be
 * written (the redemption is rolled back and counts as a failed attempt).
 * Audit rows name the actor "owner", never anything the caller sent.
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
/** The actor of pairing rows. Fixed: nothing the caller sends becomes an actor. */
const PAIRING_ACTOR = "owner";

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

/**
 * Builds /pair.js redirecting to `redirectTarget` after successful pairing.
 *
 * A QR code opens /pair#code=XXXX-XXXX-XXXX. The script takes the code out of
 * the address and the history before anything else, fills the form in, and
 * waits for the owner to press Pair: a scanner that loads the page to preview
 * it must not use the code up. Everything else in the fragment is kept.
 */
export function buildPairScript(redirectTarget: "/" | "/audit" = "/audit"): string {
  return `"use strict";
(function () {
  // Returns the code in the fragment, or "", and leaves the address without it.
  function takeCode() {
    var hash = window.location.hash;
    var code = "";
    var found = false;
    var kept = hash.replace(/^#/, "").split("&").filter(function (part) {
      var at = part.indexOf("=");
      if (at === -1 || decode(part.slice(0, at)).toLowerCase() !== "code") return true;
      found = true;
      code = code || decode(part.slice(at + 1)).trim();
      return false;
    }).join("&");
    if (found) {
      history.replaceState(null, "", window.location.pathname + window.location.search + (kept ? "#" + kept : ""));
    }
    return code;
  }
  function decode(text) {
    try { return decodeURIComponent(text); } catch (error) { return text; }
  }
  function deviceHint() {
    var agent = navigator.userAgent || "";
    if (/iPhone/.test(agent)) return "iPhone";
    // An iPad asks for desktop pages by default and then says it is a Mac.
    if (/iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) return "iPad";
    if (/Android/.test(agent)) return "Android";
    if (/Macintosh/.test(agent)) return "Mac";
    if (/Windows/.test(agent)) return "Windows";
    if (/Linux/.test(agent)) return "Linux";
    return "";
  }
  // The path and query of ?next= when it names a page of ours, or "".
  // Built from the parsed address, never from the text: a browser drops a tab in it, so
  // "/<tab>/evil.example" is another site.
  function ownPage(next) {
    try {
      if (!next || next.charAt(0) !== "/" || next.charAt(1) === "/" || next.charAt(1) === "\\\\") return "";
      if (/[\\x00-\\x1f\\x7f]/.test(next) || /[\\x00-\\x1f\\x7f]/.test(decodeURIComponent(next))) return "";
      var parsed = new URL(next, window.location.origin);
      // "/.//evil.example" is ours until its path is read on its own.
      if (parsed.origin !== window.location.origin || parsed.pathname.indexOf("//") === 0) return "";
      if (parsed.pathname.indexOf("/pair") === 0) return "";
      return parsed.pathname + parsed.search;
    } catch (error) {
      return "";
    }
  }
  var scanned = takeCode();
  var form = document.getElementById("pair");
  var status = document.getElementById("status");
  var help = document.getElementById("new-code");
  var button = form && form.querySelector("button");
  if (!form || !status || !button) return;
  // Fills the form in and stops there: only the owner sends it.
  function fill(code) {
    if (!code) return;
    var input = document.getElementById("code");
    var label = document.getElementById("device_label");
    if (input) input.value = code;
    if (label && !label.value) label.value = deviceHint();
    status.textContent = "";
    button.focus();
  }
  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (button.disabled) return;
    var data = new FormData(form);
    var code = String(data.get("code") || "");
    if (code.replace(/[\\s-]/g, "").length !== ${PAIRING_CODE_LENGTH}) {
      status.textContent = "Enter all ${PAIRING_CODE_LENGTH} characters. Spaces and dashes are optional.";
      return;
    }
    button.disabled = true;
    status.textContent = "Checking the code\\u2026";
    fetch("/api/pair", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: code,
        device_label: String(data.get("device_label") || "")
      })
    }).then(function (response) {
      if (response.ok) {
        status.textContent = "Paired. This browser is signed in.";
        var next = ownPage(new URLSearchParams(window.location.search).get("next"));
        var dest = next !== ""
          ? next
          : ${JSON.stringify(redirectTarget)};
        takeCode();
        window.location.assign(dest + (window.location.hash || ""));
        return;
      }
      button.disabled = false;
      if (response.status >= 500) {
        status.textContent = "Holt could not check the code. Try again.";
        return;
      }
      if (help) help.open = true;
      if (response.status === 429) {
        status.textContent = "Too many failed attempts. Wait 10 minutes, then request a new code.";
      } else {
        status.textContent = "That code did not work. It may be mistyped, already used or older than 5 minutes. Check the code or request a new one.";
      }
    }, function () {
      button.disabled = false;
      status.textContent = "Holt could not be reached. Try again.";
    });
  });
  // The button starts disabled, so the form cannot be sent (and the code
  // cannot end up in a GET query string) before this listener is in place.
  button.disabled = false;
  fill(scanned);
  // A second QR code scanned into the open page changes only the fragment.
  window.addEventListener("hashchange", function () { fill(takeCode()); });
})();
`;
}

/** The page's only script. Kept small; it never writes HTML, only text. */
export const PAIR_SCRIPT = buildPairScript("/audit");

const PAGE_STYLE =
  PAGE_BASE_STYLE +
  "body{background:var(--bg)}" +
  "main{max-width:30rem;margin:10vh auto 2rem;padding:2rem;border:1px solid var(--line);" +
  "border-radius:var(--radius-l);background:var(--surface)}" +
  ".brand{margin-bottom:1rem;line-height:0}" +
  "details{margin:1rem 0 1.5rem}summary{cursor:pointer;color:var(--accent);font-weight:600}" +
  "details code{display:block;margin-top:0.375rem;padding:0.5rem 0.75rem;border-radius:var(--radius-s);" +
  "background:var(--surface-alt);overflow-wrap:anywhere;user-select:all}" +
  "input{margin-bottom:1.25rem}" +
  "#code{min-height:4rem;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;" +
  "font-size:var(--text-xl);text-align:center;text-transform:uppercase}" +
  "button{width:100%}" +
  // Amber for all of it: only a refusal or a failure stays on the page long enough to read.
  "#status{margin:1rem 0 0}#status:not(:empty){padding:0.75rem 1rem;border-radius:var(--radius-m);" +
  "background:var(--amber-bg);color:var(--amber);font-weight:600}" +
  "@media (max-width:640px){body{background:var(--surface)}" +
  "main{margin:0;padding:1.5rem 1rem;border:0;border-radius:0}}";

/** The pairing page. It has no inline script; /pair.js does the posting. */
export function renderPairPage(): string {
  return markup`<!doctype html>
<html lang="en">
<head>
<link rel="icon" href="/icons/holt-192.png">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Pair this device with Holt</title>
<style>${PAGE_STYLE}</style>
<script src="/pair.js" defer></script>
</head>
<body>
<main>
<p class="brand">${holtLogo}</p>
<h1>Pair this device</h1>
<p>Enter the code printed by Holt setup. A code works once, for 5 minutes.</p>
<details id="new-code">
<summary>Need a new code?</summary>
<p>On the computer running Holt, open a terminal and run</p>
<code>sudo -u holt holt-admin pair</code>
<p>Keep the code private. Enter it here on the device you want to pair.</p>
</details>
<form id="pair" method="post" action="/api/pair">
<label for="code">Pairing code</label>
<input id="code" name="code" required autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="32" placeholder="XXXX-XXXX-XXXX">
<label for="device_label">Name for this device (optional)</label>
<input id="device_label" name="device_label" maxlength="${MAX_DEVICE_LABEL_CHARS}" placeholder="phone">
<button type="submit" disabled>Pair</button>
</form>
<p id="status" role="status"></p>
<noscript><p>This page needs JavaScript to send the code.</p></noscript>
</main>
</body>
</html>
`.text;
}

export interface PairPageOptions {
  /** Post-pairing redirect destination for /pair.js. Defaults to "/audit". */
  redirectTo?: "/" | "/audit";
}

/** GET /pair and GET /pair.js. */
export function registerPairPage(app: FastifyInstance, options: PairPageOptions = {}): void {
  const script = buildPairScript(options.redirectTo ?? "/audit");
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
      .send(script);
  });
}

const PAIR_FIELDS: ReadonlySet<string> = new Set(["code", "device_label", "scope"]);

function pairBody(
  body: unknown,
): { code: string; label: string; scope: SessionScope | undefined } | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return undefined;
  }
  const fields = body as Record<string, unknown>;
  if (Object.keys(fields).some((key) => !PAIR_FIELDS.has(key))) {
    return undefined;
  }
  const code = fields["code"];
  const label = cleanDeviceLabel(fields["device_label"]);
  const scope = fields["scope"];
  if (
    typeof code !== "string" ||
    code.length > 64 ||
    label === undefined ||
    (scope !== undefined && !isSessionScope(scope))
  ) {
    return undefined;
  }
  return { code, label, scope };
}

/** POST /api/pair, registered inside the /api plugin. */
export function registerPairApi(api: FastifyInstance, deps: PairingRouteDependencies): void {
  // The lockout whose first refusal was audited, so a lockout writes one row, not one per attempt.
  let auditedLockout = 0;
  // Answers 429 (and audits the first refusal of a lockout) when locked out.
  const refuseWhileLocked = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const lockedMs = deps.limiter.lockedForMs();
    if (lockedMs <= 0) {
      return false;
    }
    const lockout = deps.limiter.lockoutCount();
    if (lockout !== auditedLockout) {
      auditedLockout = lockout;
      deps.audit({
        actor: PAIRING_ACTOR,
        action: "pair.failed",
        result: "refused",
        peer: peerOf(request),
        detail: { reason: "locked_out", locked: true },
      });
    }
    void reply
      .code(429)
      .header("retry-after", String(Math.ceil(lockedMs / 1000)))
      .send({ error: "too_many_attempts" });
    return true;
  };
  api.post(
    "/pair",
    {
      config: { access: "pairing" },
      bodyLimit: 1024,
      // Runs after the identity and Origin rules (onRequest) and before the
      // body is read, parsed or measured, so a malformed or oversized body is
      // refused as 429, not 400 or 413, while locked out.
      preParsing: async (request, reply) => {
        if (refuseWhileLocked(request, reply)) {
          return reply;
        }
        return undefined;
      },
    },
    async (request, reply) => {
      const peer = peerOf(request);
      // Also here, for a request that was already past preParsing when the lockout began.
      if (refuseWhileLocked(request, reply)) {
        return reply;
      }
      const parsed = pairBody(request.body);
      if (parsed === undefined) {
        return reply.code(400).send({ error: "bad_request" });
      }
      let result: RedeemResult;
      let failure: "invalid_code" | "error" = "invalid_code";
      try {
        result = redeemPairingCode(
          deps.db,
          parsed.code,
          parsed.label,
          deps.now(),
          (id, deviceLabel, scope) =>
            deps.audit({
              actor: PAIRING_ACTOR,
              action: "pair.ok",
              result: "ok",
              peer,
              target: `session:${id}`,
              detail: { session_id: id, device_label: deviceLabel, scope },
            }).ok,
          parsed.scope,
        );
      } catch (error) {
        // The redemption was rolled back: the code is unused and there is no
        // session. Answer as for any wrong code, so a 500 does not show that the
        // code was valid.
        request.log.error({ err: error }, "pairing failed");
        result = { ok: false };
        failure = "error";
      }
      if (!result.ok) {
        const locked = deps.limiter.recordFailure();
        deps.audit({
          actor: PAIRING_ACTOR,
          action: "pair.failed",
          result: "refused",
          peer,
          detail: { reason: failure, locked },
        });
        return reply.code(401).send(PAIRING_FAILED);
      }
      return reply
        .header("set-cookie", sessionCookie(result.secret))
        .send({ paired: true, scope: result.scope });
    },
  );
}
