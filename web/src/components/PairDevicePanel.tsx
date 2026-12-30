import type { CreatedPairingCodeDto, CreatePairingCodeRequestDto } from "@holt/shared";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  ApiResponseError,
  deleteDevicePairingCode,
  fetchDevicePairingCodeStatus,
  postDevicePairingCode,
  UnauthorizedError,
} from "../api.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { QrCode } from "./QrCode.js";
import "../styles/setup.css";

const LOOK_MS = 3_000;
/** How long a code works. Only used where this device's clock is wrong. */
const CODE_MS = 5 * 60_000;
/** How long the last look at an expired code may take. */
const LAST_LOOK_MS = 5_000;

/** One line to copy: a command, an address, a code. */
export function CopyLine({ text, what }: { text: string; what: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="copy-line">
      <code>{text}</code>
      <button
        type="button"
        className="btn-quiet"
        aria-label={copied ? `Copied ${what}` : `Copy ${what}`}
        onClick={() =>
          void navigator.clipboard?.writeText(text).then(
            () => setCopied(true),
            () => undefined,
          )
        }
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

type Pairing =
  | { step: "idle" }
  | { step: "making" }
  | { step: "waiting"; code: CreatedPairingCodeDto; until: number }
  /** `unsure`: the id of a code that ran out here, which may have been used at the last moment. */
  | { step: "expired"; unsure?: number }
  | { step: "cancelled" }
  | { step: "paired"; device: { device_label: string } }
  | { step: "failed"; message: string };

function refusal(error: unknown): string {
  if (error instanceof ApiResponseError) {
    if (error.status === 429) {
      return "Too many codes were made in the last hour. Try again later.";
    }
    if (error.detail === "only_direct_session_can_pair") {
      return "This browser was added from another browser, so it cannot add one itself.";
    }
    if (error.status === 403) {
      return "This browser may not add a device. Sign in again, then retry.";
    }
    if (error.detail === "invalid_label") {
      return "Choose another name: up to 40 letters, digits, dots, dashes or underscores, starting with a letter or digit.";
    }
  }
  return "Unable to make a code. Try again.";
}

/**
 * Makes a pairing code and watches for the device that uses it. The box keeps one unused code
 * for each browser, so a new one ends the one before.
 */
export function usePairing({
  onPaired,
  onUnauthorized,
}: {
  onPaired?: (() => void) | undefined;
  onUnauthorized: () => void;
}) {
  const [pairing, setPairing] = useState<Pairing>({ step: "idle" });
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState("");
  const making = useRef<AbortController | null>(null);
  const latest = useRef({ onPaired, onUnauthorized });
  useEffect(() => {
    latest.current = { onPaired, onUnauthorized };
  });
  useEffect(() => () => making.current?.abort(), []);

  const start = useCallback(async (request: CreatePairingCodeRequestDto) => {
    making.current?.abort();
    const { signal } = (making.current = new AbortController());
    setCancelError("");
    setPairing({ step: "making" });
    try {
      const code = await postDevicePairingCode(request, { signal });
      if (signal.aborted) return;
      const left = Date.parse(code.expires_at) - Date.now();
      const until = Date.now() + (left > 0 && left <= CODE_MS ? left : CODE_MS);
      setPairing({ step: "waiting", code, until });
    } catch (error: unknown) {
      if (signal.aborted) return;
      if (error instanceof UnauthorizedError) latest.current.onUnauthorized();
      else setPairing({ step: "failed", message: refusal(error) });
    }
  }, []);

  useEffect(() => {
    if (pairing.step !== "waiting") return undefined;
    const { code, until } = pairing;
    const abort = new AbortController();
    const { signal } = abort;
    let asking: Promise<void> | undefined;
    const look = async (): Promise<void> => {
      try {
        const status = await fetchDevicePairingCodeStatus(code.id, { signal });
        if (signal.aborted || status.id !== code.id || status.status === "pending") return;
        abort.abort();
        setCancelError("");
        if (status.status === "redeemed") {
          setPairing({ step: "paired", device: { device_label: status.device_label ?? "Device" } });
          latest.current.onPaired?.();
        } else {
          setPairing({ step: status.status });
        }
      } catch (error: unknown) {
        // Anything else may be a moment without a connection: it asks again.
        if (!signal.aborted && error instanceof UnauthorizedError) latest.current.onUnauthorized();
      } finally {
        asking = undefined;
      }
    };
    // Hides the code at once: a look that hangs must not keep it on the screen.
    const expire = () => {
      if (signal.aborted) return;
      abort.abort();
      setPairing({ step: "expired", unsure: code.id });
    };
    const poll = () => {
      // The timer below runs late on a device that was asleep.
      if (Date.now() >= until) expire();
      else asking ??= look();
    };
    const stop = startVisibilityInterval(poll, LOOK_MS);
    const end = setTimeout(expire, Math.max(0, until - Date.now()));
    return () => {
      stop();
      clearTimeout(end);
      abort.abort();
    };
  }, [pairing]);

  const unsure = pairing.step === "expired" ? pairing.unsure : undefined;
  useEffect(() => {
    if (unsure === undefined) return undefined;
    const abort = new AbortController();
    const { signal } = abort;
    const timer = setTimeout(() => abort.abort(), LAST_LOOK_MS);
    void fetchDevicePairingCodeStatus(unsure, { signal })
      .then((status) => {
        if (signal.aborted || status.id !== unsure || status.status !== "redeemed") return;
        setCancelError("");
        setPairing({ step: "paired", device: { device_label: status.device_label ?? "Device" } });
        latest.current.onPaired?.();
      })
      .catch((error: unknown) => {
        // Anything else leaves it expired.
        if (!signal.aborted && error instanceof UnauthorizedError) latest.current.onUnauthorized();
      })
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [unsure]);

  /** Whether the code is gone. */
  const cancel = useCallback(async (): Promise<boolean> => {
    if (pairing.step !== "waiting") return true;
    setCancelling(true);
    setCancelError("");
    try {
      await deleteDevicePairingCode(pairing.code.id);
    } catch (error: unknown) {
      if (error instanceof UnauthorizedError) {
        latest.current.onUnauthorized();
        return false;
      }
      // 404: it was used or has expired, so there is nothing left to cancel.
      if (!(error instanceof ApiResponseError && error.status === 404)) {
        setCancelError("Unable to cancel the code. Try again, or let it expire.");
        return false;
      }
    } finally {
      setCancelling(false);
    }
    setPairing({ step: "idle" });
    return true;
  }, [pairing]);

  return { pairing, start, cancel, cancelling, cancelError };
}

/** "4:59", counting down. */
export function TimeLeft({ until }: { until: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  return (
    <span className="pair-time" role="timer">
      Expires in {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

export interface PairDevicePanelProps {
  publicOrigin: string;
  tailscaleLogin: string;
  /** False for a browser that was itself added by a browser. */
  canPairBrowsers: boolean;
  onPaired?: () => void;
  onUnauthorized: () => void;
  onClose?: () => void;
}

/**
 * Pairs a phone or another browser: a QR code, and the same code to type. It makes the code as
 * it opens, so open it only where the owner asked for one.
 */
export function PairDevicePanel({
  publicOrigin,
  tailscaleLogin,
  canPairBrowsers,
  onPaired,
  onUnauthorized,
  onClose,
}: PairDevicePanelProps) {
  const heading = useId();
  const { pairing, start, cancel, cancelling, cancelError } = usePairing({
    onPaired,
    onUnauthorized,
  });
  useEffect(() => {
    if (!canPairBrowsers) return undefined;
    // Later, so that StrictMode's second mount does not use up a code.
    const timer = setTimeout(() => void start({ scope: "full" }));
    return () => clearTimeout(timer);
  }, [canPairBrowsers, start]);

  const close =
    onClose === undefined ? null : (
      <button type="button" className="btn-quiet" onClick={onClose}>
        Close
      </button>
    );

  if (!canPairBrowsers) {
    return (
      <section className="pair-panel" aria-labelledby={heading}>
        <h3 id={heading}>Pair from the host</h3>
        <p>
          This browser was added from another browser. Only one that was paired on the host itself
          can add more. To pair a device from the host, run:
        </p>
        <CopyLine text="sudo -u holt holt-admin pair --qr" what="command" />
        <div className="pair-actions">{close}</div>
      </section>
    );
  }

  if (pairing.step === "paired") {
    return (
      <section className="pair-panel" aria-labelledby={heading}>
        <p id={heading} className="pair-done" role="status">
          {pairing.device.device_label} is paired.
        </p>
        <div className="pair-actions">{close}</div>
      </section>
    );
  }

  const code = pairing.step === "waiting" ? pairing.code : null;
  return (
    <section className="pair-panel" aria-labelledby={heading}>
      <h3 id={heading}>Pair a phone or browser</h3>
      <div className="pair-body">
        <ol className="pair-steps">
          <li>
            Install Tailscale on your phone and sign in{" "}
            {tailscaleLogin === "" ? (
              "with your owner account"
            ) : (
              <>
                as <strong>{tailscaleLogin}</strong>
              </>
            )}
            .
          </li>
          <li>
            Scan this code or open <strong>{code?.url ?? `${publicOrigin}/pair`}</strong> and enter
            the code below. Works once, for 5 minutes.
          </li>
        </ol>
        {code === null ? null : (
          <>
            <QrCode value={code.qr_url} label="QR code to pair a phone with Holt" />
            <div className="pair-code">
              <CopyLine text={code.code} what="code" />
              <CopyLine text={code.url} what="address" />
            </div>
          </>
        )}
      </div>
      {pairing.step === "making" ? <p role="status">Making a code…</p> : null}
      {pairing.step === "expired" ? <p role="status">The code has expired.</p> : null}
      {pairing.step === "cancelled" ? <p role="status">The code was cancelled.</p> : null}
      {pairing.step === "failed" || cancelError !== "" ? (
        <p className="error-text" role="alert">
          {pairing.step === "failed" ? pairing.message : cancelError}
        </p>
      ) : null}
      <div className="pair-actions">
        {pairing.step === "waiting" ? (
          <>
            <TimeLeft until={pairing.until} />
            <button
              type="button"
              className="btn-secondary"
              disabled={cancelling}
              onClick={() =>
                void cancel().then((gone) => {
                  if (gone) onClose?.();
                })
              }
            >
              {cancelling ? "Cancelling…" : "Cancel code"}
            </button>
          </>
        ) : (
          <>
            {pairing.step === "making" ? null : (
              <button
                type="button"
                className="btn-primary"
                onClick={() => void start({ scope: "full" })}
              >
                {pairing.step === "idle" ? "Pair a device" : "Make a new code"}
              </button>
            )}
            {close}
          </>
        )}
      </div>
    </section>
  );
}
