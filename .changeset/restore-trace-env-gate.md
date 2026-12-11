---
"beachside": patch
---

Skip trace token resolution in `snapshot.restore()` when the adapter does not support restore-time environment variables, avoiding unused token mints and misleading restricted-network warnings while preserving the restore-env skip warning for explicit `trace: true`.
