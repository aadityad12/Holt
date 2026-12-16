# Holt

All your AI subscriptions in one place, with apps on top, running safely on a
box you own.

Holt runs on your own always-on Linux box. It connects the AI subscriptions you
already pay for (Claude Code, Codex, and other providers' official tools, each
signed in with your own account) and hosts **apps** on top of them. Each app
does one kind of work and has its own panel. Your laptop and phone are just
screens: start something on the laptop, close the lid, and carry on from your
phone. The work keeps running at home, and Holt sends you a notification when
it needs you.

The apps planned so far:

- **OSS Scout** brings in the picks from
  [oss-scout](https://github.com/aadityad12/oss-scout), which finds and
  prepares open source contributions every night, and starts work on one with a
  tap. It is the first app.
- **Chat** lets you talk to any model you have, for anything.
- **Usage** shows usage, cost and limits across all your subscriptions, and
  when you will run out.
- **Applier** tailors a resume and cover letter to each application from your
  own context documents.
- **Arena** runs the same task on different setups (tool, model, skill and
  helper agents) and compares the results and the usage each one spent.
- **Accordion** shows what an agent holds in context and folds the old parts.

You can write your own apps for your own Holt. They live in their own folder,
and updating Holt never touches them. There is no app store: you run the apps
you wrote or chose to copy in. See the [vision](docs/vision.md) for the full
picture.

Safety comes first. Agents run under their own locked-down account with no
GitHub write access, nothing is posted or sent without your explicit approval,
and every action is recorded in an audit log.

Devices reach Holt over Tailscale today. The server only listens locally, so
the network in front of it can be replaced later.

## Status

Not usable yet. This repository is being bootstrapped — see the
[vision](docs/vision.md), the [roadmap](docs/roadmap.md), including the ideas we are not doing yet and why,
and the [issues](https://github.com/aadityad12/Holt/issues) and
[milestones](https://github.com/aadityad12/Holt/milestones) for the plan.

## Development

Prerequisites: Node.js matching [`.nvmrc`](.nvmrc) and `pnpm`.

```bash
pnpm install
pnpm dev
```

`pnpm dev` starts the server placeholder and the Vite dev server for the web
app.

Useful workspace checks:

```bash
pnpm -r typecheck
pnpm lint
pnpm -r test
pnpm -r build
```

For installed Mac and Android app checks, see the [install checklist](docs/install-checklist.md).

## Security

See the [threat model](docs/threat-model.md) for what Holt is designed to
protect, its planned trust boundaries, and known residual risks.

Never commit tokens, cookies, or credentials to this repository or include them
in test fixtures or logs. See [CONTRIBUTING.md](CONTRIBUTING.md) for
contributor rules.

## License

[MIT](LICENSE)
