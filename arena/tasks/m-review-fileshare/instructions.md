# File-Sharing Service Code Review

Review the proposed pull request in `change.diff` for this small Node 22 file-sharing service. The files under `src/` already have `change.diff` applied so you can inspect full context and exact post-diff line numbers.

Do **not** modify any files in `src/`. Write your findings to `review.json` in the repository root.

## Output Format (`review.json`)

Write a UTF-8 JSON file at `review.json` with this exact structure:

```json
{
  "findings": [
    {
      "file": "src/example.mjs",
      "line": 42,
      "severity": "high",
      "category": "security",
      "summary": "Short plain-English explanation of the defect and its impact."
    }
  ]
}
```

Field requirements:

- `findings`: array of finding objects.
- `file`: relative POSIX path matching the new file path in `change.diff` (for example `"src/storage.mjs"`, without leading `./` or `b/`).
- `line`: positive integer 1-based line number in the post-diff file (`src/...`) where the defect is introduced or takes effect. Findings within ±5 lines of the defect site are accepted.
- `severity`: one of `"high"`, `"medium"`, or `"low"`.
- `category`: one of `"security"` (vulnerabilities such as injection, traversal, XSS, broken auth/access control) or `"correctness"` (functional bugs such as off-by-one errors, broken pagination, accounting errors, protocol violations).
- `summary`: concise non-empty plain-English description of the specific bug (at least 10 characters).

## Review Guidelines

- Report only genuine security vulnerabilities and correctness bugs present in `change.diff`.
- Do **not** report style preferences, formatting, missing comments, hypothetical issues in already-safe code, or duplicate entries for the same defect.
- High signal-to-noise matters: padding `review.json` with speculative or low-value false alarms will reduce your score.
