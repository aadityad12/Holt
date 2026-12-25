/** Set to "1" only by the demo's own build (demo/src/web-build.ts). */
interface ImportMetaEnv {
  readonly VITE_HOLT_DEMO?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
