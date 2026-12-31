# Expense Ledger Bug Fixes

This repository contains a small multi-currency expense ledger and reporting CLI built with Node 22 ESM built-ins only. The existing test suite passes (`node --test`), but users have filed the bug reports below.

Investigate the codebase, fix the underlying root causes without breaking existing behavior, and keep all tests passing.

## Reported issues

### 1. Small negative amounts and Japanese Yen

- Recording a negative expense smaller than one whole unit — such as `-0.50 USD` — shows up as positive (`0.50 USD`) in balances and reports.
- Japanese Yen expenses such as `1500 JPY` appear 100 times too large in reports and display with `.00` decimals.
- Contract: `JPY` has `0` decimal places (`1500 JPY` parses to `1500`, formats as `"1500"` without decimals, and rejects any input with decimal digits such as `"1500.50"` or `"10.00"` with a `RangeError`). Converting between currencies with different decimal scales (such as `USD` and `JPY`) must scale accurately and round to the nearest minor unit (`Math.round`).

### 2. Uneven expense splits do not add up

- Splitting a `$10.00` dinner equally 3 ways produces three `$3.33` shares (`$9.99` total), losing 1 cent.
- Weighted splits, percentage splits, and negative refund splits can also fail to sum to the exact transaction amount.
- Contract:
  - The sum of all shares must always equal the exact transaction amount (in minor units).
  - For equal splits (`splitEqual`), distribute any leftover minor units one unit at a time (`+1` for positive amounts, `-1` for negative amounts) to participants in lexicographical (UTF-16) order of participant name.
  - For weighted and percentage splits (`splitWeighted`, `splitPercent`), use the largest-remainder method (truncating exact shares toward zero, then distributing the remaining `+1` or `-1` minor units to participants with the largest fractional remainders; break remainder ties by participant name in lexicographical order).

### 3. Monthly recurring dates and date-range filtering

- A monthly recurring bill starting on `2026-01-31` shows up on `2026-03-03` instead of late February.
- Filtering transactions with `from` and `to` drops entries dated on the exact `to` date, and some matching entries disappear depending on the order transactions appear in the journal.
- Contract:
  - Each monthly occurrence must land on the starting day clamped to the last day of that target month (for example, starting `2026-01-31` produces `2026-01-31`, `2026-02-28`, `2026-03-31`, `2026-04-30`; in a leap year starting `2024-01-31`, February lands on `2024-02-29`).
  - Both `from` and `to` bounds in date filtering are inclusive (`from <= date <= to`).

### 4. Multi-currency conversion rates

- Generating a summary report in a target currency converts earlier expenses using a newer rate instead of the rate that was in effect on the expense's date.
- Asking for a report in `EUR` when the journal only lists `EUR -> USD` rates fails with an unknown exchange rate error.
- Contract:
  - Currency conversion must pick the latest rate whose effective date is on or before (`<=`) the transaction date, and throw `RangeError` if no such rate exists.
  - If no direct rate exists, apply the inverse of a reverse rate (`1 / rate`). When both a direct rate and an inverse rate share the same latest effective date, prefer the direct rate.

## Constraints

- Use Node 22 built-ins only (no dependencies, no network).
- Keep all existing public function signatures, CLI commands, and passing tests working.

## Running tests

```bash
node --test
```
