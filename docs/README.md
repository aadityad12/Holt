# Holt documentation

Holt brings chat, open-source contributions and job applications into one self-hosted workspace. Your laptop and phone connect to the same Linux machine, where tasks keep running after you close the browser.

## Start here

| Goal                  | What you need                                                    | Guide                                                                                     |
| --------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Preview Holt          | A browser                                                        | [Interactive walkthrough](demo.md#interactive-walkthrough) · [Tour](screenshots/tour.gif) |
| Explore the interface | Git, Node.js 22.12+ (22.x), pnpm and native build tools on Linux | [Local demo](../README.md#try-it-locally)                                                 |
| Run real tasks        | An Ubuntu 24.04+ x86-64 host, Tailscale and a provider account   | [Set up from source](getting-started.md)                                                  |
| Connect a phone       | A running host and a second device on the same tailnet           | [Pair another browser](getting-started.md#4-pick-it-up-on-another-device)                 |

**Before provisioning**, read the [firewall warning](getting-started.md#read-this-before-you-change-the-host). A host install changes system services and can cut off SSH. The [demo](demo.md) runs as your regular user and uses sample data.

## Use Holt

- [Chat and permissions](operations.md#chat-sessions) covers projects, model choice and access levels. Start with a [read-only task](getting-started.md#3-run-a-first-read-only-task).
- [Review changes](operations.md#reading-changes-in-a-chat) and [answer approval requests](operations.md#phone-approvals) from another device.
- [Usage and limits](usage.md) explains how Holt estimates cost and where provider limits come from.
- [OSS Scout](operations.md#scout-data) needs a separate data repository and GitHub credentials. Skip it if you only want chat.
- [Inbox](operations.md#inbox) saves links and notes. [Applier](operations.md#applier) helps prepare job applications. [Arena](arena.md) compares agent setups.

## Maintain your host

Read the [security model](threat-model.md) before adding private projects. Agents share a Linux user and can send context to providers. A self-hosted workspace still uses the provider's servers.

- [Troubleshoot a problem](troubleshooting.md)
- [Review configuration](operations.md#config-reference)
- [Back up the database](operations.md#backups)
- [Upgrade a release installation](upgrade.md)

## Work on Holt

Start with [contributing](../CONTRIBUTING.md) and [local development](operations.md#local-development). The [changelog](../CHANGELOG.md) records shipped changes. The [roadmap](roadmap.md) and [vision](vision.md) describe future work, including a format for custom apps.
