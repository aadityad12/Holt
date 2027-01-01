import type { UsageDevice, UsageDevicesResponse } from "@holt/shared";
import { useEffect, useState } from "react";
import { UnauthorizedError } from "../api.js";
import { fetchUsageDevices } from "../api/usage.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { LoadError } from "./LoadError.js";
import { UsageNav } from "./UsageNav.js";
import { formatTokens } from "./usage-format.js";
import "../styles/usage.css";

const DEVICES_POLL_MS = 60_000;

const formatTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function when(iso: string | null): string {
  return iso === null ? "Never" : formatTime.format(Date.parse(iso));
}

export interface UsageDevicesPageProps {
  onUnauthorized: () => void;
  loadDevices?: (signal: AbortSignal) => Promise<UsageDevicesResponse>;
}

/** The address another device can reach: an HTTPS origin, never loopback or local-only hosts. */
export function pairingUrl(origin: string): string | null {
  const { protocol, hostname } = new URL(origin);
  const localOnly =
    /^(localhost|127(\.\d+){3}|\[::1\]|holt\.internal)$|\.(localhost|internal)$/.test(hostname);
  return protocol === "https:" && !localOnly ? `${origin}/pair` : null;
}

/** The steps to add a device, closed until asked for. From docs/usage-import.md. */
function ConnectDevice({ origin }: { origin: string }) {
  const url = pairingUrl(origin);
  return (
    <div className="usage-disclosures usage-connect">
      <details className="usage-disclosure">
        <summary>Connect a device</summary>
        <div>
          <p>
            You need a macOS or Linux computer with Python 3.9 or newer, a copy of the Holt
            repository on it, and Tailscale signed in as the owner.
          </p>
          <ol className="usage-steps">
            <li>
              <h2>On the laptop: install the command</h2>
              <p>
                With the repository in <code>~/src/Holt</code>, and <code>~/bin</code> on your PATH:
              </p>
              <pre>
                <code>{"mkdir -p ~/bin\nln -s ~/src/Holt/deploy/usage-push/holt ~/bin/holt"}</code>
              </pre>
            </li>
            <li>
              <h2>On the mini PC (host): make a code</h2>
              <pre>
                <code>sudo -u holt holt-admin pair --scope usage:push --label laptop</code>
              </pre>
              <p>
                Give each device its own label. The code works once, for 5 minutes, and only lets
                that device upload usage.
              </p>
            </li>
            <li>
              <h2>On the laptop: pair</h2>
              <pre>
                <code>{`holt usage pair ${url ?? "https://holt.example.ts.net/pair"}`}</code>
              </pre>
              <p>
                {url === null
                  ? "Replace the example with the HTTPS address your other devices use to open Holt. "
                  : ""}
                Enter the code when asked.
              </p>
            </li>
            <li>
              <h2>On the laptop: check, then send</h2>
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
            Each push sends only once. To schedule it, exclude logs or revoke a device, see{" "}
            <code>docs/usage-import.md</code> in the repository.
          </p>
        </div>
      </details>
    </div>
  );
}

function DeviceRow({ device, detail }: { device: UsageDevice; detail: boolean }) {
  const status = device.paired ? "Paired" : device.revoked ? "Revoked" : "Signed out";
  return (
    <>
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
          <time dateTime={device.last_push_at ?? undefined}>{when(device.last_push_at)}</time>
        </td>
        <td data-label="Records">{formatTokens(device.rows)}</td>
      </tr>
      {detail && (
        <tr className="usage-detail-row">
          <td colSpan={4}>
            <dl className="usage-detail">
              <div>
                <dt>New or updated</dt>
                <dd>{formatTokens(device.inserted + device.updated)}</dd>
              </div>
              <div>
                <dt>Already had</dt>
                <dd>{formatTokens(device.duplicate)}</dd>
              </div>
              <div>
                <dt>Refused</dt>
                <dd>{formatTokens(device.rejected)}</dd>
              </div>
            </dl>
          </td>
        </tr>
      )}
    </>
  );
}

/**
 * The devices that send their usage counts to Holt (#36): when each last
 * pushed and how many rows it sent. A device that has not pushed for a day is
 * flagged, because its usage is then missing from the totals and estimates.
 */
export function UsageDevicesPage({ onUnauthorized, loadDevices }: UsageDevicesPageProps) {
  const [data, setData] = useState<UsageDevicesResponse | null>(null);
  const [error, setError] = useState(false);
  const [detail, setDetail] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      const request =
        loadDevices?.(controller.signal) ??
        fetchUsageDevices({ signal: controller.signal, onUnauthorized });
      void request.then(
        (body) => {
          if (controller.signal.aborted) return;
          setData(body);
          setError(false);
        },
        (failure: unknown) => {
          if (!controller.signal.aborted && !(failure instanceof UnauthorizedError)) setError(true);
        },
      );
    };
    load();
    const stopPoll = startVisibilityInterval(load, DEVICES_POLL_MS);
    return () => {
      stopPoll();
      controller.abort();
    };
  }, [loadDevices, onUnauthorized, attempt]);

  const stale = data?.devices.filter((device) => device.stale && !device.revoked) ?? [];

  return (
    <section className="usage-page" aria-labelledby="usage-devices-heading">
      <h1 id="usage-devices-heading" className="page-title">
        Devices
      </h1>
      <UsageNav />
      <p className="page-lead">
        Track usage from other computers. Holt receives counts, session metadata and Codex limit
        readings. Prompts, paths and project names stay on the device.
      </p>
      <ConnectDevice origin={window.location.origin} />

      {error ? (
        <LoadError
          message="Unable to load the devices."
          onRetry={() => setAttempt((value) => value + 1)}
        />
      ) : null}

      {stale.length > 0 && data !== null ? (
        <p className="usage-warning" role="alert">
          Nothing received for {data.stale_after_hours} hours:{" "}
          {stale.map((device) => device.label).join(", ")}. Costs leave out newer usage there until
          it sends again.
        </p>
      ) : null}

      {data === null ? (
        error ? null : (
          <p role="status">Loading devices…</p>
        )
      ) : (
        <div className="card">
          {data.devices.length === 0 ? (
            <p className="usage-empty">
              No device sends usage yet. Open “Connect a device” above to add one.
            </p>
          ) : (
            <>
              <table className="usage-table usage-stack usage-devices">
                <thead>
                  <tr>
                    <th scope="col">Device</th>
                    <th scope="col">Status</th>
                    <th scope="col">Last sent</th>
                    <th scope="col">Records</th>
                  </tr>
                </thead>
                <tbody>
                  {data.devices.map((device) => (
                    <DeviceRow key={device.label} device={device} detail={detail} />
                  ))}
                </tbody>
              </table>
              <div className="usage-actions">
                <button type="button" className="btn-secondary" onClick={() => setDetail(!detail)}>
                  {detail ? "Hide record detail" : "Show record detail"}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
