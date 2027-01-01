// @vitest-environment jsdom
import {
  encodeQr,
  qrSvgPath,
  type DeviceSessionDto,
  type DevicesResponseDto,
  type UsageDevice,
} from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { DevicesPage } from "../src/components/DevicesPage.js";
import { PairDevicePanel } from "../src/components/PairDevicePanel.js";
import { QrCode } from "../src/components/QrCode.js";
import { stubApi } from "./fixtures/api.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ORIGIN = "https://box.example.com";
const device = (id: number, more: Partial<DeviceSessionDto> = {}): DeviceSessionDto => ({
  id,
  device_label: `browser ${id}`,
  scope: "full",
  created_at: "2026-12-01T09:00:00.000Z",
  last_seen_at: new Date().toISOString(),
  verified_at: "2026-12-01T09:00:00.000Z",
  added_by: null,
  current: false,
  ...more,
});
const desk = device(1, { device_label: "desk", current: true });
const phone = device(2, { device_label: "phone", added_by: 1 });
const list = (
  devices: DeviceSessionDto[],
  more: Partial<DevicesResponseDto> = {},
): DevicesResponseDto => ({
  devices,
  public_origin: ORIGIN,
  tailscale_login: "owner@example.com",
  can_pair_browsers: true,
  ...more,
});

const CODE = "7K3M-Q9XD-4HTA";
const STATUS = "/api/devices/pairing-codes/9";
const made = (scope: "full" | "usage:push" = "full") =>
  Response.json(
    {
      id: 9,
      code: CODE,
      url: `${ORIGIN}/pair`,
      qr_url: `${ORIGIN}/pair#code=${CODE}`,
      expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
      scope,
    },
    { status: 201 },
  );

const laptop: UsageDevice = {
  label: "laptop",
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
const usage = (devices: UsageDevice[]) => ({ stale_after_hours: 24, devices });

function show(answers: Parameters<typeof stubApi>[0]) {
  const api = stubApi({ "GET /api/usage/devices": usage([]), ...answers });
  const onUnauthorized = vi.fn();
  render(
    <MemoryRouter>
      <DevicesPage onUnauthorized={onUnauthorized} />
    </MemoryRouter>,
  );
  return { api, onUnauthorized };
}

const browsers = () => screen.findByRole("list", { name: "Signed-in browsers" });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("QR code", () => {
  it("is dark on white with a quiet zone, whatever the theme", () => {
    render(<QrCode value={`${ORIGIN}/pair`} label="Pair" />);
    const code = screen.getByRole("img", { name: "Pair" });
    const { viewBoxSize, path } = qrSvgPath(encodeQr(`${ORIGIN}/pair`));
    expect(code.getAttribute("viewBox")).toBe(`0 0 ${viewBoxSize} ${viewBoxSize}`);
    const ground = code.querySelector("rect")!;
    expect(ground.getAttribute("fill")).toBe("#ffffff");
    expect(ground.getAttribute("width")).toBe(String(viewBoxSize));
    expect(code.querySelector("path")!.getAttribute("fill")).toBe("#111111");
    expect(code.querySelector("path")!.getAttribute("d")).toBe(path);
  });

  it("leaves out a text too long for one", () => {
    const { container } = render(<QrCode value={"x".repeat(400)} label="Pair" />);
    expect(container.innerHTML).toBe("");
  });
});

describe("signed-in browsers", () => {
  it("names this device, and what added the others", async () => {
    show({
      "GET /api/devices": list([
        desk,
        phone,
        device(3, { device_label: "tablet", added_by: 99 }),
        device(4, { device_label: "work laptop", scope: "usage:push" }),
      ]),
    });
    const rows = within(await browsers()).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain("This device");
    expect(rows[0]!.textContent).not.toContain("Added from");
    expect(rows[1]!.textContent).toContain("Last active just now · Added from desk");
    expect(rows[1]!.textContent).not.toContain("This device");
    expect(rows[2]!.textContent).toContain("Added from another browser");
  });

  it("signs a browser out once confirmed", async () => {
    let signedIn = [desk, phone];
    const { api } = show({
      "GET /api/devices": () => Response.json(list(signedIn)),
      "DELETE /api/devices/2": () => {
        signedIn = [desk];
        return Response.json({ ok: true });
      },
    });
    await browsers();
    press("Sign out phone");
    expect(api.of("DELETE", "/api/devices/2")).toHaveLength(0);
    press("Cancel");
    press("Sign out phone");
    press("Sign out");
    await waitFor(() => expect(screen.queryByText("phone")).toBeNull());
    expect(api.of("DELETE", "/api/devices/2")).toMatchObject([
      { body: {}, contentType: "application/json" },
    ]);
  });

  it("ends the session here when this browser is signed out", async () => {
    const { onUnauthorized } = show({
      "GET /api/devices": list([desk]),
      "DELETE /api/devices/1": { ok: true },
    });
    await browsers();
    press("Sign out desk");
    press("Sign out");
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledOnce());
  });

  it("says when a browser could not be signed out", async () => {
    show({
      "GET /api/devices": list([desk, phone]),
      "DELETE /api/devices/2": () => new Response("{}", { status: 500 }),
    });
    await browsers();
    press("Sign out phone");
    press("Sign out");
    expect((await screen.findByRole("alert")).textContent).toContain("Unable to sign it out");
  });
});

describe("pairing a phone", () => {
  it("shows the steps, the code, and the phone once it has paired", async () => {
    let signedIn = [desk];
    const { api } = show({
      "GET /api/devices": () => Response.json(list(signedIn)),
      "POST /api/devices/pairing-codes": () => made(),
      [`GET ${STATUS}`]: { id: 9, status: "pending" },
    });
    await browsers();
    vi.useFakeTimers();
    press("Pair a device");
    await act(() => vi.advanceTimersByTimeAsync(10));
    // Installing Tailscale can take longer than a code lives.
    expect(api.of("POST", "/api/devices/pairing-codes")).toEqual([]);
    const steps = within(
      screen.getByRole("region", { name: "Pair a phone or browser" }),
    ).getAllByRole("listitem");
    expect(steps[0]!.textContent).toBe(
      "On the phone, install Tailscale, sign in as owner@example.com and leave it on.",
    );
    press("Show QR code");
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(api.of("POST", "/api/devices/pairing-codes")).toMatchObject([
      { body: { scope: "full" }, contentType: "application/json" },
    ]);
    expect(screen.getByRole("img", { name: /QR code/ })).toBeTruthy();
    expect(screen.getByText(CODE)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy address" })).toBeTruthy();
    expect(screen.getByRole("timer").textContent).toBe("Expires in 5:00");

    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole("timer").textContent).toBe("Expires in 4:57");
    expect(screen.getByText(CODE)).toBeTruthy();

    // A browser that pairs independently has the same scope.
    signedIn = [desk, device(7)];
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByText(CODE)).toBeTruthy();
    expect(screen.queryByText(/is paired\./)).toBeNull();
    expect(api.of("GET", STATUS)).toHaveLength(2);
    expect(api.of("GET", "/api/devices")).toHaveLength(1);

    signedIn = [...signedIn, phone];
    api.answers[`GET ${STATUS}`] = {
      id: 9,
      status: "redeemed",
      device_label: "phone",
      session_id: 2,
    };
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByText("phone is paired.")).toBeTruthy();
    expect(screen.queryByText(CODE)).toBeNull();
    expect(screen.queryByRole("img", { name: /QR code/ })).toBeNull();
    expect(
      within(screen.getByRole("list", { name: "Signed-in browsers" })).getByText("phone"),
    ).toBeTruthy();

    await act(() => vi.advanceTimersByTimeAsync(9_000));
    expect(api.of("GET", "/api/devices")).toHaveLength(2);
    expect(api.of("GET", STATUS)).toHaveLength(3);
  });

  function panel(
    answers: Parameters<typeof stubApi>[0],
    props: Partial<Parameters<typeof PairDevicePanel>[0]> = {},
  ) {
    vi.useFakeTimers();
    const api = stubApi({ [`GET ${STATUS}`]: { id: 9, status: "pending" }, ...answers });
    const view = render(
      <PairDevicePanel tailscaleLogin="" canPairBrowsers onUnauthorized={vi.fn()} {...props} />,
    );
    if (props.canPairBrowsers !== false) press("Show QR code");
    return { api, ...view, wait: (ms = 10) => act(() => vi.advanceTimersByTimeAsync(ms)) };
  }

  it.each([
    ["cancelled", "The code was cancelled."],
    ["expired", "The code has expired."],
    ["redeemed", "Device is paired."],
  ])("clears the QR code and stops polling when the code is %s", async (status, message) => {
    const onPaired = vi.fn();
    const { api, wait } = panel(
      {
        "POST /api/devices/pairing-codes": () => made(),
        [`GET ${STATUS}`]: { id: 9, status },
      },
      { onPaired },
    );
    await wait();
    await wait(3_000);
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText(CODE)).toBeNull();
    expect(screen.queryByRole("img", { name: /QR code/ })).toBeNull();
    await wait(6_000);
    expect(api.of("GET", STATUS)).toHaveLength(1);
    expect(onPaired).toHaveBeenCalledTimes(status === "redeemed" ? 1 : 0);
  });

  it("cancels the code and closes", async () => {
    const onClose = vi.fn();
    const { api, wait } = panel(
      {
        "POST /api/devices/pairing-codes": () => made(),
        "DELETE /api/devices/pairing-codes/9": { ok: true },
      },
      { onClose },
    );
    await wait();
    expect(screen.getByText(/with your owner account/)).toBeTruthy();
    press("Cancel code");
    await wait();
    expect(api.of("DELETE", "/api/devices/pairing-codes/9")).toMatchObject([
      { body: {}, contentType: "application/json" },
    ]);
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByText(CODE)).toBeNull();
  });

  it("stops at the end of the five minutes, also with a clock that is wrong", async () => {
    const { api, wait } = panel({
      "POST /api/devices/pairing-codes": async () => {
        const body = (await made().json()) as object;
        return Response.json({ ...body, expires_at: "2020-01-01T00:00:00.000Z" }, { status: 201 });
      },
    });
    await wait();
    expect(screen.getByRole("timer").textContent).toBe("Expires in 5:00");
    await wait(5 * 60_000);
    expect(screen.getByText("The code has expired.")).toBeTruthy();
    expect(screen.queryByText(CODE)).toBeNull();
    press("Make a new code");
    await wait();
    expect(api.of("POST", "/api/devices/pairing-codes")).toHaveLength(2);
  });

  it("hides the code at expiry although a look hangs, and still finds a late pairing", async () => {
    const onPaired = vi.fn();
    const { api, wait } = panel(
      {
        "POST /api/devices/pairing-codes": () => made(),
        [`GET ${STATUS}`]: () => new Promise<Response>(() => undefined),
      },
      { onPaired },
    );
    await wait();
    await wait(5 * 60_000 - 20);
    expect(screen.getByRole("img", { name: /QR code/ })).toBeTruthy();
    expect(api.of("GET", STATUS)).toHaveLength(1);

    let answer: (response: Response) => void = () => undefined;
    api.answers[`GET ${STATUS}`] = () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      });
    await wait(20);
    expect(screen.queryByRole("img", { name: /QR code/ })).toBeNull();
    expect(screen.queryByText(CODE)).toBeNull();
    expect(screen.getByText("The code has expired.")).toBeTruthy();
    expect(api.of("GET", STATUS)).toHaveLength(2);
    expect(onPaired).not.toHaveBeenCalled();

    answer(Response.json({ id: 9, status: "redeemed", device_label: "late phone", session_id: 2 }));
    await wait();
    expect(screen.getByText("late phone is paired.")).toBeTruthy();
    expect(onPaired).toHaveBeenCalledOnce();
    await wait(9_000);
    expect(api.of("GET", STATUS)).toHaveLength(2);
  });

  it("gives the last look five seconds, and drops it for a new code", async () => {
    const onPaired = vi.fn();
    const answers: ((response: Response) => void)[] = [];
    const { api, wait } = panel({ "POST /api/devices/pairing-codes": () => made() }, { onPaired });
    const late = () =>
      Response.json({ id: 9, status: "redeemed", device_label: "late phone", session_id: 2 });
    const expire = async () => {
      api.answers[`GET ${STATUS}`] = { id: 9, status: "pending" };
      await wait(5 * 60_000 - 20);
      api.answers[`GET ${STATUS}`] = () =>
        new Promise<Response>((resolve) => answers.push(resolve));
      await wait(20);
      expect(screen.getByText("The code has expired.")).toBeTruthy();
    };
    await wait();
    await expire();
    await wait(5_000);
    answers.at(-1)!(late());
    await wait();
    expect(screen.getByText("The code has expired.")).toBeTruthy();

    press("Make a new code");
    await wait();
    await expire();
    press("Make a new code");
    await wait();
    answers.at(-1)!(late());
    await wait();
    expect(screen.getByText(CODE)).toBeTruthy();
    expect(answers).toHaveLength(2);
    expect(onPaired).not.toHaveBeenCalled();
  });

  it("hides the code of a device that slept past its end as soon as it looks again", async () => {
    const { wait } = panel({ "POST /api/devices/pairing-codes": () => made() });
    await wait();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await wait(3_000);
    expect(screen.queryByRole("img", { name: /QR code/ })).toBeNull();
    expect(screen.getByText("The code has expired.")).toBeTruthy();
  });

  it("does not ask while the page is hidden, or after it is closed", async () => {
    const { api, wait, unmount } = panel({
      "POST /api/devices/pairing-codes": () => made(),
    });
    await wait();
    const asked = () => api.of("GET", STATUS).length;
    const before = asked();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    await wait(9_000);
    expect(asked()).toBe(before);
    hidden.mockRestore();
    fireEvent(document, new Event("visibilitychange"));
    await wait();
    expect(asked()).toBe(before + 1);
    unmount();
    await wait(9_000);
    expect(asked()).toBe(before + 1);
  });

  it.each([
    [429, "rate_limited", /Too many codes were made here in the last hour/],
    [403, "only_direct_session_can_pair", /was added from another browser/],
    [403, "issuer_not_allowed", /Sign in again/],
    [500, "internal", /Unable to make a code/],
  ])("answers %i %s calmly", async (status, error, message) => {
    const { wait } = panel({
      "POST /api/devices/pairing-codes": () => Response.json({ error }, { status }),
    });
    await wait();
    expect(screen.getByRole("alert").textContent).toMatch(message);
    expect(screen.getByRole("button", { name: "Make a new code" })).toBeTruthy();
  });

  it("gives the host's command to a browser that may not pair another", async () => {
    const { api, wait } = panel({}, { canPairBrowsers: false });
    await wait();
    expect(screen.getByText("holt pair")).toBeTruthy();
    expect(api.calls).toEqual([]);
  });
});

describe("laptops that send usage", () => {
  it("lists them, warns about a stale one and shows the detail when asked", async () => {
    show({
      "GET /api/devices": list([desk]),
      "GET /api/usage/devices": usage([
        laptop,
        { ...laptop, label: "old", last_push_at: null, rejected: 2, stale: true },
        { ...laptop, label: "gone", paired: false, revoked: true, stale: true },
      ]),
    });
    const rows = within(await screen.findByRole("table")).getAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(within(rows[1]!).getByText("1,180")).toBeTruthy();
    expect(within(rows[2]!).getByText("Never")).toBeTruthy();
    expect(within(rows[2]!).getByText("2 records refused")).toBeTruthy();
    expect(within(rows[3]!).getByText("Revoked")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/Nothing received for 24 hours: old\./);
    expect(screen.queryByText("1,230")).toBeNull();
    press("Show record detail");
    expect(screen.getAllByText("1,230")).toHaveLength(3);
  });

  it("makes a code for one here, and keeps the way from the host", async () => {
    const { api } = show({
      "GET /api/devices": list([desk]),
      "POST /api/devices/pairing-codes": () => made("usage:push"),
      [`GET ${STATUS}`]: { id: 9, status: "redeemed", device_label: "work", session_id: 5 },
    });
    await browsers();
    const steps = screen.getByText("Connect a laptop").closest("details")!;
    expect(steps.open).toBe(false);
    fireEvent.click(screen.getByText("Connect a laptop"));
    expect(steps.textContent).toContain("holt pair --scope usage:push --label laptop");
    expect(steps.textContent).toContain(`holt usage pair ${ORIGIN}/pair`);
    expect(steps.textContent).toContain("holt usage push --dry-run");

    vi.useFakeTimers();
    fireEvent.change(screen.getByLabelText("Laptop name"), { target: { value: " work " } });
    press("Make a code");
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(api.of("POST", "/api/devices/pairing-codes")).toMatchObject([
      { body: { scope: "usage:push", label: "work" } },
    ]);
    expect(within(steps).getByText(CODE)).toBeTruthy();

    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByText(/^work is paired\./)).toBeTruthy();
    expect(api.of("GET", "/api/usage/devices")).toHaveLength(2);
  });

  it("says which names a laptop can have", async () => {
    show({
      "GET /api/devices": list([desk]),
      "POST /api/devices/pairing-codes": () =>
        Response.json({ error: "invalid_label" }, { status: 400 }),
    });
    await browsers();
    press("Make a code");
    expect((await screen.findByRole("alert")).textContent).toMatch(/Choose another name/);
  });

  it("shows only one code, because a new one ends the other", async () => {
    show({
      "GET /api/devices": list([desk]),
      "POST /api/devices/pairing-codes": ({ body }) =>
        made((body as { scope: "full" | "usage:push" }).scope),
    });
    await browsers();
    press("Make a code");
    await screen.findByText(CODE);
    press("Pair a device");
    press("Show QR code");
    await screen.findByRole("img", { name: /QR code/ });
    expect(screen.getAllByText(CODE)).toHaveLength(1);
    press("Make a code");
    await waitFor(() => expect(screen.queryByRole("img", { name: /QR code/ })).toBeNull());
    expect(await screen.findByText(CODE)).toBeTruthy();
  });
});

describe("loading the page", () => {
  it("keeps one half when the other cannot be loaded, and asks again", async () => {
    const { api } = show({
      "GET /api/devices": () => new Response("{}", { status: 500 }),
      "GET /api/usage/devices": usage([laptop]),
    });
    expect((await screen.findByRole("alert")).textContent).toBe("Unable to load the browsers.");
    expect(await screen.findByRole("table")).toBeTruthy();
    api.answers["GET /api/devices"] = list([desk]);
    press("Try again");
    expect(await browsers()).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["/devices", "/usage/devices"])("is a page of System at %s", async (path) => {
    stubApi({
      "GET /api/devices": list([desk]),
      "GET /api/usage/devices": usage([laptop]),
    });
    render(<App initialEntries={[path]} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Devices" })).toBeTruthy();
    expect(await screen.findByText("desk")).toBeTruthy();
    const nav = within(screen.getByRole("navigation", { name: "System pages" }));
    const current = nav.getByRole("link", { current: "page" });
    expect(current.textContent).toBe("Devices");
    expect(current.getAttribute("href")).toBe("/devices");
  });
});
