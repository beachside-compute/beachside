---
"beachside": minor
"@beachside/adapter": minor
"@beachside/cli": patch
---

`detach()` on a process rejects with `UNSUPPORTED`, and changes nothing, where the provider would end the process once you disconnect. Adapters report this with `detachProblem`.
