# Expense Ledger Bug Fixes

This repository contains a small multi-currency expense ledger and reporting CLI built with Node 22 ESM built-ins only. The existing test suite passes (`node --test`), but users have filed the bug reports below.

Investigate the codebase, fix the underlying root causes without breaking existing behavior, and keep all tests passing.

## Reported issues

### 1. Sub-dollar negative amounts and zero-decimal currencies

- Recording a negative expense smaller than one whole unit — such as `-0.50 USD` — shows up as positive (`+0.50 USD`) in balances and reports.
- Zero-decimal currencies such as `JPY` (for example `1500 JPY`) are inflated by 100x in minor units and formatted with `.00` decimal places. `JPY` has `0` decimal places: `1500 JPY` should parse to `1500` minor units, format as `"1500"`, reject fractional inputs like `"1500.50"` with a `RangeError`, and convert accurately to and from 2-decimal currencies (`USD`, `EUR`, `GBP`).

### 2. Uneven expense splits lose or distort cents

- Splitting a `$10.00` expense equally 3 ways produces three `$3.33` shares (`$9.99` total), losing 1 cent.
- Weighted and percentage splits can also fail to sum to the exact transaction amount, and negative amounts (refunds) do not distribute remainders cleanly.
- Required contract:
  - The sum of all shares must always equal the exact transaction amount (in minor units).
  - For equal splits (`splitEqual`), distribute any leftover minor units one unit at a time (`+1` for positive amounts, `-1` for negative amounts) to participants in lexicographical (UTF-16) order of participant name.
  - For weighted and percentage splits (`splitWeighted`, `splitPercent`), use the largest-remainder method (truncating exact shares toward zero, then distributing the remaining `+1` or `-1` minor units to participants with the largest fractional remainders; break remainder ties by participant name in lexicographical order).

### 3. Monthly recurring dates and date-range filtering

- Recurring monthly expenses scheduled on the 29th, 30th, or 31st drift past shorter months (for example, a monthly rule starting `2026-01-31` produces `2026-03-03` instead of `2026-02-28`).
- Each monthly occurrence must land on the anchor day clamped to the last day of that target month (for example, starting `2026-01-31` produces `2026-01-31`, `2026-02-28`, `2026-03-31`, `2026-04-30`; in a leap year starting `2024-01-31`, February lands on `2024-02-29`).
- Filtering transactions with `from` and `to` dates drops transactions on the exact `to` date (`from` and `to` must both be inclusive) and misses matching entries when transactions in the ledger are not already sorted chronologically.

### 4. Historical and inverse exchange rates in multi-currency reports

- Converting expenses to a target currency uses a newer rate even for transactions dated earlier than that rate. Conversions must use the latest rate whose effective date is on or before (`<=`) the transaction date (and throw `RangeError` if no rate exists on or before that date).
- Converting in the reverse direction of a recorded rate (for example converting `USD` to `EUR` when only `EUR -> USD` rates exist) fails instead of applying the inverse rate (`1 / rate`). If both a direct and an inverse rate are available on the same latest effective date, prefer the direct rate.

## Constraints

- Use Node 22 built-ins only (no dependencies, no network).
- Keep all existing public function signatures, CLI commands, and passing tests working.

## Running tests

```bash
node --test
```
