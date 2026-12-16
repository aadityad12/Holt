import { expect, test } from "@playwright/test";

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
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true);
  for (const [route, heading] of [
    ["/", "Dashboard"],
    ["/picks", "Picks"],
    ["/work", "Work"],
    ["/work/holt-0123abcd", "Session holt-0123abcd"],
  ]) {
    await page.goto(route!);
    await expect(page.getByRole("heading", { name: heading!, exact: true })).toBeVisible();
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  }
  const cachedUrls = await page.evaluate(async () => {
    await Promise.all(
      [
        "/api/status",
        "/api/scout",
        "/api/runs",
        "/api/pending",
        "/api/sessions",
        "/ws",
        "/auth",
      ].map((url) => fetch(url)),
    );
    const names = await caches.keys();
    return (
      await Promise.all(
        names.map(async (name) =>
          (await (await caches.open(name)).keys()).map((entry) => entry.url),
        ),
      )
    ).flat();
  });
  const paths = cachedUrls.map((url) => new URL(url).pathname);
  expect(paths).toEqual(
    expect.arrayContaining(["/", "/index.html", "/manifest.webmanifest", "/icons/icon-192.png"]),
  );
  expect(paths.some((path) => /^\/(api|ws|auth)(\/|$)/i.test(path))).toBe(false);
});
