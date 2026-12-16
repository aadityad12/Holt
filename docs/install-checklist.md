# Install checklist

Run this checklist once now and after each major web-shell change. Record each
result below, including failures and any browser-specific behavior. These are
hands-on checks; the automated smoke test does not replace them.

Before starting, install and run Holt on the mini PC, with `tailscale serve`
serving `https://holt.<tailnet>.ts.net` (replace `<tailnet>` with your tailnet).
Connect each device to Tailscale. On Android, install the ntfy app, subscribe
it to the Holt topic, set **Battery** to **Unrestricted** for both ntfy and
Tailscale, and turn on Tailscale's **Always-on VPN** so notifications arrive
without delay. See [operations](operations.md) and [deployment](../deploy/README.md)
for setup.
Have an active agent session available and a laptop connected for the control
check. Run box commands on the mini PC. Use a fresh pairing code for each device:

```bash
sudo -u holt holt-admin pair
```

The one-time code expires after five minutes. Open `/pair` on the device and
enter it if prompted. To identify a signed-in device and revoke it, run:

```bash
sudo -u holt holt-admin sessions
sudo -u holt holt-admin revoke <id>
```

Choose the ID from the device label and last-seen time. Revocation signs that
browser out; pair again with a fresh code to continue using it.

## Mac: Chrome and Safari

Run every step separately in Chrome and Safari.

1. Open `https://holt.<tailnet>.ts.net` and pair using the command above.
2. In Chrome choose **Install app** from the menu; in Safari choose **File →
   Add to Dock**. Open Holt from the Dock. Check for a separate window and Dock
   icon, with no address bar.
3. Quit the installed app and reopen it from the Dock. Confirm the session
   remains signed in without pairing again.
4. Switch themes in the installed window. Choose **System**, change macOS dark
   mode, and confirm Holt follows it.
5. Open an active terminal at `/work/<sessionId>`, type in it, and resize the
   window. Confirm the terminal refits.
6. Turn Wi-Fi off, quit and reopen the installed app. Confirm the app shell loads,
   shows a clear offline or cannot-reach-Holt state, and displays no stale
   private data. Restore Wi-Fi and Tailscale.
7. Use `sessions` and `revoke` above to revoke this device. Reload or reopen the
   app and confirm it returns to the pairing or sign-in page.

## Android: Chrome

1. Open `https://holt.<tailnet>.ts.net` and pair with a fresh code. In Chrome
   tap **Install app** (or **Add to Home screen**). Confirm the home-screen
   icon opens Holt standalone without the browser URL bar.
2. Check the icon shape is clean and the maskable icon is not awkwardly cropped.
3. Open an active terminal. Type with Gboard or your keyboard; check the extra
   keys row is visible above it, Esc, Tab, Ctrl-C and arrows work, and neither
   the terminal nor the page is hidden by the keyboard.
4. With the laptop holding control of the session (`Size set by another screen`
   on the phone), rotate the phone between portrait and landscape and confirm
   the laptop terminal size stays unchanged. Tap **Fit to my screen** on the
   phone, rotate again, and confirm the phone claims control (`You set the
size`) and refits the terminal.
5. Lock the phone for two minutes, then unlock it. Confirm the page reconnects
   automatically and shows recent output.
6. Leave a session unwatched and waiting on a permission to trigger a **Session
   waiting** notification. Tap it in ntfy and confirm Holt opens to
   `/work/<sessionId>`. Record whether it opened in the installed app or Chrome.
7. Turn Tailscale off on the phone and open the app. Confirm a clear offline or
   cannot-reach-Holt state appears without stale private data. Reconnect Tailscale.
8. In a phone SSH/terminal app, connect over Tailscale and attach to tmux:

   ```bash
   ssh <box>
   sudo -u agent tmux -S /srv/holt/tmux/holt.sock attach
   ```

   Confirm the session is reachable; detach with `Ctrl-b`, then `d`.

9. Use `sessions` and `revoke` above to revoke the phone. Reload or reopen the
   installed app and confirm it returns to pairing or sign-in.

## Automated smoke test

From the repository root, install dependencies and Chromium, then build and run:

```bash
pnpm install --frozen-lockfile
pnpm --filter @holt/web exec playwright install chromium
pnpm --filter @holt/web build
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
