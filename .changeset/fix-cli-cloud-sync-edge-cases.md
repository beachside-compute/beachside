---
"beachside": patch
"@beachside/cli": patch
---

Fix Cloud sandbox sync and tracing edge cases: keep authoritative Cloud state sync working when `state.kind: "cloud"` is paired with `BEACHSIDE_CLOUD_REPORTING=0`, `cloud.reporting: false`, or `--offline` (with tracing disabled), clean up ephemeral sandboxes in `beachside run` and `beachside init --try` on post-create `CLOUD_WRITE_FAILED`, respect `trace: false` config/profile defaults and `rm --no-trace` for guest trace env injection, and guard Cloud record cache drops on `created.record.cloudId`.
