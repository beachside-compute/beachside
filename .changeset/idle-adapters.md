---
"@beachside/freestyle": minor
"@beachside/archil": minor
"@beachside/render": minor
"@beachside/daytona": minor
---

Freestyle, Archil, Render and Daytona take a per-create `lifecycle.idleSeconds` and declare idle sleep in `capabilities().idle`. Freestyle and Archil wake on a preview request (`wakeOnRequest`), and Freestyle VMs can live without a deadline (`lifetimeSeconds: null`). Render and Daytona reject `wakeOnRequest` because a request does not wake their sleeping sandboxes.
