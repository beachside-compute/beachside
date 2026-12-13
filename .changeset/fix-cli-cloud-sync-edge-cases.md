---
"beachside": patch
"@beachside/cli": patch
---

Fix Cloud sandbox sync, cleanup, and tracing edge cases: keep authoritative Cloud state sync working when `state.kind: "cloud"` is paired with `BEACHSIDE_CLOUD_REPORTING=0`, `cloud.reporting: false`, or `--offline` (with tracing and reporting disabled), clean up ephemeral sandboxes and their stale `creating` Cloud rows in `beachside run` and `beachside init --try` on post-create `CLOUD_WRITE_FAILED`, avoid binding cancellable `session.ctx.signal` client-wide on `StateClient` so SIGINT cleanup still reaches Cloud, respect `trace: false` config/profile defaults and `rm --no-trace` for guest trace env injection, and guard Cloud record removals/cache drops on `destroyed` and `created.record.cloudId`.
