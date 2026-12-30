# Reporting a security issue

Please keep vulnerabilities, exploit details and private logs out of public issues and pull requests.

Open the [Security tab](https://github.com/aadityad12/Holt/security) and choose **Report a vulnerability** if available. If the button is missing, open an issue asking the maintainer for a private contact channel. Leave out the affected component and reproduction steps until you have a private channel.

In private, include the version or commit, how you installed Holt, what access was needed, the impact and a minimal reproduction with sample data. Never include provider credentials, sign-in URLs, pairing codes or real chat histories.

## Running Holt safely

Holt is a single-owner system. Agents share a Linux user, and a provider can receive files the agent reads. Start with a disposable project and **Read only** access. Review the [security model](docs/threat-model.md) and [host setup warnings](docs/getting-started.md#read-this-before-you-change-the-host) before installing.
