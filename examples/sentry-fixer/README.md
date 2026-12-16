# Customer-owned Sentry fixer

This is an editable Bun application for one Sentry internal integration, one project and one GitHub repository. Its source, state and credentials belong to the customer. No Beachside Cloud account is needed.

## Delivery and restart behavior

Subscribe to [issue webhooks](https://docs.sentry.io/integrations/integration-platform/webhooks/issues/) on a Sentry [internal integration](https://docs.sentry.io/integrations/integration-platform/internal-integration/). It installs on creation for one organization. Use Issues read (`event:read`). Get the installation UUID from the installation record or a verified delivery. Never trust an arbitrary first caller. Keep the integration client secret separate from the event API token.

`POST /events` checks the [HMAC over the raw bytes](https://docs.sentry.io/integrations/integration-platform/webhooks/) before parsing. The listener rejects malformed signatures before reading the body, caps it at 256 KiB and cancels a stalled read after 500 ms. SQLite waits up to 250 ms for a busy ledger. Only signed error issues for this installation and project qualify. `created` maps to one job per issue. `unresolved` with `substatus=regressed` adds a distinct job keyed by the signed last-seen time. Assignment, escalation, manual reopen, resolution and archive are ignored. A changed last-seen timestamp can look like another regression. The environment must still be confirmed from an authorized event before investigation.

A successful receipt commits the IDs, incident type and timestamp to local SQLite before acknowledging. No raw payload, stack, token or model output is persisted. Keep one listener per database. Jobs run one at a time. A restart drains queued work. It marks a stopped investigation interrupted and checks an interrupted publication by reading GitHub only. An unknown result requires inspection before another attempt. Never discard the database to force a retry.

Sentry expects a reply within one second. The [current upstream task](https://github.com/getsentry/sentry/blob/master/src/sentry/sentry_apps/tasks/sentry_apps.py#L720-L744) configures three retries at five-minute intervals for selected exceptions. Do not depend on redelivery. A slow wake, an expired machine or a changed address can lose a delivery. Monitor failed webhooks and reconcile Sentry directly.

## Run the local tests

Copy this directory outside any parent workspace. Use Bun 1.4.4.

```sh
bun install --frozen-lockfile --ignore-scripts
bun test
```
