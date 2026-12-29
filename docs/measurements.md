# Measurements

This document describes Holt's latency and reconnect benchmarks (`bench/`) and records results from real hardware runs.

## What each benchmark measures

1. **Keystroke round-trip (`roundtrip`)**
   - Opens one authenticated WebSocket to `/ws/terminal/<sessionId>` against a session running `stty raw -echo; cat`.
   - Waits for the initial `hello`, reset sequence, and any buffered replay (`ping`/`pong` fence).
   - Sends `100` warm-up single-byte binary frames, then `1,000` measured single-byte keystrokes spaced `20 ms` apart (`1` byte per WebSocket binary frame).
   - Measures client-side round-trip time from `ws.send()` until the matching echoed byte arrives back on the WebSocket, and counts any unreturned bytes as `lost`.

2. **Session start to first output (`start`)**
   - Sequentially runs `20` session lifecycles (`POST /api/sessions`, WebSocket `/ws/terminal/<id>`, `POST /api/sessions/<id>/stop`).
   - Measures client-side time from starting `POST /api/sessions` until the first non-reset PTY output byte / terminal draw arrives over the WebSocket upon `tmux attach` (covering workspace preparation, tmux launch, and attach — not waiting for an AI model response token).
   - Stops each session before starting the next.

3. **Terminal reconnect & ring replay (`reconnect`)**
   - Connects, receives `hello`, reset, and the full ring-buffer replay (`terminal.ring_bytes`, default `2 MiB` when filled), and closes the WebSocket `50` times sequentially.
   - Measures client-side time from opening the WebSocket until the last replay byte arrives.

Server-side distributions are also exposed at `GET /metrics` (see [docs/operations.md](operations.md#metrics)).

## How to run

Set `HOLT_URL` and `HOLT_COOKIE` in the shell environment (never write the cookie to disk or pass it as a CLI flag):

```bash
export HOLT_URL="https://<box>.<tailnet>.ts.net"
export HOLT_COOKIE="__Host-holt_session=<cookie-value>"
```

Record the Tailscale path before each run:

```bash
tailscale status
```

Run the three benchmarks:

```bash
# 1. Keystroke round-trip (inside the target session first run: tmux set status off; stty raw -echo; cat)
HOLT_SESSION_ID="<holt-xxxxxxxx>" pnpm --filter bench roundtrip

# 2. Session start to first output
HOLT_KEY="<owner/repo#n>" pnpm --filter bench start -- --runs 20 --provider claude

# 3. Reconnect & replay (against an active session filled via `seq 1 500000` (~3.3 MB); confirm replayBytes is ~2,097,152)
HOLT_SESSION_ID="<holt-xxxxxxxx>" pnpm --filter bench reconnect -- --runs 50
```

Run the suite on both:

1. **Home network over Tailscale** (typically direct peer-to-peer WireGuard path).
2. **Mobile connection** (for example cellular tether or phone away from the home LAN, noting whether `tailscale status` shows `direct` or `relay "<derp>"`).

When finished, revoke the benchmark session on the box:

```bash
sudo -u holt holt-admin sessions
sudo -u holt holt-admin revoke <id>
```

## Metadata to record per run

Every row in the results table below should record:

- **Device**: client machine / phone model and OS
- **Network & Tailscale path**: e.g. `home LAN (Tailscale direct)` or `cellular (Tailscale relay: sfo)` from `tailscale status`
- **Date**: ISO 8601 date (`YYYY-MM-DD`)
- **Holt & Node versions**: `git rev-parse --short HEAD` and `node -v`
- **Sample size**: e.g. `100 warmup + 1000 samples @ 20ms`, `20 runs`, `50 runs`

## Limits

- **Single box, single owner network**: numbers reflect one mini PC and one Tailscale tailnet, not a multi-region fleet.
- **Test program vs. real coding agent**: `roundtrip` uses `stty raw -echo; cat` (with `tmux set status off`) to isolate transport + PTY + tmux overhead without LLM or TUI rendering delays; a real Claude Code or Codex turn adds model and UI latency on top.
- **Tailscale path dominates round-trip**: whether Tailscale establishes a direct UDP path or routes through a DERP relay has a larger effect on `p50`/`p95`/`p99` than server-side PTY overhead.
- **`start` and `holt_session_start_to_first_output_seconds` measure launch + attach, not first model token**: because `tmux attach` draws immediately on attach, both `start` and `holt_session_start_to_first_output_seconds` measure from `POST /api/sessions` accepted to the first PTY output byte / terminal draw (workspace setup, tmux launch, and attach), not waiting for an AI model response token.
- **`holt_terminal_input_to_echo_seconds` during active streaming**: server-side `holt_terminal_input_to_echo_seconds` records the elapsed time from writing an input chunk to the PTY to the _next_ output chunk received from it, so when an agent is actively streaming output it measures input-to-next-output rather than strictly that keystroke's echo.
- **Wrapped ring `nudge()` redraw bytes**: when reconnecting to a wrapped ring buffer, `SharedTerminal.join` triggers a `SIGWINCH` `nudge()` after queuing the replay frames, which can emit a few extra redraw bytes before the `ping`/`pong` fence completes.

## Speech models

`bench/` also compares speech models for dictation on recordings of 20 prompts (`bench/speech/prompts.json`, [how to run it](../bench/README.md)). The first results, on an Apple M3 laptop, processor only, with the built-in voice of macOS and 500 ms of quiet added to each clip:

| Model (Q8)                    | Word errors | Coding terms missed | Time for 10 s of sound |
| ----------------------------- | ----------: | ------------------: | ---------------------: |
| Parakeet Unified English 0.6B |        0.9% |             2 of 26 |                  1.6 s |
| Parakeet TDT 0.6B v2          |        0.9% |             2 of 26 |                  1.2 s |
| Parakeet TDT-CTC 110M         |        1.7% |             5 of 26 |                  0.3 s |

Holt uses Parakeet Unified English. No human voice and no mini PC has been measured yet; a synthetic voice is easier to understand than a person in a room.

## Results

| Environment      | Benchmark   | Device                           | Network & Tailscale path | Date    | Holt / Node | Sample size                | p50 (ms) | p95 (ms) | p99 (ms) | min (ms) | max (ms) | Lost / Failures |
| ---------------- | ----------- | -------------------------------- | ------------------------ | ------- | ----------- | -------------------------- | -------: | -------: | -------: | -------: | -------: | --------------: |
| Home Tailscale   | `roundtrip` | Pending (not yet run on mini PC) | Pending                  | Pending | Pending     | `100 warmup + 1000 @ 20ms` |        — |        — |        — |        — |        — |               — |
| Home Tailscale   | `start`     | Pending (not yet run on mini PC) | Pending                  | Pending | Pending     | `20 runs`                  |        — |        — |        — |        — |        — |               — |
| Home Tailscale   | `reconnect` | Pending (not yet run on mini PC) | Pending                  | Pending | Pending     | `50 runs`                  |        — |        — |        — |        — |        — |               — |
| Mobile Tailscale | `roundtrip` | Pending (not yet run on mini PC) | Pending                  | Pending | Pending     | `100 warmup + 1000 @ 20ms` |        — |        — |        — |        — |        — |               — |
| Mobile Tailscale | `start`     | Pending (not yet run on mini PC) | Pending                  | Pending | Pending     | `20 runs`                  |        — |        — |        — |        — |        — |               — |
| Mobile Tailscale | `reconnect` | Pending (not yet run on mini PC) | Pending                  | Pending | Pending     | `50 runs`                  |        — |        — |        — |        — |        — |               — |
