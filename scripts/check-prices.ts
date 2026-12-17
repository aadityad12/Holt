import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PRICES_PATH, parsePriceCatalog } from "../server/src/usage/prices.js";

export function checkPricesFile(filePath: string = DEFAULT_PRICES_PATH): {
  version: number;
  hash: string;
  count: number;
  newestChecked: string;
} {
  const text = readFileSync(filePath, "utf8");
  const catalog = parsePriceCatalog(text);
  return {
    version: catalog.version,
    hash: catalog.hash,
    count: catalog.models.length,
    newestChecked: catalog.newestChecked,
  };
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const target = process.argv[2] ?? DEFAULT_PRICES_PATH;
  try {
    const result = checkPricesFile(target);
    console.log(
      `prices ok: version=${result.version} hash=${result.hash} models=${result.count} checked=${result.newestChecked}`,
    );
  } catch (error) {
    console.error(`check-prices: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
