---
"beachside": patch
---

Preserve `reference.receipt` in `observedReference()`, `ObservedSandboxRecord`, and `ObservedSandboxRecordRead` so Cloud-backed sandboxes created through `CloudSync` retain their native creation correlation on reopen, inspect, suspend, resume, and remove.
