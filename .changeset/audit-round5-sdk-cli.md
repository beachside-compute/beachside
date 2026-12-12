---
"beachside": patch
"@beachside/cli": patch
---

Fix SDK and CLI tracing and Cloud sync edge cases:

- Ensure `BuiltInTracer.flush()` awaits chained batches started while an earlier batch is in-flight.
- Allow an explicitly injected `cloud.tracer` to control spans under `BEACHSIDE_TRACES=0` (so `beachside ... --trace` exports SDK child spans under the CLI root span).
- Retry `/fleet` lookup and fail closed (`UNAVAILABLE`, `effect: "none"`) before mutating a reopened sandbox when an earlier `/fleet` lookup failed transiently, while honoring explicit `cloud: false` opt-out and confirmed external sandboxes.
- Avoid latching `BuiltInTracer` org-tracing enabled permanently on transient `isOrgTracingEnabled()` failures.
- Keep `CLOUD_WRITE_FAILED` `error.reference` certified and recoverable via `client.recover()` and `diagnosticContext()`.
- Reconcile CAS `PUT` (`If-Match`) `CONFLICT` responses after a retry when the prior attempt already committed the intended record.
- Short-circuit CLI tracing off under `--offline` and report `off (offline)`.
