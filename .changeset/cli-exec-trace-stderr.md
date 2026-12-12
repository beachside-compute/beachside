---
"@beachside/cli": patch
---

Avoid appending `trace: <url>` to piped `stderr` on remote-passthrough commands (`exec`, `sh`, `run`) so the remote command's `stderr` stream stays byte-for-byte intact.
