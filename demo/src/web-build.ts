/**
 * Builds Holt's web app as a release does, with VITE_HOLT_DEMO=1 so it shows the Demo label,
 * into a folder of its own. web/dist, which a release ships, is left as it is.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const WEB_DIR = fileURLToPath(new URL("../../web", import.meta.url));

export async function buildDemoWeb(outDir: string): Promise<void> {
  const vitePackage = createRequire(join(WEB_DIR, "package.json")).resolve("vite/package.json");
  const vite = join(dirname(vitePackage), "bin", "vite.js");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [vite, "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "error"],
      { cwd: WEB_DIR, env: { ...process.env, VITE_HOLT_DEMO: "1" }, stdio: "inherit" },
    );
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`the web app did not build (vite exited ${code})`));
    });
  });
}
