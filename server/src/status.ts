import { UNCHECKED_CREDENTIALS, type CredentialSummary } from "./credentials.js";
import type { Db } from "./db.js";
import { schemaVersion } from "./migrate.js";
import { getVersion } from "./version.js";

export interface StatusResponse {
  version: string;
  uptime_seconds: number;
  database: { state: "ok"; schema_version: number } | { state: "error" };
  /** Scope check of the service tokens. Never includes a token value. */
  credentials: CredentialSummary;
}

/** The body of GET /api/status. Later issues add the sync info. */
export function collectStatus(
  db: Db,
  startedAtMs: number,
  nowMs: number = Date.now(),
  credentials: CredentialSummary = UNCHECKED_CREDENTIALS,
): StatusResponse {
  let database: StatusResponse["database"];
  try {
    database = { state: "ok", schema_version: schemaVersion(db) };
  } catch {
    database = { state: "error" };
  }
  return {
    version: getVersion(),
    uptime_seconds: Math.max(0, Math.floor((nowMs - startedAtMs) / 1000)),
    database,
    credentials,
  };
}
