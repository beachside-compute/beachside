---
"beachside": minor
"@beachside/cli": minor
---

Report bounded operation summaries to Beachside Cloud by default when connected:

- Record one bounded `OperationSummary` per completed public SDK operation (operation name, type, mode, provider label, region, vCPUs, memory, outcome, allowlisted error code, duration, phase durations, verified `sbx_` id, and setup cache status) and batch fire-and-forget to `POST /api/orgs/:org/operations` (flushing every 10s, at 100 queued, or on clean exit).
- Stamp bounded `beachside.sandbox.id`, `beachside.region`, `beachside.vcpus`, `beachside.memory_mib`, and `beachside.setup_cache` attributes onto active Beachside spans.
- Add `cloud.operations: false` and `BEACHSIDE_CLOUD_OPERATIONS=0` opt-out controls while keeping fleet reporting enabled, and keep summaries working alongside BYO OpenTelemetry tracer providers or `BEACHSIDE_TRACES=0`.
- Report signed-in CLI commands through the shared SDK path with `client.kind = "cli"` and a bounded exit flush.
