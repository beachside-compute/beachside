# Customer-owned Sentry fixer

This is an editable Bun application for one Sentry internal integration, one project and one GitHub repository. Its source, state and credentials belong to the customer. Direct delivery works without a Beachside Cloud account. [Managed delivery](#receive-through-a-managed-inbox) adds a stable intake URL and retained events when the receiving machine is replaced.

To study a receiver outage and endpoint replacement locally, see the optional [recovery exercise](RECOVERY.md). The direct listener does not depend on it.

## Delivery and restart behavior

Subscribe to [issue webhooks](https://docs.sentry.io/integrations/integration-platform/webhooks/issues/) on a Sentry [internal integration](https://docs.sentry.io/integrations/integration-platform/internal-integration/). It installs on creation for one organization. Use Issues read (`event:read`). Get the installation UUID from the installation record or a verified delivery. Never trust an arbitrary first caller. Keep the integration client secret separate from the event API token.

In direct mode, `POST /events` checks the [HMAC over the raw bytes](https://docs.sentry.io/integrations/integration-platform/webhooks/) before parsing. The listener rejects malformed signatures before reading the body, caps it at 256 KiB and cancels a stalled read after 500 ms. SQLite waits up to 250 ms for a busy ledger. Only signed error issues for this installation and project qualify. `created` maps to one job per issue. `unresolved` with `substatus=regressed` adds a distinct job keyed by the signed last-seen time. Assignment, escalation, manual reopen, resolution and archive are ignored. A changed last-seen timestamp can look like another regression. The environment must still be confirmed from an authorized event before investigation.

A successful receipt commits the IDs, incident type and timestamp to local SQLite before acknowledging. No raw payload, stack, token or model output is persisted. Keep one listener per database. Jobs run one at a time. A restart drains queued work. It marks a stopped investigation interrupted and checks an interrupted publication by reading GitHub only. An unknown result requires inspection before another attempt. Never discard the database to force a retry.

Sentry expects a reply within one second. The [current upstream task](https://github.com/getsentry/sentry/blob/master/src/sentry/sentry_apps/tasks/sentry_apps.py#L720-L744) configures three retries at five-minute intervals for selected exceptions. Do not depend on redelivery. A slow wake, an expired machine or a changed address can lose a delivery. Monitor failed webhooks and reconcile Sentry directly.

## Which projects fit

Adapt `investigate.ts`, `github.ts` and `isolate.ts` in Git for the approved target. This first example supports small, dependency-free Node projects with `src/` and `test/`, ordinary `.js` or `.mjs` files, `*.test.js` or `*.test.mjs` tests and an optional root package.json. It checks out these files from a single default-branch tree via GitHub's API, verifies Git blob digests, and skips symlinks, executable files, unexpected layouts, truncated trees, over 24 files or more than 96 KiB. Use a simple default branch name such as `main`. Projects requiring an install, external fixtures or a build need a different project-specific harness.

The listener looks up the [oldest or latest event](https://docs.sentry.io/api/events/retrieve-an-issue-event/) for the production environment. It checks project and issue IDs, environment tag, time within one second of the reported occurrence and an exception type and filename matching a source file. If a different event has become the latest, this can deliberately leave a regression unconfirmed. It sends the approved source files and exception type, function and file to the configured OpenRouter model. Obtain permission for this disclosure and keep secrets out of source. Messages, request data, stack frames and user information stay out of the model request.

The model may decline or propose a single replacement in that file and one new test. The listener creates fresh temporary directories for the baseline and proposed tree. It runs the regression alone against the baseline, then the new test and existing suite against the fix. Only a baseline assertion failure followed by a passing suite qualifies. For a crash, use `assert.doesNotThrow` before checking the result. Malformed or truncated proposals go to `needs-review`. Review the actual patch and test yourself. An untrusted program can fake test output.

`testProject` starts Node under bubblewrap in separate network, mount and process namespaces with a cleared environment, read-only code and tools, capped temporary storage, a process limit and timeouts. The Linux `--nproc=64` limit counts all threads for the same user, including the listener's. A failed isolation wrapper or missing test runner records `failed`. Never run a fallback directly on the listener. The isolated process shares its kernel with the listener. Use a separate disposable VM for higher-risk projects. Check the repository's existing push and PR workflows before enabling this recipe. They must also treat proposed code as untrusted and avoid exposing secrets.

The publisher checks the pinned repo ID and unchanged base, looks for an earlier fix and creates one deterministic branch per incident. It will not force-push. It verifies the [draft pull request](https://docs.github.com/en/rest/pulls/pulls) against the expected account, repo, marker, head SHA and base. It never merges, deploys or modifies Sentry. A lost acknowledgement triggers a read. If the branch already exists without a confirmed PR, stop and inspect GitHub. An operator can see interrupted work in the SQLite ledger.

## Run the local tests

Copy this directory outside any parent workspace. Use Bun 1.4.4.

```sh
bun install --frozen-lockfile --ignore-scripts
bun test
```

On a fresh Ubuntu 24.04 machine with bubblewrap, Node, util-linux and coreutils installed, run `bun --no-env-file check-isolation.ts` as the intended unprivileged listener user before provisioning secrets. It checks namespace and environment separation and reproduces a synthetic regression through the real test harness.

## Install on boxd

Work from a reviewed copy of this directory and a clean operator shell with the Beachside CLI. Keep the files and any local adaptations in Git. Check for an existing deployment first. Use the customer's `BOXD_API_KEY` and `BOXD_ORG` on the operator machine only. Review any active profile, default setup and org overrides. There is no login step.

```sh
beachside doctor --provider boxd --offline --json
```

Check `data.credentials.status=ok`, `data.create.status=supported`, `data.capabilities.idle.wakeOnRequest=true` and `data.capabilities.lifetime`. Confirm public HTTP previews on port 3000 and internet egress for the selected image and account. Doctor may have no ingress field. Verify the [provider settings](https://beachside.run/docs/providers/boxd/) before spending money and check the actual machine afterward. Stop on missing credentials, unsupported settings, unsuitable code, or missing consent for model processing, public ingress or GitHub writes.

Agree on a fresh name, region, budget and lifetime. This bounded trial expires in 20 minutes, including time asleep. For ongoing use explicitly approve `--ttl none` and check that `lifetime.unlimited` is true. The normal boxd default of 900 seconds is unsuitable. No code inside a sleeping machine renews its lifetime.

```sh
name=sentry-trial
beachside create --provider boxd --name "$name" --network internet --ttl 20m \
  --idle 5m --wake-on-request --no-default-setup --no-cache --no-trace --json
beachside inspect "$name" --no-trace --json
```

Confirm the returned identity, `data.info.idleStop.value` (300 seconds, suspend, wakesOnRequest and actual activity sources), `expires` and `resources`. Stop on uncertainty. CPU-only activity can go to sleep. One investigation has a three-minute budget, shorter than this idle timer. A backlog can still be suspended. An incoming request or an operator can wake it.

On a fresh default Ubuntu 24.04 boxd machine, prepare the unprivileged `boxd` account before supplying any secrets. Inspect `prepare.sh` first. It installs Ubuntu packages with sudo, including npm if missing, and verifies the system Node test flags. It installs pinned Bun for the user, runs offline fixtures and checks actual isolation. Run this from the copied directory, using an empty staging directory outside the checkout.

```sh
work=/home/boxd/fixer
(
  stage=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$stage"' EXIT
  cp delivery.ts delivery.test.ts inbox.ts inbox.test.ts recovery.fixture.ts queue.ts github.ts investigate.ts investigate.test.ts \
    isolate.ts check-isolation.ts main.ts main.test.ts upstreams.fixture.ts prepare.sh start.sh package.json bun.lock "$stage/" || exit 1
  beachside exec "$name" --no-trace -- test ! -e "$work" || exit 1
  beachside cp -r "$stage" "$name:$work" --no-trace
) || exit 1
beachside exec "$name" --cwd "$work" --timeout 5m --no-trace -- sh prepare.sh || exit 1
beachside preview "$name" 3000 --no-trace --json
```

If the path already exists, inspect its contents and the outcome of earlier steps. Never overwrite a live install. For a verified complete copy interrupted during setup, rerun `prepare.sh` there before sending secrets. Check `data.access=public` and use that exact HTTPS `data.url`. Sentry cannot send a provider access token. Anyone can wake a public URL and incur costs. TLS routing can take time. Never copy `.env`, use sandbox-wide environment, upload the project, or snapshot the running listener.

## Credentials and launch

These commands launch the direct receiver. For managed delivery, use the same source mapping, provider and work permissions and follow the [inbox setup](#receive-through-a-managed-inbox) below before starting the listener.

Have an authorized human configure a dedicated test integration and select a single repository. Leave delivery paused until the endpoint is ready.

- Set `SENTRY_ORG`, `SENTRY_PROJECT_ID`, `SENTRY_INSTALLATION`, `SENTRY_CLIENT_SECRET` and `SENTRY_READ_TOKEN`. The default API host is `sentry.io`. Pass `--env SENTRY_HOST` for `us.sentry.io` or `de.sentry.io`. [Internal integration tokens](https://docs.sentry.io/integrations/integration-platform/internal-integration/) are org-wide within their permissions and don't expire automatically. Use a dedicated test org if that scope is too broad.
- Set `GITHUB_REPOSITORY` to `OWNER/REPO`, `GITHUB_REPOSITORY_ID` to its numeric ID, and `GITHUB_LOGIN` to the actual publisher. Check `gh api repos/OWNER/REPO --jq '{name:.full_name,id,default_branch}'`. Use an expiring, single-repository `GITHUB_TOKEN` with contents and pull requests read/write and metadata read. Keep Actions and workflow write access off. Enforce branch protection for the publisher.
- Choose a JSON-capable `OPENROUTER_MODEL` and an approved, spend-limited `OPENROUTER_API_KEY`. Set budget alerts and check the selected model's data policy.

Provide these through the operator's secret manager as process environment. Pass only the variable names. Keep shell tracing off. A trusted machine administrator can inspect the listener's memory. boxd may persist memory during hibernation.

```sh
beachside exec "$name" --cwd "$work" --no-trace \
  --env SENTRY_ORG --env SENTRY_PROJECT_ID --env SENTRY_INSTALLATION \
  --env SENTRY_CLIENT_SECRET --env SENTRY_READ_TOKEN \
  --env GITHUB_REPOSITORY --env GITHUB_REPOSITORY_ID --env GITHUB_LOGIN --env GITHUB_TOKEN \
  --env OPENROUTER_MODEL --env OPENROUTER_API_KEY -- sh start.sh
```

Save the machine reference, listener PID and reviewed revision. The process runs after CLI disconnect with no privilege escalation, core dumps or output logs. The exclusive lock prevents a second listener in the same directory. Confirm a 204 on `GET /health` and 401 on an unsigned `POST /events`. Never follow redirects. Then configure the exact `/events` URL in Sentry. New or rotated credentials require a listener restart.

## Receive through a managed inbox

Use a Cloud deployment with managed inboxes and a matching Beachside CLI. An agent with an `inboxes:manage` key in `BEACHSIDE_TOKEN` or an owner can operate the inbox. The receiver runs without Cloud credentials. Keep the provider key, operator session, Sentry client secret and application credentials separate. A customer who grants Cloud access to a Sentry client secret should use a dedicated integration.

### 1. Create a paused inbox

In Cloud select **New inbox** and choose Sentry, or preview this command in the intended organization. This fixer requires the optional repository mapping. Check all three IDs. Pipe the Sentry integration's client secret from a secret manager when applying. The shell examples use 1Password references. Keep tracing off.

```sh
beachside inbox create production-errors --source sentry \
  --installation "$SENTRY_INSTALLATION" --project "$SENTRY_PROJECT_ID" \
  --repository-id "$GITHUB_REPOSITORY_ID" --dry-run --json

op read "$SENTRY_SECRET_REF" | beachside inbox create production-errors --source sentry \
  --installation "$SENTRY_INSTALLATION" --project "$SENTRY_PROJECT_ID" \
  --repository-id "$GITHUB_REPOSITORY_ID" --secret-stdin --json
beachside inbox pause production-errors --json
beachside inbox inspect production-errors --json
```

This example pauses delivery because the fixer uses a separate verification listener for initial setup. Other receivers can handle events immediately. Dry runs are optional. A timeout calls for inspection of the operation ID, audit trail and current configuration before any retry. Intake is active immediately. A new managed destination starts at the current head, so wait to enable Sentry until after connecting it.

### 2. Prove the receiver address

Set `CALLBACK_URL` to the public HTTPS preview URL plus `/events`. Keep the port if the provider includes one. Cloud posts directly to that URL and does not follow redirects. The receiver must answer a signed challenge at that exact address.

Generate a fresh Standard Webhooks signing secret for this receiver in the secret manager. Use `whsec_` followed by 32 random bytes encoded as standard base64. Supply that value as `BEACHSIDE_WEBHOOK_SECRET` on the receiver and use its reference as `WEBHOOK_SECRET_REF` on the operator machine. Do not share the key between routes. The subscription header selects a route. The signature authenticates the message ID, timestamp and exact body.

```sh
export BEACHSIDE_VERIFY_ONLY=1
beachside exec "$name" --cwd "$work" --no-trace \
  --env BEACHSIDE_VERIFY_ONLY --env BEACHSIDE_WEBHOOK_SECRET -- sh start.sh
unset BEACHSIDE_VERIFY_ONLY

beachside inbox connect production-errors --label fixer --url-env CALLBACK_URL --dry-run --json
op read "$WEBHOOK_SECRET_REF" | beachside inbox connect production-errors \
  --label fixer --url-env CALLBACK_URL --secret-stdin --json
```

This example starts a verification-only listener because its job worker requires the subscription ID that Cloud returns after verification. Other receivers can answer the challenge and process events in one process. Check the host, port and address fingerprint on the preview before applying. Save `data.target` from the confirmed connection as `BEACHSIDE_SUBSCRIPTION_ID`. Keep delivery paused, confirm the recorded verifier PID and stop that process with TERM. Wait for it to exit.

### 3. Start the worker and resume

Run the normal launch command above, replacing `--env SENTRY_CLIENT_SECRET` with `--env BEACHSIDE_WEBHOOK_SECRET --env BEACHSIDE_SUBSCRIPTION_ID`. Omit `BEACHSIDE_VERIFY_ONLY`. Supplying both authentication modes fails startup. The receiver checks its subscription, installation, project, repository and signed occurrence time. It still needs the Sentry read token to verify production independently.

```sh
beachside inbox resume production-errors --json
beachside inbox inspect production-errors --json
```

Check the listener's health and a rejected unsigned request before resuming. Configure Sentry's issue webhook with the stable Cloud `data.endpoint`. Test in an approved project. The receiver stores the first Cloud event and message IDs with the local job. Use the Sentry incident identity to reconcile duplicates even if two routes delivered the same occurrence.

### 4. Handle a receiver outage

Keep Sentry pointed at Cloud. Run `beachside inbox pause production-errors`, reconcile the former process and any GitHub work, then repeat steps 2 and 3 with a new receiver and signing key under the **same** `fixer` label. Intake, retention and independent MCP readers continue during a pause. The replacement receives unresolved work. Review pending and failed attempts before requesting any manual replay.

```sh
beachside inbox inspect production-errors --event "$EVENT_ID" --json
beachside exec "$name" --cwd "$work" --no-trace -- ./bun --no-env-file main.ts --notices
beachside inbox replay production-errors --event "$EVENT_ID" --target "$BEACHSIDE_SUBSCRIPTION_ID" --dry-run --json
```

The last command previews a replay. Apply only after [diagnosing the failure](RECOVERY.md#diagnose-before-replay). The most recent signed gap and termination are stored separately from jobs. Terminations retain their numeric error code. Remote error text and data stay out of the ledger. Older ledgers without notices return an empty list. Reconcile a gap against Sentry and the local ledger. Verify permissions and renew access after termination. Both can require operator action. Cloud verifies ownership when connecting or replacing a receiver and when recovering from suspension. There are no daily probes. The application still owns rotation of its Sentry, GitHub and model credentials. For removal, disconnect the destination and retire the sender before removing the inbox.

## Verify and operate

Startup reports invalid setting names before launching. If the listener exits immediately, check the reported lock, port or `jobs.sqlite` problem. Verify the recorded process before stopping anything. Leave the ledger and lock file in place.

A receipt returns 202 even for a duplicate. Read the last 50 jobs privately on the machine (this can wake it).

```sh
beachside exec "$name" --cwd "$work" --no-trace -- ./bun --no-env-file main.ts --status
```

`verified` means the draft was confirmed at publication. `existing` means an earlier PR was found. Check its current state independently via `gh pr view NUMBER --repo OWNER/REPO --json url,isDraft,state,author,headRefName,headRefOid,baseRefName`. Match the issue, branch and incident marker. For `access-denied` check expiration and scopes. For `unconfirmed-event` check the environment, frame and timestamps. For `needs-review`, `not-reproduced` or `tests-failed` investigate manually. For `failed`, `interrupted` or `unknown` reconcile GitHub branches, commits and PRs before deciding on further work. A duplicate doesn't rerun a completed or failed investigation.

**Separately authorized live test.** Obtain approval for a test Sentry org, one test repo with no sensitive data or privileged automation, provider spend, source disclosure and a draft PR. Pick a small reproducible bug with a deterministic assertion failure in that test project. Allow time for two idle windows. Close the CLI, observe suspend via inspect, then send one controlled error tagged `production` with an in-repo source path. Record the wake, HTTP latency, event identity and time to one verified draft. Redeliver the same signed occurrence. Check the ledger and GitHub for exactly one draft, then check for suspend again without polling the preview. Record human interventions and actual costs. A wake can exceed Sentry's timeout. Separate model and GitHub fixtures from real results.

**Recovery and updates.** Keep the default deployment single-process. After a crash there is no automatic restart. With no new traffic an external operator must wake the VM, check its identity and restart the app with fresh credentials. An HTTP wake alone cannot resurrect a dead process. For updates, pause the sender, drain work, confirm the recorded PID still belongs to this directory's listener and send it TERM. Wait for the process to exit before copying files. It stops accepting requests, finishes active work and closes SQLite. Preserve `jobs.sqlite` and any WAL files together. Test reviewed changes in a fresh directory without secrets. Move the stopped ledger only with an unchanged mapping and compatible schema. Start once, check health and reconcile missed issues before resuming. If the machine expires, the local ledger is lost. For direct delivery replace the machine, update Sentry once, reconcile GitHub and request redelivery of missed events where available. Direct delivery has no durable external inbox.

**Rotation and removal.** Revoke compromised access at the issuer immediately. For planned rotation replace each token before expiry, stop the old listener, relaunch and verify, then revoke the old value. Coordinate client-secret replacement with the sender. A future workload grant would need per-project reads, repository and model restrictions, renewal by an authenticated workload on wake and immediate revocation. Webhook signing never grants those rights. Keep org issuer keys outside the app.

To uninstall, disable the subscription, drain and inspect jobs, revoke dedicated tokens and client access, retain required records under the customer's policy and confirm the machine still belongs to this install. With permission to discard its disk, run `beachside rm "$name" --no-trace --json` and check `destroyed` and retained resources. On ambiguous results inspect first. Never delete shared credentials or auto-close PRs.

**Cost.** At [boxd list rates](https://boxd.sh/pricing), five minutes of fully active 1 vCPU and 4 GiB cost about €0.00725 plus disk and model usage. At 20 GiB written, hibernation costs about €0.0016 per hour. Check actual machine size, retention, activity and model billing.
