// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UnauthorizedError } from "../src/api.js";
import { App } from "../src/App.js";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const okStatus = async () => ({
  version: "0.1.0",
  uptime_seconds: 65,
  database: { state: "ok" as const, schema_version: 3 },
});

describe("App shell layout, routing, and styles", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders Holt shell, navigation tabs, and direct <a href='/audit'> link", () => {
    const html = renderToStaticMarkup(<App initialEntries={["/"]} loadStatus={okStatus} />);
    expect(html).toContain("Holt");
    expect(html).toContain("Dashboard");
    expect(html).toContain("Picks");
    expect(html).toContain("Work");
    expect(html).toContain('<a href="/audit" class="nav-item">Audit</a>');
  });

  it("routes /, /picks, /work, /work/:id, and fallback * (no client /pair route)", async () => {
    const loadSpy = vi.fn(okStatus);
    render(<App initialEntries={["/"]} loadStatus={loadSpy} />);
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeTruthy();
    await waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole("link", { name: "Picks" }));
    expect(screen.getByRole("heading", { name: "Picks" })).toBeTruthy();
    await waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(2);
    });

    fireEvent.click(screen.getByRole("link", { name: "Work" }));
    expect(screen.getByRole("heading", { name: "Work" })).toBeTruthy();
    await waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(3);
    });

    cleanup();
    render(<App initialEntries={["/work/job-42"]} loadStatus={okStatus} />);
    expect(screen.getByRole("heading", { name: "Work · job-42" })).toBeTruthy();
    expect(screen.getByText(/Session view for work item job-42/)).toBeTruthy();

    cleanup();
    render(<App initialEntries={["/pair"]} loadStatus={okStatus} />);
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeTruthy();

    cleanup();
    render(<App initialEntries={["/no-such-page"]} loadStatus={okStatus} />);
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeTruthy();
  });

  it("renders null immediately when client-side route navigation hits UnauthorizedError", async () => {
    const loadSpy = vi
      .fn<() => ReturnType<typeof okStatus>>()
      .mockResolvedValueOnce({
        version: "0.1.0",
        uptime_seconds: 65,
        database: { state: "ok", schema_version: 3 },
      })
      .mockRejectedValueOnce(new UnauthorizedError());

    const { container } = render(<App initialEntries={["/"]} loadStatus={loadSpy} />);
    await waitFor(() => {
      expect(screen.getByText("0.1.0")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("link", { name: "Picks" }));
    await waitFor(() => {
      expect(container.innerHTML).toBe("");
    });
  });

  it("renders the update-available reload prompt when a new service worker is waiting", () => {
    const onApplyUpdate = vi.fn();
    render(
      <App
        initialEntries={["/"]}
        loadStatus={okStatus}
        updateAvailable={true}
        onApplyUpdate={onApplyUpdate}
      />,
    );
    const btn = screen.getByRole("button", { name: /Update available/i });
    fireEvent.click(btn);
    expect(onApplyUpdate).toHaveBeenCalledOnce();
  });

  it("defines scout colour role CSS variables and responsive phone breakpoint", () => {
    const css = readFileSync(resolve(WEB_DIR, "src/styles/app.css"), "utf8");
    for (const token of [
      "--ink:",
      "--muted:",
      "--line:",
      "--red:",
      "--blue:",
      "--on-blue:",
      "--bg:",
      "--surface:",
    ]) {
      expect(css).toContain(token);
    }
    expect(css).toContain("@media (max-width: 640px)");
  });
});
