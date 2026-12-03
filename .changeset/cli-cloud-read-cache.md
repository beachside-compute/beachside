---
"@beachside/cli": minor
---

Signed in to Beachside Cloud, the CLI keeps the last record it saw for each sandbox under `~/.config/beachside/cloud-cache` (per cloud address and org). `exec`, `sh`, `inspect`, `cp`, `push` and `cat` find the sandbox from a copy younger than 15 minutes without asking Beachside Cloud, and from an older copy when Beachside Cloud is unreachable, with a note. Every write still goes to Beachside Cloud, `ls` always asks it and drops copies of sandboxes it no longer has, `archive` drops the archived sandbox's copy and `logout` deletes the cache. When the provider says a cached sandbox is gone, the CLI drops the copy and says so.
