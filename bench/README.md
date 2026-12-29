# Holt Benchmarks (`bench`)

Latency and reconnect benchmark scripts for measuring an installed Holt server over Tailscale or localhost.

## Authentication & Cookie Hygiene

All scripts read the owner session cookie **only** from the `HOLT_COOKIE` environment variable and the server origin from `HOLT_URL`:

```bash
export HOLT_URL="https://<box>.<tailnet>.ts.net"
export HOLT_COOKIE="__Host-holt_session=<cookie-value>"
```

- **Never** write `HOLT_COOKIE` to disk (no `.env` files, no shell history files you share).
- **Never** pass the cookie as a command-line argument (the scripts explicitly reject `--cookie`).
- **Revoke the benchmark browser/CLI session when you finish:**

```bash
sudo -u holt holt-admin sessions
sudo -u holt holt-admin revoke <id>
```

## Benchmarks

### 1. Terminal keystroke round-trip (`roundtrip`)

Start or attach to an interactive session and run `tmux set status off` (so tmux status-bar redraws do not interfere with probe matching) followed by `stty raw -echo; cat` inside the pane so every byte written to the PTY echoes back untouched without line buffering or local echo.

```bash
HOLT_SESSION_ID=holt-1234abcd pnpm --filter bench roundtrip
```

Options:

- `--session <id>` (or `HOLT_SESSION_ID`)
- `--warmup <n>` (default `100`)
- `--samples <n>` (default `1000`)
- `--interval-ms <ms>` (default `20`)
- `--timeout-ms <ms>` (default `5000`)

### 2. Session start to first output (`start`)

Starts N sessions sequentially for an item (`--key` / `HOLT_KEY`), opens `/ws/terminal/:id`, measures from `POST /api/sessions` until the first non-reset PTY output byte / terminal draw arrives upon `tmux attach` (covering workspace preparation + tmux launch + attach, not waiting for an AI model response token), and stops each session cleanly.

```bash
HOLT_KEY="owner/repo#12" pnpm --filter bench start -- --runs 20 --provider claude
```

Options:

- `--key <owner/repo#n>` (or `HOLT_KEY`)
- `--provider <name>` (or `HOLT_PROVIDER`, default `claude`)
- `--runs <n>` (default `20`)
- `--timeout-ms <ms>` (default `30000`)

### 3. Terminal reconnect & ring replay (`reconnect`)

Against an active session whose ring buffer has wrapped (for example after `seq 1 500000`, ~3.3 MB to fill the default `2 MiB` ring), connects, waits for `hello` + the last replay byte, and closes N times sequentially. Confirm `replayBytes` in the JSON output is ~`2,097,152` when testing a full ring.

```bash
HOLT_SESSION_ID=holt-1234abcd pnpm --filter bench reconnect -- --runs 50
```

Options:

- `--session <id>` (or `HOLT_SESSION_ID`)
- `--runs <n>` (default `50`)
- `--timeout-ms <ms>` (default `10000`)

### 4. Local offline micro-benchmarks (`local`)

Runs offline benchmarks without a running server or cookie:

- `sqlite`: seeds a temp SQLite database with Holt's migrations, `usage_events`, and `audit` rows and measures indexed audit prefix scans and SQL `GROUP BY` usage aggregation.
- `stream`: measures sliding-window streaming redaction throughput.
- `changes`: measures `agentctl changes` snapshot latency on a temporary git repository.
- `usage`: measures `usage_extract.py` active read and short-circuited idle poll latency.

```bash
pnpm --filter bench local
pnpm --filter bench local -- --only sqlite
```

### 5. Speech models (`speech`)

Compares speech models for dictation ([#194](https://github.com/aadityad12/Holt/issues/194)) on recordings of the prompts in `speech/prompts.json`. It needs no Holt server and no cookie, and sends nothing anywhere.

Record the prompts on a Mac with `ffmpeg` installed. Keep the recordings outside the repository: they are somebody's voice. Run it again to continue where you stopped.

```bash
cd bench
npx tsx src/speech-record.ts --out ~/.holt-local/speech-recordings
```

Put the `.gguf` model files in one folder, copy the recordings to the machine you want to measure, and run:

```bash
npx tsx src/speech.ts --models ~/.holt-local/speech-models --recordings ~/.holt-local/speech-recordings
```

Options:

- `--backend cpu|auto` (default `cpu`, as a mini PC has no fast GPU; `auto` uses one if it is there)
- `--threads <n>` (default `0`, the library chooses)
- `--silence <ms>` (default `500`): quiet added to the end of each clip. Without it, a model can leave out the last word.
- `--show no` leaves out the sentences each model got wrong

Capitals and punctuation do not count as errors, and neither does a term split into words ("type script"). Compare speeds only between runs on the same machine with nothing else running. The first load after a download reads the file from disk and is slower.
