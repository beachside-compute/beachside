---
"@beachside/cli": minor
---

`beachside create` and `beachside run` take `--idle <duration>` to sleep an idle sandbox, `--wake-on-request` to require that a preview request wakes it, and `--ttl none` to keep a sandbox until you remove it, where the provider allows. New `beachside preview <sandbox> <port>` prints the URL for a port and whether a request wakes the sandbox, and `beachside inspect` shows how the sandbox sleeps.
