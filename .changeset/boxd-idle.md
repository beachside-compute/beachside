---
"@beachside/boxd": minor
---

boxd sleeps idle machines with `lifecycle.idleSeconds` and wakes them on a preview request. `sleep: "standby"` keeps memory in RAM instead of hibernating, `idle.ignoreOutbound` lets only inbound connections keep a machine awake, and `create({ lifecycle: { lifetimeSeconds: null } })` keeps a machine until you destroy it.
