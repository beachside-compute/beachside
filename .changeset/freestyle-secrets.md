---
"@beachside/freestyle": minor
---

Brokered secrets: `secret(value, { hosts })` becomes an egress TLS rule created with the VM, so Freestyle's edge sets the header and the VM only holds a placeholder. Needs `network: "internet"`.
