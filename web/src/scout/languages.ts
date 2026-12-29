/** The languages the editor knows, each loaded when a file of it is opened. */
import { StreamLanguage, type LanguageSupport } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

type Load = () => Promise<Extension>;

const js = (options: { jsx?: boolean; typescript?: boolean }): Load => {
  return async () => (await import("@codemirror/lang-javascript")).javascript(options);
};
const cpp: Load = async () => (await import("@codemirror/lang-cpp")).cpp();
const html: Load = async () => (await import("@codemirror/lang-html")).html();
const css: Load = async () => (await import("@codemirror/lang-css")).css();
const json: Load = async () => (await import("@codemirror/lang-json")).json();
const markdown: Load = async () => (await import("@codemirror/lang-markdown")).markdown();
const yaml: Load = async () => (await import("@codemirror/lang-yaml")).yaml();
const python: Load = async (): Promise<LanguageSupport> =>
  (await import("@codemirror/lang-python")).python();
const shell: Load = async () =>
  StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell);
const toml: Load = async () =>
  StreamLanguage.define((await import("@codemirror/legacy-modes/mode/toml")).toml);
const ruby: Load = async () =>
  StreamLanguage.define((await import("@codemirror/legacy-modes/mode/ruby")).ruby);
const swift: Load = async () =>
  StreamLanguage.define((await import("@codemirror/legacy-modes/mode/swift")).swift);
const lua: Load = async () =>
  StreamLanguage.define((await import("@codemirror/legacy-modes/mode/lua")).lua);
const docker: Load = async () =>
  StreamLanguage.define((await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile);
const clike = (name: "kotlin" | "csharp" | "scala" | "dart"): Load => {
  return async () =>
    StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike"))[name]);
};

const BY_ENDING: Readonly<Record<string, Load>> = {
  js: js({ jsx: true }),
  jsx: js({ jsx: true }),
  mjs: js({}),
  cjs: js({}),
  ts: js({ typescript: true }),
  mts: js({ typescript: true }),
  cts: js({ typescript: true }),
  tsx: js({ jsx: true, typescript: true }),
  py: python,
  pyi: python,
  rs: async () => (await import("@codemirror/lang-rust")).rust(),
  go: async () => (await import("@codemirror/lang-go")).go(),
  java: async () => (await import("@codemirror/lang-java")).java(),
  sql: async () => (await import("@codemirror/lang-sql")).sql(),
  c: cpp,
  h: cpp,
  cc: cpp,
  cpp,
  cxx: cpp,
  hpp: cpp,
  html,
  htm: html,
  vue: html,
  svelte: html,
  svg: html,
  xml: html,
  css,
  scss: css,
  less: css,
  json,
  jsonc: json,
  md: markdown,
  mdx: markdown,
  yml: yaml,
  yaml,
  toml,
  sh: shell,
  bash: shell,
  zsh: shell,
  rb: ruby,
  swift,
  lua,
  kt: clike("kotlin"),
  kts: clike("kotlin"),
  cs: clike("csharp"),
  scala: clike("scala"),
  dart: clike("dart"),
};
const BY_NAME: Readonly<Record<string, Load>> = {
  dockerfile: docker,
  gemfile: ruby,
  rakefile: ruby,
  "cargo.lock": toml,
};

export function loadLanguage(path: string): Promise<Extension> | null {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const ending = name.slice(name.lastIndexOf(".") + 1);
  const load =
    (Object.hasOwn(BY_NAME, name) ? BY_NAME[name] : undefined) ??
    (Object.hasOwn(BY_ENDING, ending) ? BY_ENDING[ending] : undefined);
  return load?.() ?? null;
}
