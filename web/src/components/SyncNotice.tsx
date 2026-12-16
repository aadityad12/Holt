import type { ScoutSyncStatus } from "@holt/shared";

export const SYNC_NOTES: Readonly<Record<ScoutSyncStatus["schema"], string>> = {
  ok: "Sync problem: this feed may be out of date.",
  schema_too_new: "The scout data is newer than this Holt can read. Update Holt.",
  invalid: "The latest scout data could not be read.",
  missing: "No scout data has been synced yet.",
};

export function SyncNotice({ sync, hasData }: { sync: ScoutSyncStatus; hasData: boolean }) {
  if (sync.last_error === null && sync.schema === "ok") {
    return null;
  }
  const note =
    sync.schema === "missing" && hasData
      ? "The latest scout data is missing; showing the last synced feed."
      : SYNC_NOTES[sync.schema];
  return (
    <div className="feed-notice" role="status">
      <p>{note}</p>
      {sync.last_error !== null ? <p>Last sync error: {sync.last_error}</p> : null}
    </div>
  );
}
