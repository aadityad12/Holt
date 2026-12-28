# Contributing to Holt

Start with the [local demo](README.md#try-it-locally). It uses scripted replies, so you can reproduce interface problems without a provider login or a provisioned host.

## Report a problem

Check [troubleshooting](docs/troubleshooting.md) and [existing issues](https://github.com/aadityad12/Holt/issues) first. Include the commit or version, whether you used the demo or a real host, and the smallest steps that reproduce the problem. Remove sign-in URLs, pairing codes, private prompts and hostnames from screenshots and logs.

For suspected vulnerabilities, follow the [security reporting guide](SECURITY.md).

## Find your way around

- `web/` contains the browser interface. `demo/` supplies sample data and scripted responses.
- `server/` runs the host. `shared/` holds contracts shared with the browser.
- `agent-runner/` integrates provider tools. `deploy/` contains provisioning and service configuration.
- [docs](docs/README.md) contains user guides. Open [the static landing page](docs/index.html) locally in a browser to check website edits.

Read [local development](docs/operations.md#local-development) before connecting a real agent. Keep pull requests focused on one change. For interface work, include desktop and phone screenshots using sample data.

For website changes, run `pnpm --filter @holt/demo exec playwright test site.spec.ts` after installing Chromium with `pnpm --filter @holt/demo exec playwright install chromium`. The [publishing guide](docs/website.md) describes the separate GitHub Pages deployment.

## Rules

1. **No AI attribution anywhere in the repo.**
   Do not include AI co-author trailers, `"Generated with"` lines, robot emoji,
   or tool or model names as authors in commits, code comments, pull request
   titles or descriptions, or docs. Human co-authors are welcome
   (`Co-Authored-By: Jane Doe <jane@example.com>` is fine). Documentation may
   describe that the product runs Claude Code and Codex sessions, because that
   is what it does.

2. **Tests come with the change.**
   Every code change should include tests. Security-sensitive folders
   (`server/src/auth`, `server/src/dispatch`, `server/src/sessions`,
   `server/src/credentials`) need a test for every new branch.

3. **Never put a token, cookie, or credential in the repo.**
   Do not commit secrets anywhere in the repository, in test fixtures, or in
   log lines.

## Local checks

Run the full check suite before opening a pull request:

```bash
pnpm install
pnpm -r typecheck
pnpm lint
pnpm -r test
pnpm -r build
```
