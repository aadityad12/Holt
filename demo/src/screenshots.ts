/**
 * `pnpm demo:screenshots <folder>`: the README's screenshots, from the demo's made-up data, at
 * 1440×900 in light and dark. It starts its own demo and stops it when done.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { isEntrypoint } from "../../server/src/entrypoint.js";
import { startDemo, type RunningDemo } from "./demo.js";
import { buildDemoWeb } from "./web-build.js";

export interface Shot {
  name: string;
  /** The path to open, from the demo's data. */
  path: (demo: RunningDemo) => string;
  /** What must be on screen before the picture is taken. */
  ready: (page: Page) => Promise<unknown>;
}

/** The id of the chat with this title or Scout pick. */
export function chatId(demo: RunningDemo, titleOrKey: string): string {
  const row = demo.server.db
    .prepare("SELECT id FROM agent_sessions WHERE title = ? OR key = ? ORDER BY started_at DESC")
    .get(titleOrKey, titleOrKey) as { id: string } | undefined;
  if (row === undefined) throw new Error(`no chat called ${titleOrKey} in the seed`);
  return row.id;
}

export const heading = (page: Page, name: string) =>
  page.getByRole("heading", { name }).first().waitFor();

export const README_SHOTS: readonly Shot[] = [
  {
    name: "chat-working",
    path: (demo) => `/work/${chatId(demo, "Keep hot tiles in the cache")}/chat`,
    ready: (page) => page.getByText("Next I am checking that the byte budget").waitFor(),
  },
  {
    name: "chat-running-work",
    path: (demo) => `/work/${chatId(demo, "Rebuild the regional tile pyramid")}/chat`,
    ready: (page) => page.getByText("182 of 289").first().waitFor(),
  },
  {
    name: "picks",
    path: () => "/picks",
    ready: async (page) => {
      await page.getByRole("button", { name: "Tiles at the antimeridian" }).waitFor();
    },
  },
  {
    name: "changes",
    path: (demo) => `/work/${chatId(demo, "Keep hot tiles in the cache")}/chat?changes`,
    ready: (page) => page.locator(".changes-line").first().waitFor(),
  },
  {
    name: "contribution",
    path: (demo) => `/work/${chatId(demo, "otterpoint/tidecal#84")}/chat`,
    ready: async (page) => {
      await page.getByText("writeEvent").first().waitFor();
      await page.getByText("When I export a calendar").waitFor();
    },
  },
  {
    name: "usage",
    path: () => "/usage",
    ready: (page) => page.getByText("Cost per day").first().waitFor(),
  },
  { name: "applier", path: () => "/applier", ready: (page) => heading(page, "Applier") },
  { name: "inbox", path: () => "/inbox", ready: (page) => heading(page, "Inbox") },
];

/** Takes `shots` of a running demo into `outDir`, as `<name>-<light|dark>.png`. */
export async function takeShots(
  demo: RunningDemo,
  shots: readonly Shot[],
  outDir: string,
  viewport = { width: 1440, height: 900 },
): Promise<string[]> {
  mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch();
  const taken: string[] = [];
  try {
    for (const scheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport,
        colorScheme: scheme,
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      await page.goto(demo.signInUrl);
      await page.getByRole("navigation", { name: "Primary" }).waitFor();
      for (const shot of shots) {
        await page.goto(`${demo.origin}${shot.path(demo)}`);
        await shot.ready(page);
        // Fonts, and anything that animates in.
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(400);
        const file = join(outDir, `${shot.name}-${scheme}.png`);
        await page.screenshot({ path: file });
        taken.push(file);
      }
      await context.close();
    }
  } finally {
    await browser.close();
  }
  return taken;
}

/** Builds the web app, starts a demo, runs `use` and stops everything again. */
export async function withDemo<T>(use: (demo: RunningDemo) => Promise<T>): Promise<T> {
  const webDir = mkdtempSync(join(tmpdir(), "holt-demo-web-"));
  try {
    await buildDemoWeb(webDir);
    const demo = await startDemo({ webDistDir: webDir });
    try {
      return await use(demo);
    } finally {
      await demo.close();
    }
  } finally {
    rmSync(webDir, { recursive: true, force: true });
  }
}

if (isEntrypoint(import.meta.url)) {
  const outDir = process.argv[2];
  if (outDir === undefined) {
    process.stderr.write("usage: pnpm demo:screenshots <folder>\n");
    process.exit(2);
  }
  const files = await withDemo((demo) =>
    takeShots(demo, README_SHOTS, resolve(process.env["INIT_CWD"] ?? process.cwd(), outDir)),
  );
  process.stdout.write(`${files.join("\n")}\n`);
}
