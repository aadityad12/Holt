import { common, createLowlight } from "lowlight";
import type { ReactNode } from "react";

const grammar = createLowlight(common);
const registered = new Set(grammar.listLanguages());
const languages: Record<string, string> = {
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  go: "go",
  html: "xml",
  xml: "xml",
  svg: "xml",
  css: "css",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  py: "python",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  sh: "bash",
  bash: "bash",
  sql: "sql",
  rb: "ruby",
  swift: "swift",
};

type Token = ReturnType<typeof grammar.highlight>["children"][number];

function render(token: Token, index: number): ReactNode {
  if (token.type === "text") return token.value;
  if (token.type !== "element") return null;
  const classes = token.properties.className;
  return (
    <span key={index} className={Array.isArray(classes) ? classes.join(" ") : undefined}>
      {token.children.map(render)}
    </span>
  );
}

export function colourLine(path: string, text: string): ReactNode {
  const extension = path.split("/").at(-1)?.split(".").at(-1)?.toLowerCase();
  const language = extension === undefined ? undefined : languages[extension];
  if (language === undefined || !registered.has(language) || text.length > 3000) {
    return text;
  }
  try {
    return grammar.highlight(language, text).children.map(render);
  } catch {
    return text;
  }
}
