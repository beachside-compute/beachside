---
"@beachside/upstash-box": minor
---

Brokered secrets: `secret(value, { hosts })` becomes a per-box attach header, so Upstash's proxy sets the header and the box only holds a placeholder.
