---
"@beachside/archil": minor
---

Brokered secrets: `secret(value, { hosts })` becomes an egress allow rule with a header transform, so Archil's egress proxy sets the header and the sandbox only holds a placeholder. Needs a paid plan and `network: "internet"`.
