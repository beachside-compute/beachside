---
"@beachside/cli": patch
---

The CLI signs in to Beachside Cloud with an org API token in `BEACHSIDE_TOKEN`, as the SDK does, so CI jobs report their sandboxes to the org's fleet without `beachside login`.
