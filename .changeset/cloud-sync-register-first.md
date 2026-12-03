---
"@beachside/cli": minor
"beachside": minor
---

Beachside Cloud sync registers each sandbox before the provider sees it. Signed in with an org, `beachside create` and `run` register first and fail with one line, before anything is created, when Beachside Cloud cannot be reached or refuses; they confirm the sandbox as running (or failed) afterwards. `rm` destroys at the provider first and then deletes the record. Every call goes through one retry policy (3 attempts, 4 s each, 15 s overall; only connection failures, timeouts, 429 and 5xx are retried), printing one line per retry. An update that cannot be delivered is kept as pending on disk, per org, with a warning that names what is out of step; `create`, `rm`, `ls` and `whoami` resend it, and the new `beachside sync [name]` resends it now. `ls` marks pending sandboxes, and `beachside archive <name|sbx_id>` archives a fleet row without touching the provider.

In the SDK, `Beachside.connect` turns on the same register-first create, fork and restore, confirm, and delete-after-destroy when an org API token is set (`BEACHSIDE_TOKEN` or `cloud.token`), with `cloud: { retries, timeoutMs, onRetry, onPending }`; `cloud: false` or `BEACHSIDE_CLOUD_REPORTING=0` turns it off. `beachside/reporting` gains the retry policy, the `failed` status and the fleet, seen, archive and token calls, and drops the fire-and-forget `SandboxReporter`, which nothing outside the CLI used. `StateClient` takes `retry` in place of `timeoutMs`, and `findOrg` as an alternative to `org`.
