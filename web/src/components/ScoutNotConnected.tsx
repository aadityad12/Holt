import type { ScoutNotConnected as NotConnected } from "@holt/shared";

const EXAMPLES: Readonly<Record<string, string>> = {
  data_repo: "your-name/oss-scout-data",
  data_branch: "the-branch-with-the-data",
  tool_repo: "your-name/oss-scout",
};

/** Says that Scout is not connected, and which settings connect it. */
export function ScoutNotConnected({ missing, had_data: hadData }: NotConnected) {
  return (
    <div className="card scout-off" role={hadData ? "status" : undefined}>
      <h2>Scout is not connected</h2>
      <p>
        {hadData
          ? "Your picks are no longer updated, because Holt's config does not say where they come from. Nothing was deleted."
          : "Picks are GitHub issues that OSS Scout finds for you. Everything else in Holt works without it."}
      </p>
      <p>
        To connect it, set {missing.length === 1 ? "this" : "these"} under <code>[scout]</code> in{" "}
        <code>/etc/holt/config.toml</code> and restart Holt:
      </p>
      <pre>
        <code>{missing.map((key) => `${key} = "${EXAMPLES[key] ?? ""}"`).join("\n")}</code>
      </pre>
      {hadData ? null : (
        <p>
          Scout also needs two GitHub tokens. <code>docs/operations.md</code> says how to make them.
        </p>
      )}
    </div>
  );
}
