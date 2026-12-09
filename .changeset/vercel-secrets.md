---
"@beachside/vercel": minor
---

Brokered secrets: `secret(value, { hosts })` becomes a firewall credentials-brokering rule on an open policy, so Vercel sets the header and the sandbox only holds a placeholder. Needs `network: "internet"`.
