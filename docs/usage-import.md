# Usage import from other devices

Your Claude and Codex subscription limits are shared by every device you use.
Holt's totals and cap estimates count only the logs on the mini PC, so they run
low whenever you also work on a laptop. `holt usage push` reads the laptop's
Claude Code and Codex logs, keeps only the usage counts and Codex limit
readings, and sends them to Holt over your tailnet.

It does not cover phones or Windows. Laptop rows have no Holt session or issue
key, so they appear under **other devices**, with the device's label as their
`source`.

## What is sent, and only this

Each usage record has exactly these fields, built by
`deploy/agentctl/usage_extract.py`, the same parser the mini PC's usage broker
runs (see [usage.md](usage.md)). The laptop command imports that file. It does
not keep its own copy.

| Field                                                                                                                      | What it is                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `ts`                                                                                                                       | When the message was logged, in Unix milliseconds                                                         |
| `provider`                                                                                                                 | `claude` or `codex`                                                                                       |
| `model`                                                                                                                    | The model name, such as `claude-sonnet-4-5`. Anything that is not a short model name is sent as `unknown` |
| `native_session_id`                                                                                                        | The provider's own session id (a random UUID or rollout id), to group a device's records                  |
| `dedupe_id`                                                                                                                | Claude Code's `message.id`, or the Codex rollout id with its running token total                          |
| `service_tier`                                                                                                             | One of `standard`, `priority`, `batch`, `flex`, `scale`, `fast`, `unknown`                                |
| `input_tokens`, `cache_read_tokens`, `cache_write_5m_tokens`, `cache_write_1h_tokens`, `output_tokens`, `reasoning_tokens` | Whole-number token counts                                                                                 |
| `web_search_requests`                                                                                                      | Whole-number count                                                                                        |
| `cache_split_assumed`                                                                                                      | `true` when Claude Code did not say which cache lifetime a write used                                     |
| `parser_version`                                                                                                           | The version of the parser that built the record                                                           |

Each Codex limit reading has exactly `observed_at`, `window` (`5h` or `7d`),
`window_minutes`, `used_percent`, `resets_at` and `plan_type`.

Nothing else is sent: no prompt or answer text, tool input or output, file
paths, working directory, project, repository or branch names, git data,
session titles or summaries, and no Codex credits. The machine's name is not
sent either. Holt names the device after the label you choose when you pair it.

`holt usage push --show-schema` prints the same lists. The server rejects a
record with any other field (`400`), so a change to the parser that adds a field
fails loudly until both sides are changed.

### A `--dry-run` sample

The sample below comes from the fixture logs in `deploy/tests/test_usage_push.py`,
so its model names and counts are made up. Every text field in those logs holds
`CANARY-DO-NOT-LEAK`, and none of it appears. Replace this sample with one
from your own laptop (see "Test with real data" below) once you have checked it.

```json
{
  "records": [
    {
      "ts": 1798006910479,
      "provider": "claude",
      "model": "claude-fictional-5",
      "native_session_id": "00000000-0000-0000-0000-000000001111",
      "dedupe_id": "msg_0000",
      "service_tier": "standard",
      "input_tokens": 10,
      "cache_read_tokens": 5,
      "cache_write_5m_tokens": 2,
      "cache_write_1h_tokens": 1,
      "output_tokens": 30,
      "reasoning_tokens": 0,
      "web_search_requests": 1,
      "cache_split_assumed": false,
      "parser_version": 1
    },
    {
      "ts": 1798006910479,
      "provider": "codex",
      "model": "gpt-fictional",
      "native_session_id": "00000000-0000-0000-0000-000000002222",
      "dedupe_id": "00000000-0000-0000-0000-000000002222:150",
      "service_tier": "standard",
      "input_tokens": 90,
      "cache_read_tokens": 10,
      "cache_write_5m_tokens": 0,
      "cache_write_1h_tokens": 0,
      "output_tokens": 45,
      "reasoning_tokens": 5,
      "web_search_requests": 0,
      "cache_split_assumed": false,
      "parser_version": 1
    }
  ],
  "limits": [
    {
      "observed_at": 1798006910479,
      "window": "5h",
      "window_minutes": 300,
      "used_percent": 11.0,
      "resets_at": 1798010509,
      "plan_type": "pro"
    }
  ]
}
```

The real output is one such JSON object per line, one line per request.

## Install on the laptop

The laptop needs Python 3.9 or newer (`python3 --version`) and nothing else.
Clone the Holt repository onto the laptop (here into `~/src/Holt`) and put
the command on your path:

```bash
mkdir -p ~/bin
ln -s ~/src/Holt/deploy/usage-push/holt ~/bin/holt
```

`holt` is a small shell script that runs `deploy/usage-push/holt_usage.py`,
which loads `deploy/agentctl/usage_extract.py` from the same checkout. To
install without a checkout, copy `deploy/usage-push/holt`,
`deploy/usage-push/holt_usage.py` and `deploy/agentctl/usage_extract.py` into
one folder. The command refuses a parser file that anyone else can write.

## Pair the laptop

On the mini PC, make a one-time code for a device that may only upload usage:

```bash
sudo -u holt holt-admin pair --scope usage:push --label laptop
```

The label is 1 to 40 letters, digits, `.`, `_` or `-`. It becomes the `source`
of every row the laptop sends, and the laptop cannot change it. On the laptop,
while signed in to Tailscale as the owner:

```bash
holt usage pair https://holt.example.ts.net/pair
```

It asks for the code, so the code stays out of your shell history. You can also
pass it as a second argument. The code works once, for 5 minutes. A code made
by plain `holt-admin pair` (a browser code) does not work here, and stays
unused.

The session secret is never printed. On macOS it goes into the login keychain
(service `holt-usage`, account the Holt origin) through `security -i`, which
reads it from standard input, so it is never on a command line. On Linux it is
written to `~/.holt/usage-session` with mode `0600` from the moment the file
exists, in `~/.holt/` with mode `0700`.

The session is a `usage:push` session. It is accepted on
`POST /api/usage/ingest` only. Every other route, every WebSocket and every
unknown path answers `403` to it, so a stolen laptop token cannot start an
agent, read the audit log, export usage or open a terminal. It still needs
the owner's Tailscale login, and the command sends `Origin` and
`Content-Type: application/json` like a browser.

## Exclude other accounts first

The limits Holt tracks belong to one subscription account. If the laptop also
runs Claude Code or Codex for a work or client account, exclude those logs
**before the first real push**, in `~/.holt/usage.toml`:

```toml
# Globs match the absolute path of a log file or of any folder above it.
exclude_path_globs = [
  "~/.claude/projects/-Users-me-work-*",
  "~/.codex/sessions/*",
]
```

The globs are applied on the laptop and never sent. Then check:

```bash
holt usage push --dry-run     # prints the exact JSON; sends nothing, needs no network
holt usage push               # sends new records and exits
```

## Pushing

`holt usage push` reads `~/.claude/projects/<project>/<session>.jsonl` (and
subagent logs under it) and `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`,
sends what is new, and exits.

- `--dry-run` prints each request body that would be sent, one per line. It
  sends nothing, needs no network or pairing, and changes no file.
- `--since 14d` (or `12h`, or a date such as `2026-12-01`) skips older records.
  Skipped records are not sent by later runs either.
- `--once` sends at most one request.
- `--show-schema` prints the allowed fields.

The first run reads the last 35 days, so the first import is bounded. Later
runs continue from where Holt last confirmed. Each request holds at most 500
usage records and 100 limit readings, and at most 256 KiB.

`~/.holt/usage-state.json` (mode `0600`) keeps, for each log file, its device
and inode numbers and the byte offset Holt has confirmed, and the parser's
running Codex totals. An offset moves only after Holt answers `200`, so an
offline laptop loses nothing and a failed run repeats safely. The file holds
log file names, which encode your project folders, and never leaves the
laptop. It never holds the session secret.

What it prints, and its exit status:

| Situation                          | Output                                              | Exit |
| ---------------------------------- | --------------------------------------------------- | ---- |
| Sent                               | `sent N batch(es): ... inserted, ... duplicate ...` | 0    |
| Nothing new                        | `nothing new to send`                               | 0    |
| Holt unreachable (Tailscale off)   | one line; nothing is queued, the next run sends it  | 0    |
| Rate limited (`429`)               | one line; the next run sends the rest               | 0    |
| Session revoked or expired (`401`) | `device revoked, pair again`; the secret is deleted | 1    |
| Refused (`403`), or another error  | one line; nothing was lost                          | 1    |

After `device revoked, pair again`, later runs print the same line and send
nothing until the laptop is paired again.

## Schedule it

Nothing installs itself. On macOS, save this as
`~/Library/LaunchAgents/net.holt.usage-push.plist` (with your own path), then
run `launchctl load ~/Library/LaunchAgents/net.holt.usage-push.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>net.holt.usage-push</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/me/bin/holt</string>
    <string>usage</string>
    <string>push</string>
  </array>
  <key>StartInterval</key>
  <integer>900</integer>
  <key>StandardOutPath</key>
  <string>/Users/me/.holt/usage-push.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/me/.holt/usage-push.log</string>
</dict>
</plist>
```

On Linux, add a cron line with `crontab -e`:

```cron
*/15 * * * * $HOME/bin/holt usage push >> $HOME/.holt/usage-push.log 2>&1
```

## What Holt does with it

`POST /api/usage/ingest` takes `{"records": [...], "limits": [...]}`:

- The body is checked with a strict schema: an unknown field anywhere, more than
  500 records or 100 readings, or a negative, fractional or non-numeric count
  is a `400`. A body over 256 KiB is a `413`.
- Records go into `usage_events` and readings into `limit_snapshots`, with
  `source` set to the session's device label and no Holt session. A `source`
  in the body is an unknown field, so it is refused.
- A record is new or a `duplicate` by (`provider`, `dedupe_id`), as on the mini
  PC. A Claude message seen again with more output tokens replaces the stored
  one and counts as `updated`. A record the mini PC already logged is a
  duplicate and keeps its `box` source. A record or reading more than 5
  minutes in the future is `rejected`.
- The answer is `{"inserted", "updated", "duplicate", "rejected"}`, counting
  records and readings together.
- Each device may make 60 requests an hour.
- Each request writes a `usage.ingest` audit row with the device label and the
  four counts, never a record.

`GET /api/usage/devices`, and the **Devices** page at `/usage/devices`, list
each device label, whether its session is live, its last push, the rows it
sent and the rows stored under its label. A device that has not pushed for 24
hours is flagged, unless you revoked it. The subscription limits page reads the same list: a device
that pushed in the last 24 hours replaces "mini PC only" with "mini PC and
<label>", and estimates can reach high confidence only while every known
device pushed recently.

## Revoke a device

```bash
sudo -u holt holt-admin sessions          # the SCOPE column shows usage:push
sudo -u holt holt-admin revoke <id>
```

The laptop's next push prints `device revoked, pair again`, deletes its stored
secret, and sends nothing more.

## Claude Code limits on the laptop

Claude Code's logs carry no plan percentages. The status line can supply them,
but [the decision record](decisions/claude-limit-source.md) has not yet
confirmed the numbers against a real account, so this release has no
`holt usage install-statusline`. Laptop Claude usage still counts in the
totals; only the Claude percentage comes from manual readings.

## Test with real data

1. On the laptop, run `holt usage push --dry-run` and read the output yourself.
   Look for any text that is not a number, a model name or an id.
2. Run `holt usage push`. The totals on `/usage` rise by the sum of the usage
   fields in the laptop's logs.
3. Run it again. Nothing changes.
4. Use Codex on the laptop, push, and check that `/usage/limits` no longer says
   "mini PC only".
5. Replace the sample above with a real `--dry-run` record from step 1.
