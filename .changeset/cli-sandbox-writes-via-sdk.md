---
"beachside": minor
"@beachside/cli": patch
---

Support per-call `cloud` sync options (`false` or `{ fields }`) on `sandboxes.create` and `snapshots.restore`, preserve recovery references on unknown create outcomes, export Cloud tracking helpers on `beachside/reporting`, and delegate CLI Cloud sandbox lifecycle writes to the SDK's `CloudSync`.
