import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { makeTempDir } from "./helpers.js";

const serverDir = fileURLToPath(new URL("..", import.meta.url));

function* typeScriptFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* typeScriptFiles(path);
    } else if (entry.name.endsWith(".ts")) {
      yield path;
    }
  }
}

/**
 * Transpiles server/src to plain JavaScript in a temp directory and returns
 * the path of its index.js, to run with `node` and no loader, as the service
 * runs dist/index.js.
 *
 * Running src/index.ts through tsx is not the same process for stderr: tsx
 * starts esbuild with the same stderr, and esbuild puts that pipe back in
 * blocking mode, so a write to a full pipe blocks the whole process instead of
 * waiting in Node's buffer.
 */
export function buildPlainEntrypoint(): string {
  const root = makeTempDir();
  const srcDir = join(serverDir, "src");
  for (const file of typeScriptFiles(srcDir)) {
    const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2023,
        verbatimModuleSyntax: true,
      },
      fileName: file,
    });
    const out = join(root, "src", relative(srcDir, file)).replace(/\.ts$/, ".js");
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, outputText);
  }
  // The vendored contract, which tsc copies to dist/ because it is imported.
  mkdirSync(join(root, "src", "contract"), { recursive: true });
  copyFileSync(
    join(srcDir, "contract", "act-dispatch.json"),
    join(root, "src", "contract", "act-dispatch.json"),
  );
  // "type": "module", the version, and the dependencies, found as from server/.
  copyFileSync(join(serverDir, "package.json"), join(root, "package.json"));
  symlinkSync(join(serverDir, "node_modules"), join(root, "node_modules"));
  // src/migrate.ts finds migrations at ../migrations, as dist/ does.
  symlinkSync(join(serverDir, "migrations"), join(root, "migrations"));
  symlinkSync(join(serverDir, "..", "prices"), join(root, "prices"));
  return join(root, "src", "index.js");
}
