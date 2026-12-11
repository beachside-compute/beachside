---
"@beachside/adapter": patch
"beachside": minor
"@beachside/cli": patch
---

Release the SDK, adapter, and CLI tracing and Cloud reporting updates together:

- `@beachside/adapter`: preserve adapter setup `lifecycle.lifetimeSeconds` and network allowlist metadata on bound adapters for trace TTL and restricted-network checks.
- `beachside`: default-on Cloud tracing when signed in, `client.flush()`, `cloud.trace`, `traceId` on `SandboxHandle` and `diagnosticContext()`, local `beachside login` session fallback, explicit GitHub Actions OIDC opt-in, sandbox-wide `OTEL_RESOURCE_ATTRIBUTES`, and `beachside/reporting` trace helpers.
- `@beachside/cli`: bump `beachside` dependency to include the new `beachside/reporting` tracing exports alongside the CLI tracing reliability and DX improvements.
