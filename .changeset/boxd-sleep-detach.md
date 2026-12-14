---
"@beachside/boxd": minor
---

boxd machines keep bot protection on by default, so crawlers no longer wake them or stop them sleeping; preview URLs are not affected, and `botProtection: "off"` restores the old behavior. `detach()` leaves a process running after your program exits on images that run systemd, including boxd's default, and rejects with `UNSUPPORTED` on images where boxd ends it.
