// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { UsageDevicesResponse } from "@holt/shared";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { pairingUrl, UsageDevicesPage } from "../src/components/UsageDevicesPage.js";

afterEach(cleanup);

const device = {
  paired: true,
  revoked: false,
  last_seen_at: "2026-12-20T11:00:00.000Z",
  first_push_at: "2026-12-01T09:00:00.000Z",
  last_push_at: "2026-12-20T11:00:00.000Z",
  pushes: 12,
  received: 1500,
  inserted: 1200,
  updated: 30,
  duplicate: 270,
  rejected: 0,
  rows: 1180,
  stale: false,
};

function renderPage(body: UsageDevicesResponse) {
  render(
    <MemoryRouter>
      <UsageDevicesPage onUnauthorized={() => undefined} loadDevices={async () => body} />
    </MemoryRouter>,
  );
}

describe("usage devices page", () => {
  it("lists each device with its last push and rows, and warns about a stale one", async () => {
    renderPage({
      stale_after_hours: 24,
      devices: [
        { ...device, label: "desk", last_push_at: null, pushes: 0, rows: 0, stale: true },
        { ...device, label: "laptop" },
        { ...device, label: "old", paired: false, revoked: true, stale: true },
      ],
    });
    const table = await screen.findByRole("table");
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(within(rows[1]!).getByText("desk")).toBeTruthy();
    expect(within(rows[1]!).getByText("Never")).toBeTruthy();
    expect(within(rows[2]!).getByText("laptop")).toBeTruthy();
    expect(within(rows[2]!).getByText("1,180")).toBeTruthy();
    expect(within(rows[3]!).getByText("Revoked")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/Nothing received for 24 hours: desk\./);
    expect(screen.queryByText("1,230")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show record detail" }));
    expect(screen.getAllByText("1,230")).toHaveLength(3);
  });

  it("shows refused records without opening the detail", async () => {
    renderPage({ stale_after_hours: 24, devices: [{ ...device, label: "laptop", rejected: 2 }] });
    expect(await screen.findByText("2 records refused")).toBeTruthy();
  });

  it("explains how to pair when no device pushes", async () => {
    renderPage({ stale_after_hours: 24, devices: [] });
    expect(await screen.findByText(/holt-admin pair --scope usage:push/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers the steps to connect a device, closed until asked, even with devices", async () => {
    renderPage({ stale_after_hours: 24, devices: [{ ...device, label: "desk" }] });
    await screen.findByRole("table");
    const summary = screen.getByText("Connect a device");
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(details.textContent).toContain("holt usage pair https://holt.example.ts.net/pair");
    expect(details.textContent).toContain("Replace the example");
    expect(details.textContent).toContain("holt usage push --dry-run");
  });

  it("uses this page's address only when another device can reach it", () => {
    expect(pairingUrl("https://box.tail1234.ts.net")).toBe("https://box.tail1234.ts.net/pair");
    for (const origin of [
      "http://localhost:3000",
      "https://localhost",
      "http://127.0.0.1:8080",
      "http://[::1]:8080",
      "http://box.lan",
      "https://holt.internal:844",
    ]) {
      expect(pairingUrl(origin)).toBeNull();
    }
  });
});
