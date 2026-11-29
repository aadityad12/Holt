import { readFileSync } from "node:fs";

interface PackageMetadata {
  version?: string;
}

export function getVersion(): string {
  const pkgPath = new URL("../package.json", import.meta.url);
  const raw = readFileSync(pkgPath, "utf8");
  const parsed = JSON.parse(raw) as PackageMetadata;
  return parsed.version ?? "0.0.0";
}
