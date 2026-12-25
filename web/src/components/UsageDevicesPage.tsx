import type { UsageDevice, UsageDevicesResponse } from "@holt/shared";
import { useEffect, useState } from "react";
import { fetchUsageDevices, UnauthorizedError } from "../api.js";
import { LoadError } from "./LoadError.js";
import { UsageNav } from "./UsageNav.js";
import { formatTokens } from "./UsagePage.js";

const DEVICES_POLL_MS = 60_000;

const formatTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

function when(iso: string | null): string {
  return iso === null ? "never" : formatTime.format(Date.parse(iso));
}

export interface UsageDevicesPageProps {
  onUnauthorized: () => void;
  loadDevices?: (signal: AbortSignal) => Promise<UsageDevicesResponse>;
}

function DeviceRow({ device, detail }: { device: UsageDevice; detail: boolean }) {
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
        <td data-label="Status">
          {device.paired ? "paired" : device.revoked ? "revoked" : "signed out"}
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
    const timer = window.setInterval(load, DEVICES_POLL_MS);
    return () => {
      window.clearInterval(timer);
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
        Devices that send their usage to Holt. They send counts and Codex limits only, never
        prompts, paths or project names.
      </p>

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
              No device sends usage yet. On the mini PC run{" "}
              <code>sudo -u holt holt-admin pair --scope usage:push --label laptop</code>, then
              follow docs/usage-import.md on the laptop.
            </p>
          ) : (
            <>
              <table className="usage-table usage-stack">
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
