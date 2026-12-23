import type { UsageDevice, UsageDevicesResponse } from "@holt/shared";
import { useEffect, useState } from "react";
import { fetchUsageDevices, UnauthorizedError } from "../api.js";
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

function DeviceRow({ device }: { device: UsageDevice }) {
  return (
    <tr>
      <td>{device.label}</td>
      <td>{device.paired ? "paired" : device.revoked ? "revoked" : "signed out"}</td>
      <td>
        <time dateTime={device.last_push_at ?? undefined}>{when(device.last_push_at)}</time>
      </td>
      <td>{formatTokens(device.rows)}</td>
      <td>{formatTokens(device.inserted + device.updated)}</td>
      <td>{formatTokens(device.duplicate)}</td>
      <td>{formatTokens(device.rejected)}</td>
    </tr>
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
  }, [loadDevices, onUnauthorized]);

  const stale = data?.devices.filter((device) => device.stale && !device.revoked) ?? [];

  return (
    <section aria-labelledby="usage-devices-heading">
      <h1 id="usage-devices-heading" className="page-title">
        Usage devices
      </h1>
      <UsageNav />
      <p className="page-lead">
        Other devices send only usage counts and Codex limit readings, never prompts, paths or
        project names. Their rows appear under other devices.
      </p>

      {error ? (
        <p className="error-text" role="alert">
          Unable to load the devices.
        </p>
      ) : null}

      {stale.length > 0 && data !== null ? (
        <div className="usage-banner usage-banner-warn" role="alert">
          No import for {data.stale_after_hours} hours:{" "}
          {stale.map((device) => device.label).join(", ")}. Their usage is missing from the totals
          and estimates until they push again.
        </div>
      ) : null}

      {data === null ? (
        error ? null : (
          <div className="card">
            <p className="page-lead">Loading devices…</p>
          </div>
        )
      ) : (
        <div className="card">
          <h2>Devices</h2>
          {data.devices.length === 0 ? (
            <p className="page-lead">
              No device sends usage yet. On the mini PC run{" "}
              <code>sudo -u holt holt-admin pair --scope usage:push --label laptop</code>, then
              follow docs/usage-import.md on the laptop.
            </p>
          ) : (
            <div className="usage-table-wrap">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th scope="col">Device</th>
                    <th scope="col">Session</th>
                    <th scope="col">Last push</th>
                    <th scope="col">Rows stored</th>
                    <th scope="col">Received new</th>
                    <th scope="col">Duplicates</th>
                    <th scope="col">Rejected</th>
                  </tr>
                </thead>
                <tbody>
                  {data.devices.map((device) => (
                    <DeviceRow key={device.label} device={device} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
