# Install checklist

Run this checklist once now and after each major web-shell change. Record each
result below, including failures and any browser-specific behavior. These are
hands-on checks; the automated smoke test does not replace them.

Before starting, install and run Holt on the mini PC, with `tailscale serve`
serving `https://<box>.<tailnet>.ts.net` (replace `<box>` with your mini PC's
Tailscale host name, such as `holt`, and `<tailnet>` with your tailnet).
Connect each device to Tailscale. On Android, install the ntfy app, connect it
to `https://<box>.<tailnet>.ts.net:8443` with the `phone` user (whose password
was printed by `provision.sh`), subscribe to your Holt topic (see
[Phone notifications (ntfy)](../deploy/README.md#phone-notifications-ntfy)),
set **Battery** to **Unrestricted** for both ntfy and Tailscale, and turn on
Tailscale's **Always-on VPN** so notifications arrive without delay. See
[operations](operations.md) and [deployment](../deploy/README.md) for setup.

Have an active agent session available (start one from **Picks** → **Work on
it** or reuse an active `/work/<sessionId>`) and a laptop connected for the
control check. Run box commands on the mini PC. Use a fresh pairing code for
each device:

```bash
sudo -u holt holt-admin pair
```

The one-time code expires after five minutes. Open `/pair` on the device, enter
the code, and fill in **Name for this device** (`mac-chrome`, `mac-safari`, or
`android-chrome`) so each browser is easy to identify later. To list signed-in
devices and revoke one, run:

```bash
sudo -u holt holt-admin sessions
sudo -u holt holt-admin revoke <id>
```

Choose the ID matching the device name and last-seen time. Revocation signs
that browser out; pair again with a fresh code to continue using it.

## Mac: Chrome and Safari

Run every step separately in Chrome (named `mac-chrome`) and Safari (named
`mac-safari`).

1. Open `https://<box>.<tailnet>.ts.net` and pair using the command above,
   entering `mac-chrome` or `mac-safari` as the device name.
2. In Chrome choose **Install app** from the menu; in Safari choose **File →
   Add to Dock**. Open Holt from the Dock. Check for a separate window and Dock
   icon, with no address bar.
3. Quit the installed app and reopen it from the Dock. Confirm the session
   remains signed in without pairing again.
4. Switch themes in the installed window. Choose **System**, change macOS dark
   mode, and confirm Holt follows it.
5. Open an active terminal (from **Picks** or `/work/<sessionId>`), type in it,
   and resize the window. Confirm the terminal refits.
6. Turn Wi-Fi off, quit and reopen the installed app. Confirm the app shell loads,
   shows an offline state (`Offline` / `Unable to reach Holt API.`), and
   displays no stale private data. Restore Wi-Fi and Tailscale.
7. Use `sessions` and `revoke` above to revoke `mac-chrome` (or `mac-safari`).
   Reload or reopen the app and confirm it returns to the pairing page.

## Android: Chrome

1. Open `https://<box>.<tailnet>.ts.net` and pair with a fresh code, entering
   `android-chrome` as the device name. In Chrome tap **Install app** (or **Add
   to Home screen**). Confirm the home-screen icon opens Holt standalone without
   the browser URL bar.
2. Check the icon shape is clean and the maskable icon is not awkwardly cropped.
3. Open an active terminal (from **Picks** or `/work/<sessionId>`). Type with
   Gboard or your keyboard; check the extra keys row is visible above it,
   **Esc**, **Tab**, **^C**, arrows, and sticky **Ctrl-C** (tap sticky **Ctrl**
   in the extra keys row, then type `c`) work, and neither the terminal nor the
   page is hidden by the keyboard.
4. Open the same session on the laptop and click **Fit to my screen** so the
   laptop holds control and the phone shows `Size set by another screen`. Rotate
   the phone between portrait and landscape and confirm the laptop terminal size
   stays unchanged. Tap **Fit to my screen** on the phone, rotate again, and
   confirm the phone claims control (`You set the size`) and refits the
   terminal.
5. Lock the phone for two minutes, then unlock it. Confirm the page reconnects
   automatically and shows recent output.
6. Close or navigate away from `/work/<sessionId>` on **every** device (both
   laptop and phone — Holt suppresses alerts while any viewer is attached, and
   deduplicates repeats within 60 seconds). Trigger a waiting or permission
   prompt on the session to receive a **Session waiting for you** notification
   in ntfy. Tap it and confirm Holt opens to `/work/<sessionId>`. Record whether
   it opened in the installed app or in Chrome.
7. Turn Tailscale off on the phone and open the app. Confirm the offline state
   (`Offline` / `Unable to reach Holt API.`) appears without stale private data.
   Reconnect Tailscale.
8. In a phone SSH/terminal app, connect over Tailscale and attach to tmux:

   ```bash
   ssh <box>
   sudo -u agent tmux -S /srv/holt/tmux/holt.sock attach
   ```

   Confirm the session is reachable; detach with `Ctrl-b`, then `d`.

9. Use `sessions` and `revoke` above to revoke `android-chrome`. Reload or reopen
   the installed app and confirm it returns to the pairing page.

## Automated smoke test

From the repository root, install dependencies and Chromium (add `--with-deps`
on Linux if system browser libraries are missing), then run the smoke test
(which builds `web/dist` first):

```bash
pnpm install --frozen-lockfile
pnpm --filter @holt/web exec playwright install chromium
pnpm --filter @holt/web e2e
```

This uses a local mock backend and checks the built manifest, service worker and
cache contents. It does not exercise installation, the real backend or hardware.

## Results

| Date | Device  | OS & Browser Version | Pass / Fail                       | Notes |
| ---- | ------- | -------------------- | --------------------------------- | ----- |
| —    | Mac     | Chrome               | Pending (not yet run on hardware) | —     |
| —    | Mac     | Safari               | Pending (not yet run on hardware) | —     |
| —    | Android | Chrome               | Pending (not yet run on hardware) | —     |
