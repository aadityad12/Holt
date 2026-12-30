import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { build } from "vite";

// Library mode embeds the fonts. Keep the editor's language registry to the two sample files.
const [bundle] = await build({
  configFile: false,
  publicDir: false,
  plugins: [react()],
  resolve: { alias: { "./languages.js": resolve("src/walkthrough/languages.ts") } },
  define: { "process.env.NODE_ENV": '"production"' },
  build: {
    write: false,
    license: true,
    lib: { entry: "src/walkthrough/main.tsx", formats: ["iife"], name: "ScoutDemo" },
  },
});
const script = bundle.output.find((item) => item.type === "chunk").code;
const asset = (suffix) => bundle.output.find((item) => item.fileName.endsWith(suffix)).source;
const fonts = await Promise.all(
  ["OFL", "OFL-hanken-grotesk", "OFL-jetbrains-mono"].map((name) =>
    readFile(`src/styles/fonts/${name}.txt`, "utf8"),
  ),
);
const notices = [asset(".md"), ...fonts]
  .join("\n")
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;");
await writeFile(
  "../docs/site/demo.html",
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data:">
<title>OSS Scout · Holt demo</title>
<style>${asset(".css")}</style></head>
<body><div id="root"></div><noscript>Enable JavaScript to try the Holt editor.</noscript>
<pre hidden id="licenses">${notices}</pre>
<script>${script.replace(/<\/script/gi, "<\\/script")}</script></body></html>`,
);
