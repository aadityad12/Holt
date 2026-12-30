import type {
  DeviceSessionDto,
  DevicesResponseDto,
  UsageDevice,
  UsageDevicesResponse,
} from "@holt/shared";
import { Fragment, useCallback, useEffect, useId, useState } from "react";
import {
  ApiResponseError,
  deleteDevice,
  fetchDevices,
  fetchUsageDevices,
  redirectToPair,
  UnauthorizedError,
} from "../api.js";
import { relativeTime } from "../relative-time.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { LoadError } from "./LoadError.js";
import { CopyLine, PairDevicePanel, TimeLeft, usePairing } from "./PairDevicePanel.js";
import { UsageNav } from "./UsageNav.js";
import { formatTokens } from "./usage-format.js";
import "../styles/usage.css";
import "../styles/setup.css";

const POLL_MS = 60_000;

/** What `load` answers, asked again each minute the page is seen and by `reload`. */
function usePolled<T>(load: (signal: AbortSignal) => Promise<T>, onUnauthorized: () => void) {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    const ask = () =>
      void load(abort.signal).then(
        (body) => {
          if (abort.signal.aborted) return;
          setData(body);
          setFailed(false);
        },
        (error: unknown) => {
          if (abort.signal.aborted) return;
          if (error instanceof UnauthorizedError) onUnauthorized();
          else setFailed(true);
        },
      );
    ask();
    const stop = startVisibilityInterval(ask, POLL_MS);
    return () => {
      stop();
      abort.abort();
    };
  }, [load, onUnauthorized, attempt]);
  const reload = useCallback(() => setAttempt((value) => value + 1), []);
  return { data, failed, reload };
}

const loadDevices = (signal: AbortSignal) => fetchDevices({ signal });
const loadUsageDevices = (signal: AbortSignal) => fetchUsageDevices({ signal });

function BrowserRow({
  device,
  addedBy,
  onSignedOut,
  onUnauthorized,
}: {
  device: DeviceSessionDto;
  /** The browser that added it, or null when it was paired on the host. */
  addedBy: string | null;
  onSignedOut: () => void;
  onUnauthorized: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const signOut = async (): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await deleteDevice(device.id);
    } catch (failure: unknown) {
      if (failure instanceof UnauthorizedError) return onUnauthorized();
      // 404: it is signed out already.
      if (!(failure instanceof ApiResponseError && failure.status === 404)) {
        setBusy(false);
        setError("Unable to sign it out. Try again.");
        return;
      }
    }
    if (device.current) {
      redirectToPair();
      onUnauthorized();
    } else {
      onSignedOut();
    }
  };

  return (
    <li className="device-row">
      <div className="device-line">
        <div className="device-name">
          <strong>{device.device_label}</strong>
          {device.current ? <span className="badge badge--run-done">This device</span> : null}
          <p className="usage-note">
            Last active {relativeTime(device.last_seen_at)}
            {addedBy === null ? "" : ` · Added from ${addedBy}`}
          </p>
        </div>
        {asking ? null : (
          <button
            type="button"
            className="btn-secondary"
            aria-label={`Sign out ${device.device_label}`}
            onClick={() => setAsking(true)}
          >
            Sign out
          </button>
        )}
      </div>
      {asking ? (
        <div className="device-confirm" role="group" aria-label={`Sign out ${device.device_label}`}>
          <p>
            {device.current
              ? "Sign out this browser? You will need a new pairing code to come back."
              : `Sign out ${device.device_label}? It will need a new pairing code.`}
          </p>
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => void signOut()}
          >
            {busy ? "Signing out…" : "Sign out"}
          </button>
          <button
            type="button"
            className="btn-quiet"
            autoFocus
            disabled={busy}
            onClick={() => {
              setAsking(false);
              setError("");
            }}
          >
            Cancel
          </button>
        </div>
      ) : null}
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

/** The step where the code is made, here or on the host. */
function LaptopCode({
  onMaking,
  onPaired,
  onUnauthorized,
}: {
  onMaking: () => void;
  onPaired: () => void;
  onUnauthorized: () => void;
}) {
  const id = useId();
  const [label, setLabel] = useState("laptop");
  const { pairing, start, cancel, cancelling, cancelError } = usePairing({
    onPaired,
    onUnauthorized,
  });
  const making = pairing.step === "making";
  return (
    <>
      {pairing.step === "waiting" ? (
        <div className="pair-code">
          <CopyLine text={pairing.code.code} what="code" />
          <div className="pair-actions">
            <TimeLeft until={pairing.until} />
            <button
              type="button"
              className="btn-secondary"
              disabled={cancelling}
              onClick={() => void cancel()}
            >
              {cancelling ? "Cancelling…" : "Cancel code"}
            </button>
          </div>
        </div>
      ) : (
        <form
          className="laptop-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (making || label.trim() === "") return;
            onMaking();
            void start({ scope: "usage:push", label: label.trim() });
          }}
        >
          <label htmlFor={id}>Laptop name</label>
          <input
            id={id}
            className="text-field"
            value={label}
            maxLength={40}
            readOnly={making}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(event) => setLabel(event.target.value)}
          />
          <button type="submit" className="btn-secondary" disabled={making || label.trim() === ""}>
            {making ? "Making a code…" : "Make a code"}
          </button>
        </form>
      )}
      {pairing.step === "paired" ? (
        <p role="status">{pairing.device.device_label} is paired. Now check and send, below.</p>
      ) : pairing.step === "expired" ? (
        <p role="status">The code has expired. Make a new one.</p>
      ) : pairing.step === "failed" || cancelError !== "" ? (
        <p className="error-text" role="alert">
          {pairing.step === "failed" ? pairing.message : cancelError}
        </p>
      ) : null}
    </>
  );
}

/** The steps to have a laptop send its usage, closed until asked for. From docs/usage-import.md. */
function ConnectLaptop({
  origin,
  ...code
}: { origin: string | undefined } & Parameters<typeof LaptopCode>[0]) {
  return (
    <div className="usage-disclosures usage-connect">
      <details className="usage-disclosure">
        <summary>Connect a laptop</summary>
        <div>
          <p>
            You need a macOS or Linux computer with Python 3.9 or newer, a copy of the Holt
            repository on it, and Tailscale signed in as the owner.
          </p>
          <ol className="usage-steps">
            <li>
              <h3>On the laptop: install the command</h3>
              <p>
                With the repository in <code>~/src/Holt</code>, and <code>~/bin</code> on your PATH:
              </p>
              <pre>
                <code>{"mkdir -p ~/bin\nln -s ~/src/Holt/deploy/usage-push/holt ~/bin/holt"}</code>
              </pre>
            </li>
            <li>
              <h3>Here: make a code</h3>
              <p>
                Give each laptop its own name. The code works once, for 5 minutes, and only lets
                that laptop upload usage.
              </p>
              <LaptopCode {...code} />
              <p className="usage-note">Or make it on the host:</p>
              <pre>
                <code>sudo -u holt holt-admin pair --scope usage:push --label laptop</code>
              </pre>
            </li>
            <li>
              <h3>On the laptop: pair</h3>
              <pre>
                <code>{`holt usage pair ${origin ?? "https://holt.example.ts.net"}/pair`}</code>
              </pre>
              <p>
                {origin === undefined
                  ? "Replace the example with the HTTPS address your other devices use to open Holt. "
                  : ""}
                Enter the code when asked.
              </p>
            </li>
            <li>
              <h3>On the laptop: check, then send</h3>
              <p>
                If it also holds logs from a work or client account, first exclude them in{" "}
                <code>~/.holt/usage.toml</code>.
              </p>
              <pre>
                <code>holt usage push --dry-run</code>
              </pre>
              <p>The dry run sends nothing. Check the totals before uploading the last 35 days.</p>
              <pre>
                <code>holt usage push</code>
              </pre>
            </li>
          </ol>
          <p>
            Sent: token and search counts, times, model names, service tier, the provider&apos;s
            session and message ids, and Codex limit readings. Never prompts, answers, paths or
            project names.
          </p>
          <p className="usage-note">
            Each push sends only once. To schedule it, exclude logs or revoke a laptop, see{" "}
            <code>docs/usage-import.md</code> in the repository.
          </p>
        </div>
      </details>
    </div>
  );
}

const formatTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function UsageRows({ device, detail }: { device: UsageDevice; detail: boolean }) {
  const status = device.paired ? "Paired" : device.revoked ? "Revoked" : "Signed out";
  return (
    <Fragment>
      <tr>
        <th scope="row">
          <span className="usage-name">{device.label}</span>
          {device.rejected > 0 && (
            <span className="usage-warning">
              {formatTokens(device.rejected)} {device.rejected === 1 ? "record" : "records"} refused
            </span>
          )}
        </th>
        <td className="usage-status-cell">
          <span className="usage-status" data-status={status.toLowerCase().replace(" ", "-")}>
            {status}
          </span>
        </td>
        <td data-label="Last sent">
          {device.last_push_at === null ? (
            "Never"
          ) : (
            <time dateTime={device.last_push_at}>
              {formatTime.format(Date.parse(device.last_push_at))}
            </time>
          )}
        </td>
        <td data-label="Records">{formatTokens(device.rows)}</td>
      </tr>
      {detail && (
        <tr className="usage-detail-row">
          <td colSpan={4}>
            <dl className="usage-detail">
              {(
                [
                  ["New or updated", device.inserted + device.updated],
                  ["Already had", device.duplicate],
                  ["Refused", device.rejected],
                ] as const
              ).map(([name, count]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{formatTokens(count)}</dd>
                </div>
              ))}
            </dl>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

/**
 * The laptops that send their usage counts (#36). One that has sent nothing for a day is named,
 * because its usage is then missing from the totals and estimates.
 */
function UsageList({ data }: { data: UsageDevicesResponse }) {
  const [detail, setDetail] = useState(false);
  const stale = data.devices.filter((device) => device.stale && !device.revoked);
  if (data.devices.length === 0) {
    return <p className="usage-empty">No laptop sends usage yet.</p>;
  }
  return (
    <>
      {stale.length === 0 ? null : (
        <p className="usage-warning" role="alert">
          Nothing received for {data.stale_after_hours} hours:{" "}
          {stale.map(({ label }) => label).join(", ")}. Costs leave out newer usage there until it
          sends again.
        </p>
      )}
      <div className="card">
        <table className="usage-table usage-stack usage-devices">
          <thead>
            <tr>
              <th scope="col">Laptop</th>
              <th scope="col">Status</th>
              <th scope="col">Last sent</th>
              <th scope="col">Records</th>
            </tr>
          </thead>
          <tbody>
            {data.devices.map((device) => (
              <UsageRows key={device.label} device={device} detail={detail} />
            ))}
          </tbody>
        </table>
        <div className="usage-actions">
          <button type="button" className="btn-secondary" onClick={() => setDetail(!detail)}>
            {detail ? "Hide record detail" : "Show record detail"}
          </button>
        </div>
      </div>
    </>
  );
}

/** Where a browser was added from. */
function parentOf(device: DeviceSessionDto, all: DevicesResponseDto["devices"]): string | null {
  if (device.added_by === null) return null;
  return all.find(({ id }) => id === device.added_by)?.device_label ?? "another browser";
}

/** System → Devices: the browsers signed in to Holt, and the laptops that send it their usage. */
export function DevicesPage({ onUnauthorized }: { onUnauthorized: () => void }) {
  const devices = usePolled(loadDevices, onUnauthorized);
  const usage = usePolled(loadUsageDevices, onUnauthorized);
  const [pairing, setPairing] = useState(false);
  /** A new phone code ends the laptop's: the box keeps one for each browser. */
  const [laptop, setLaptop] = useState(0);
  const browsers = devices.data?.devices.filter(({ scope }) => scope === "full") ?? [];

  return (
    <section className="usage-page setup-page" aria-labelledby="devices-heading">
      <h1 id="devices-heading" className="page-title">
        Devices
      </h1>
      <UsageNav />

      <section aria-labelledby="devices-browsers">
        <div className="setup-head">
          <h2 id="devices-browsers" className="usage-section-title">
            Signed-in browsers
          </h2>
          {pairing || devices.data === null ? null : (
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                setPairing(true);
                setLaptop((count) => count + 1);
              }}
            >
              Pair a device
            </button>
          )}
        </div>
        {pairing && devices.data !== null ? (
          <div className="card">
            <PairDevicePanel
              publicOrigin={devices.data.public_origin}
              tailscaleLogin={devices.data.tailscale_login}
              canPairBrowsers={devices.data.can_pair_browsers}
              onPaired={devices.reload}
              onUnauthorized={onUnauthorized}
              onClose={() => setPairing(false)}
            />
          </div>
        ) : null}
        {devices.failed ? (
          <LoadError message="Unable to load the browsers." onRetry={devices.reload} />
        ) : null}
        {devices.data === null ? (
          devices.failed ? null : (
            <p role="status">Loading browsers…</p>
          )
        ) : (
          <ul className="card device-list" aria-label="Signed-in browsers">
            {browsers.map((device) => (
              <BrowserRow
                key={device.id}
                device={device}
                addedBy={parentOf(device, devices.data?.devices ?? [])}
                onSignedOut={devices.reload}
                onUnauthorized={onUnauthorized}
              />
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="devices-usage">
        <h2 id="devices-usage" className="usage-section-title">
          Sending usage
        </h2>
        <p className="page-lead">
          Track usage from other computers. Holt receives counts, session metadata and Codex limit
          readings. Prompts, paths and project names stay on the laptop.
        </p>
        <ConnectLaptop
          key={laptop}
          origin={devices.data?.public_origin}
          onMaking={() => setPairing(false)}
          onPaired={usage.reload}
          onUnauthorized={onUnauthorized}
        />
        {usage.failed ? (
          <LoadError message="Unable to load the devices." onRetry={usage.reload} />
        ) : null}
        {usage.data === null ? (
          usage.failed ? null : (
            <p role="status">Loading laptops…</p>
          )
        ) : (
          <UsageList data={usage.data} />
        )}
      </section>
    </section>
  );
}
