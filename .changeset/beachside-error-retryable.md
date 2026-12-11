---
"beachside": minor
"@beachside/cli": patch
---

- `beachside`: add own `readonly retryable: boolean` property to `BeachsideError`, derived from `effect === "none"`, `outcome?.status !== "partial"`, and transient codes (`UNAVAILABLE`, `RATE_LIMIT`, `TIMEOUT`, `CAPACITY`).
- `@beachside/cli`: delegate `BeachsideError` retryability in `describeError()` to `cause.retryable` (so pre-effect `TIMEOUT` failures now report `retryable: true` and exit 7) and update exit code 7 documentation.
