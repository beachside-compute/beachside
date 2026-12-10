---
"@beachside/cli": minor
---

Env-set `ref` values take `for` (a preset) or `hosts`, so the provider brokers them: the sandbox gets a placeholder, and create fails before any effect if the provider cannot broker. Sandbox records list each env-set secret's delivery, and `beachside inspect` shows `plain`, `brokered by <provider>` or, for grants, `brokered by Beachside`. Setups that build a cache refuse brokered values.
