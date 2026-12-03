---
"@beachside/cli": patch
"beachside": patch
---

Signed in to Beachside Cloud, the CLI reports the sandboxes it creates and removes to the current org's fleet: name, status, provider, labels, image and the provider's reference, never keys or commands. Turn them off with `cloud.reporting: false` or `BEACHSIDE_CLOUD_REPORTING=0`. The reporting client and its HTTP contract are in `beachside/reporting`.
