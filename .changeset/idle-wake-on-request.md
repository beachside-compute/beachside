---
"beachside": minor
"@beachside/adapter": minor
---

Add portable idle sleep: `create({ lifecycle: { idleSeconds, wakeOnRequest } })` sleeps a sandbox when idle and, where the adapter supports it, wakes it on a request to its preview URL. `lifecycle.lifetimeSeconds: null` creates a sandbox that never expires on adapters that allow it. Adapters declare `supports.idle` and `lifetime.unlimited`; `capabilities().idle` and `inspect().idleStop` report what keeps a sandbox awake and whether a request wakes it.
