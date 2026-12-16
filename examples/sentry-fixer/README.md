# Customer-owned Sentry fixer

This is an editable Bun application for one Sentry internal integration, one project and one GitHub repository. Its source, state and credentials belong to the customer. No Beachside Cloud account is needed.

## Delivery and restart behavior

Subscribe to [issue webhooks](https://docs.sentry.io/integrations/integration-platform/webhooks/issues/) on a Sentry [internal integration](https://docs.sentry.io/integrations/integration-platform/internal-integration/). It installs on creation for one organization. Use Issues read (`event:read`). Get the installation UUID from the installation record or a verified delivery. Never trust an arbitrary first caller. Keep the integration client secret separate from the event API token.

`POST /events` checks the [HMAC over the raw bytes](https://docs.sentry.io/integrations/integration-platform/webhooks/) before parsing. The listener rejects malformed signatures before reading the body, caps it at 256 KiB and cancels a stalled read after 500 ms. SQLite waits up to 250 ms for a busy ledger. Only signed error issues for this installation and project qualify. `created` maps to one job per issue. `unresolved` with `substatus=regressed` adds a distinct job keyed by the signed last-seen time. Assignment, escalation, manual reopen, resolution and archive are ignored. A changed last-seen timestamp can look like another regression. The environment must still be confirmed from an authorized event before investigation.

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
