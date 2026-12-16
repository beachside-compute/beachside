# Recover a missed Sentry event

This is an offline experiment for the [Cloud inbox proposal](https://github.com/beachside-compute/cloud/issues/175). No hosted inbox exists in this example. All URLs, messages, identities, authorization decisions, remote API responses and clock advances are fixtures. The signed request verifier, SQLite queue, investigation and GitHub publication code are the same ones exercised by the application. The test harness supplies the results of isolated Node tests. Nothing sends network traffic.

## Run it

Use the entire example outside a parent workspace with Bun 1.4.4. No provider access, login or real secrets are needed.

```sh
bun install --frozen-lockfile --ignore-scripts
bun test
bun --no-env-file recovery.fixture.ts
```

The last command prints JSON. Look for one event ID across both the attempt history and local ledger. The clock starts when the source is accepted. The old destination is unreachable. At 45 simulated seconds the owner has paused delivery, proved a replacement and resumed. The replacement receives the event and opens a fixture draft. Both the receiver's acknowledgement and the mock GitHub POST response are lost. At 105 seconds a repeat delivery returns 202. At 120 seconds the owner explicitly replays the same event after disk loss. There must be one model call, one draft write and matching read-back. Cloud has no result callback here and still reports outcome unknown.

The scripted owner replay demonstrates recovery **after disk loss** on the replacement machine. Its key, URL and revision stay the same. Moving to another machine would require a new key and another verified revision. An operator diagnosing the earlier timeout can stop as soon as read-back confirms the existing draft. For a separate signed regression, run `bun --no-env-file recovery.fixture.ts --regression`. Each run creates a new single-event inbox. The `fixture` in `upstreams.fixture.ts` supplies a passing baseline for the regression. A single accepted receipt, `not-reproduced` in SQLite and zero GitHub writes point to an investigation problem. Don't replay it.

## Diagnose before replay

| Evidence                                                 | Decision                                                                                                                                                                                                        |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No source receipt                                        | Confirm installation, project, subscription, sender failure and retention. Do not invent an incident.                                                                                                           |
| Pending or exhausted with an unavailable destination     | Verify authorization, expiry, endpoint ownership and routing. Pause, reconcile any old publisher and redirect once. Resume pending work. Only an owner can replay an exhausted event.                           |
| Timeout or unconfirmed delivery                          | Check both ledgers, the exact Git branch and GitHub reviews or PRs before sending again. An old receiver could still be working.                                                                                |
| Accepted with no outcome                                 | Look up the same event in the app's private `--status` response. Check actual draft evidence. A 202 alone proves neither completion nor failure.                                                                |
| Local `not-reproduced`, `needs-review` or `tests-failed` | Investigate the application result. Replaying delivery cannot fix a missing reproduction.                                                                                                                       |
| Verified or existing                                     | Read GitHub independently. Match publisher, pinned repository, PR URL, base and head, incident marker and draft state. A closed or changed PR needs inspection. Never reopen, duplicate or merge automatically. |

For a local exercise import `pilot`, `machine`, `initial`, `replacement`, `owner` and `upstream` from `recovery.fixture.ts`. See `recover()` and `inbox.test.ts` for the in-process API. Check `cloud.inspect(owner)` before deciding on `cloud.replay(owner)`. A replay retains the event identity. The app's unique key prevents a second investigation with an intact ledger. After disk loss the deterministic branch and marker let the publisher find a previous fix. A branch without a verified PR is uncertain. A newly requested investigation requires separate authorization.

## Scope of the proof

`inbox.ts` supplies a verifier to the same `receiver` used with `sentry`. Bind one verifier to a deployment. Never select it by a request header. The prototype accepts a single [Standard Webhooks v1](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) HMAC using a 32-byte key per destination revision and a five-minute tolerance. A challenge uses a fresh random ID and a separate HMAC input for its response. Only the expected inbox, generation, URL and incident mapping are accepted. The direct start script still takes Sentry webhooks.

`pilot` is a one-event model with a simulated clock. The two exact allowed boxd routes are in memory. No DNS or HTTP client is invoked. Production would also need public address enforcement at connection time, redirects disabled, current membership checks against Cloud, secure key provisioning, persistent retry scheduling, audit and retention. The simulation does not prove any of those external systems, timing guarantees or real draft publication. Neither a signing secret nor a board token authorizes repository writes.
