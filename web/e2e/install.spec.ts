import { expect, test } from "@playwright/test";

const ROUTES = [
  ["/", "New chat"],
  ["/dashboard", "Dashboard"],
  ["/picks", "Picks"],
  ["/work", "Work"],
  ["/work/holt-0123abcd", "Session holt-0123abcd"],
  ["/history", "History"],
] as const;

const EXCLUDED_ENDPOINTS = [
  "/api/status",
  "/api/scout",
  "/api/runs",
  "/api/pending",
  "/api/sessions",
  "/api/history",
  "/ws",
  "/audit",
  "/pair",
  "/pair.js",
  "/healthz",
] as const;

test("manifest, service worker and private request cache isolation", async ({ page, request }) => {
  const response = await request.get("/manifest.webmanifest");
  expect(response.status()).toBe(200);
  const manifest = (await response.json()) as {
    display: string;
    start_url: string;
    scope: string;
    icons: { src: string; sizes: string; purpose?: string }[];
  };
  expect(manifest).toMatchObject({ display: "standalone", start_url: "/", scope: "/" });
  expect(manifest.icons.map((icon) => icon.sizes)).toEqual(
    expect.arrayContaining(["192x192", "512x512"]),
  );
  expect(manifest.icons.some((icon) => icon.purpose?.split(/\s+/).includes("maskable"))).toBe(true);
  for (const icon of manifest.icons) expect((await request.get(icon.src)).status()).toBe(200);

  await page.goto("/");
  const touch = page.locator('link[rel="apple-touch-icon"]');
  await expect(touch).toHaveAttribute("href", "/apple-touch-icon.png");
  await expect(touch).toHaveAttribute("sizes", "180x180");
  expect((await request.get("/apple-touch-icon.png")).status()).toBe(200);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true);
  // Confirms the app's own /api/status, /api/scout, and /api/runs fetches succeeded and parsed.
  await expect(page.getByRole("navigation", { name: "Apps" })).toBeVisible();
  await expect(page.locator(".app-strip-sync")).toHaveCount(0);

  for (const [route, heading] of ROUTES) {
    await page.goto(route);
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  }

  const { statuses, cacheNames, cachedUrls } = await page.evaluate(async (urls) => {
    const fetched = await Promise.all(
      urls.map(async (url) => ({ url, status: (await fetch(url)).status })),
    );
    const names = await caches.keys();
    const entries = (
      await Promise.all(
        names.map(async (name) =>
          (await (await caches.open(name)).keys()).map((entry) => entry.url),
        ),
      )
    ).flat();
    return { statuses: fetched, cacheNames: names, cachedUrls: entries };
  }, EXCLUDED_ENDPOINTS);

  for (const entry of statuses) {
    expect(entry.status, `${entry.url} should return 200`).toBe(200);
  }
  expect(cacheNames.some((name) => /^holt-shell-[0-9a-f]{12}$/.test(name))).toBe(true);
  const paths = cachedUrls.map((url) => new URL(url).pathname);
  expect(paths).toEqual(
    expect.arrayContaining(["/", "/index.html", "/manifest.webmanifest", "/icons/holt-192.png"]),
  );
  expect(paths.some((path) => /^\/assets\/.+\.js$/.test(path))).toBe(true);
  expect(
    paths.some((path) => /^\/(api|ws|audit|pair|pair\.js|healthz|sw\.js)(\/|$)/i.test(path)),
  ).toBe(false);
});
