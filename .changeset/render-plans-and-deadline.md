---
"@beachside/render": minor
---

Add Render's `16c-32g`, `32c-64g` and `32c-128g` plans to `resources`, and stop reporting a stale deadline after a suspend. Render restarts the runtime timeout on resume without reporting the new deadline, so `inspect().expires` is now `unknown` once a sandbox has been suspended.
