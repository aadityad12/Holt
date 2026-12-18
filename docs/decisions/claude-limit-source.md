# Claude Code subscription limit sources

Checked on 2026-12-17 against the [Claude Code status line documentation](https://code.claude.com/docs/en/statusline).
The installed CLI here reports Claude Code `2.1.346`.

| Candidate                                        | Documentation                                                                                                                     | Requirements                                                                                                                                                                                                                 | Credential boundary                                                                                                                                  | Real-machine result                                                                                                                            |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Status line JSON on stdin                     | Documented. `rate_limits.five_hour` and `rate_limits.seven_day` provide `used_percentage` (0–100) and `resets_at` (Unix seconds). | A claude.ai Pro, Max, or Ultra session after its first API response. Either window can be absent, and Claude Code drops expired windows. The docs describe managed `statusLine` settings. Gateway spend fields are separate. | The status line command receives the readings through stdin. It can use Holt's existing session authentication without accessing the provider login. | The CLI version was checked locally. The three subscriber comparisons and managed-settings behavior were not tested on the deployed Holt host. |
| B. Interactive `/usage`                          | Interactive command for the subscriber.                                                                                           | An interactive Claude session.                                                                                                                                                                                               | The owner can read the values in the CLI. Automating reads would require scraping terminal output.                                                   | No automated test run. Rejected because terminal output can change between releases.                                                           |
| C. Provider endpoint that requires the CLI login | No supported endpoint identified for Holt.                                                                                        | Access to the owner's provider login token.                                                                                                                                                                                  | Would move model credentials outside the `agent` boundary.                                                                                           | No calls made. Rejected on credential grounds.                                                                                                 |
| D. Manual snapshot                               | Owner entry in Holt.                                                                                                              | A reading from the provider and its observation time. The owner can also enter the reset time.                                                                                                                               | Only the reading and times enter Holt.                                                                                                               | No deployed host test. Covered with fictional owner entries in the test suite.                                                                 |

Holt uses rolling 5-hour and 7-day Claude usage totals and shows “no percentage available”
until the owner enters a manual reading. Automated Claude status line ingestion requires the
real-account check below. Provisioning and the agent event allowlist stay unchanged in this release.

## Checks on the deployed host

1. As `agent`, configure a temporary status line script to capture only `rate_limits`.
   After the first response, take three readings at different times and compare each window
   with `/usage`. Record both values and reset times here. All three must agree within one
   percentage point and show the same reset times. Test the setting through managed settings as
   well, then remove the temporary script and its output.
2. Use Codex on the laptop, then make another request on the mini PC. Record whether its next
   snapshot shows the laptop usage. Check the percentage step size, values above 100, credits
   shape, and reset behavior against the real account. These checks are pending.
3. After a full window of real use, compare the final plotted reading and reset time with the
   provider. This check is pending.
