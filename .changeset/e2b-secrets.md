---
"@beachside/e2b": minor
---

Brokered secrets: `secret(value, { hosts })` becomes a write-only E2B secret referenced from the sandbox's network rules, so E2B's egress proxy sets the header and the sandbox only holds a placeholder. Destroy deletes them; creates sweep secrets left by expired sandboxes.
