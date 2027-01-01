// Run pnpm --filter @holt/web brand after changing the otter or the app drawings.
import { Buffer } from "node:buffer";
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { currentLogo } from "../shared/src/brand.ts";
import { appSymbols } from "./src/components/app-symbols.ts";

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const [file, size, width] of [
    ["apple-touch-icon", 180, 136],
    ["icons/holt-192", 192, 136],
    ["icons/holt-512", 512, 136],
    ["icons/holt-512-maskable", 512, 156],
  ]) {
    // Leave the OS to round the tile. The maskable drawing fits the central 80% circle.
    const png = await page.evaluate(
      ({ size, width, symbol }) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext("2d", { alpha: false });
        ctx.fillStyle = "#087c69";
        ctx.fillRect(0, 0, size, size);
        ctx.translate(size / 2, size / 2);
        ctx.scale(size / width, size / width);
        ctx.translate(-59, -53);
        ctx.fillStyle = "white";
        ctx.fill(new Path2D(symbol), "evenodd");
        return canvas.toDataURL().split(",")[1];
      },
      { size, width, symbol: currentLogo.symbol },
    );
    const bytes = Buffer.from(png, "base64");
    await writeFile(`public/${file}.png`, bytes);
    if (size === 180) await writeFile("../docs/brand/holt-touch.png", bytes);
  }
} finally {
  await browser.close();
}

// Inline the same paths so the static site's buttons can inherit their active color.
const site = "../docs/index.html";
const html = await readFile(site, "utf8");
await writeFile(
  site,
  html.replace(/(data-app="(\w+)"\s+d=")[^"]*"/g, (_, prefix, app) => {
    if (!Object.hasOwn(appSymbols, app)) throw new Error(`Unknown app: ${app}`);
    return `${prefix}${appSymbols[app]}"`;
  }),
);
