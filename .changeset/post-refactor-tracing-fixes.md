---
"beachside": patch
"@beachside/cli": patch
---

Fix injected tracer opt-out checks (`cloud.trace: false`, `BEACHSIDE_TRACES=0`, `BEACHSIDE_CLOUD_REPORTING=0`), isolate per-trace tokens and `defaultSandboxId` across sequential and concurrent `BuiltInTracer.runSpan` calls, map permanent Cloud registration refusals to non-retryable `BeachsideError` codes, and pass `cloud: false` when `beachside adopt` reopens a sandbox.
