---
"beachside": minor
"@beachside/cli": patch
---

Unify SDK and CLI tracing, trace policy, and Beachside Cloud client injection:

- `beachside`: decouple Cloud state sync from Cloud tracing via `cloud.sync` (default `true`), allow callers to inject a resolved `StateClient` (`cloud.client`), a process-level `BuiltInTracer` (`cloud.tracer`), pre-resolved org trace defaults (`cloud.orgTraceDefault`), known sandbox metadata (`cloud.knownSandboxes` and `sandboxes.get(ref, { cloud })`), and `cloud.autoGuestTrace`; read top-level `trace` in `beachside.json` during CLI session fallback.
- `beachside/reporting`: export the single authoritative trace-policy/env/status module (`resolveTracePolicy`, `disableTraceEnv`, `applyGuestTraceEnv`, `formatTraceStatus`, `formatTraceUrl`, `parseTraceEnvValue`, `cloudReportingDisabledReason`) and `BuiltInTracer` (`runSpan`, `stampSandboxId`, `setToken`, `requireParentSpan`), replacing the hidden `AsyncLocalStorage` root-span side-channel helpers.
- `@beachside/cli`: replace the parallel CLI tracing engine and `AsyncLocalStorage` side channel with thin session wiring over `beachside/reporting`, injecting the CLI's resolved `StateClient`, process-level `BuiltInTracer`, and known sandbox `cloudId`s into `Beachside.connect()` and `sandboxes.get()` while passing explicit `cloud: false` when local filesystem state is active.
