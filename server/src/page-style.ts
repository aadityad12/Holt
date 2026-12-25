/**
 * The look of the pages the server draws itself (/pair and /audit): the
 * colours and sizes of web/src/styles/tokens.css, copied because these pages
 * load nothing from the web app. tests/page-style.test.ts compares the two.
 * Without a script they follow the system's theme, not the one chosen in Holt.
 *
 * No text here may hold any of & < > " ', so that it is the same text escaped
 * or not: the /audit page allows its style by hash.
 */
export const LIGHT_TOKENS =
  "--bg:#ebefed;--surface:#fcfdfc;--surface-alt:#e4eae7;--ink:#17211f;--muted:#51605b;" +
  "--line:#d5dcd9;--line-strong:#a3afaa;--accent:#0b5b66;--on-accent:#ffffff;" +
  "--amber:#854d00;--amber-bg:#fbedcd;--red:#ab2c24;" +
  "--text-xs:0.8125rem;--text-sm:0.875rem;--text-base:0.9375rem;--text-lg:1.1875rem;" +
  "--text-xl:1.625rem;--radius-s:0.375rem;--radius-m:0.625rem;--radius-l:1rem;" +
  "color-scheme:light;";

export const DARK_TOKENS =
  "--bg:#0f1514;--surface:#171f1d;--surface-alt:#232d2a;--ink:#e4eae7;--muted:#a0aea9;" +
  "--line:#2c3835;--line-strong:#56655f;--accent:#86cdd2;--on-accent:#0a2b30;" +
  "--amber:#f0b65a;--amber-bg:#35290f;--red:#f59b8f;" +
  "color-scheme:dark;";

/** The tokens, and the text, fields and button both pages use. */
export const PAGE_BASE_STYLE =
  `:root{${LIGHT_TOKENS}}@media (prefers-color-scheme:dark){:root{${DARK_TOKENS}}}` +
  "*{box-sizing:border-box}" +
  "body{margin:0;font:var(--text-base)/1.5 system-ui,sans-serif;color:var(--ink);background:var(--surface)}" +
  "h1{margin:0 0 1rem;font-size:var(--text-xl);line-height:1.25}p{margin:0 0 1rem}" +
  "a{color:var(--accent);text-underline-offset:0.15em}" +
  "code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}" +
  "label{font-size:var(--text-sm);font-weight:600}" +
  "input,select{display:block;width:100%;min-height:2.75rem;margin-top:0.25rem;padding:0.375rem 0.625rem;" +
  "border:1px solid var(--line-strong);border-radius:var(--radius-s);" +
  "background:var(--surface);color:var(--ink);font:inherit;font-size:1rem;font-weight:400}" +
  "input::placeholder{color:var(--muted);opacity:1}" +
  "button{min-height:2.75rem;padding:0.375rem 1rem;border:1px solid var(--accent);" +
  "border-radius:var(--radius-s);background:var(--accent);color:var(--on-accent);" +
  "font:inherit;font-weight:600;cursor:pointer}" +
  "button:disabled{border-color:var(--line);background:var(--surface-alt);color:var(--muted);cursor:not-allowed}" +
  ":focus-visible{outline:2px solid var(--accent);outline-offset:2px}";
