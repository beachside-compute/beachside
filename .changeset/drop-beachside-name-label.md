---
"beachside": minor
---

Remove the `labels["beachside.name"]` fallback for Beachside Cloud sandbox naming; pass the explicit `name` option on `sandboxes.create()`, `sandboxes.with()`, `fork()`, or `snapshot.restore()`, or omit it to auto-generate `sdk-<rand>`.
