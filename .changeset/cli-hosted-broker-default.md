---
"@beachside/cli": patch
---

When signed in to Beachside Cloud (`beachside login`) with an active org and no self-hosted brokers configured, `--grant` and `beachside broker` automatically default to the org's hosted credential broker under the reserved name `cloud` using short-lived issuer JWTs. Existing self-hosted broker defaults are preserved, `beachside broker use cloud` switches between self-hosted and hosted brokers, and hosted broker administration commands point to the Beachside Cloud dashboard.
