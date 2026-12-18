---
title: Agent Inbox
description: Connect your agent to GitHub, Sentry or a custom webhook to review pull requests, investigate errors or respond to other events.
---

Agent Inboxes let your agents react to webhook events. For example, an agent can review a pull request when someone opens it on GitHub, investigate a new Sentry issue or check the logs when a build fails.

Point the webhook at your inbox and connect your agent. Beachside Cloud verifies incoming requests and saves events so your agent can catch up after it's been offline. You don't need a sandbox provider.

## Connect a webhook source

Open **Inboxes** in [Beachside Cloud](https://cloud.beachsidecompute.com/). The free plan includes two inboxes. Owners can create and manage inboxes and inspect saved event data. Developers can see redacted history and usage. Viewers don't see Inboxes.

If you're an owner, choose **New inbox**, give it a name and pick a source. Save the secret in a secret store. Copy the intake URL from **Source** to the sender.

| Source      | What to configure                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Custom JSON | Sign requests with HMAC or choose bearer authentication. Keep the full JSON or select typed fields. Cloud discards unselected fields. |
| GitHub      | Use the numeric repository ID, a dedicated webhook secret and one event type such as `issues`, `pull_request` or `push`.              |
| Sentry      | Use the integration installation UUID, project ID and client secret. Verify the issue and environment in Sentry before acting.        |

To set up an inbox from the CLI, sign in as an owner or use an [inboxes:manage key](/docs/cloud/tokens/). For a first test, use a dedicated custom inbox. The following commands expect a fresh random secret in `SOURCE_KEY`. The test sends a real event, consumes one event credit and can trigger connected consumers.

```sh
beachside inbox create build-alerts --source custom --event-name build.failed --secret-env SOURCE_KEY --json
beachside inbox test build-alerts --secret-env SOURCE_KEY --json
beachside inbox inspect build-alerts --json
```

Check **History** for the receipt. For GitHub or Sentry, send a test from the provider. See [source signatures and field selection](/docs/cli/cloud/#create-an-inbox) for request formats. Replacing the source configuration can change the event name or schema. Preview with `--dry-run` and resubscribe affected clients.

## Choose how to receive events

In **Readers & delivery**, add a reader for each agent and save its token immediately. For MCP Events, use the displayed MCP endpoint, reader token as bearer credential, event name and subscription arguments. The arguments identify the inbox by UUID. Clients can discover the current name and delivery modes with `events/list`.

| Consumer                                   | Delivery method                                                                                                                                                                                                      |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An agent that checks periodically          | **Poll** with `events/poll`. Save the cursor between calls.                                                                                                                                                          |
| An agent that stays connected              | **Push** with `events/stream`. Read the server-sent events and reconnect with the last processed cursor.                                                                                                             |
| An MCP client with a public HTTPS callback | Allow Webhooks on its reader and call `events/subscribe` with webhook delivery. Renew before `refreshBefore` or request `ttlMs: null` and check that the server granted no expiry. End it with `events/unsubscribe`. |
| A script without MCP                       | [Claim a batch and acknowledge it](/docs/cli/cloud/#connect-an-agent-or-a-script) after saving the work. Each reader has its own checkpoint starting at grant time.                                                  |
| An existing HTTPS service                  | Choose **Add destination**. [Verify the signed challenge](/docs/cli/cloud/#deliver-to-an-https-receiver) with a separate signing secret. No MCP client is needed.                                                    |

A new MCP subscription with a null cursor starts at the current head. Save the initial cursor, then send another test. Persist each checkpoint after processing. Treat payloads as untrusted data and deduplicate actions by event ID.

For a working integration, follow the [Hermes connector](https://github.com/beachside-compute/beachside/tree/main/examples/inbox-hermes) or [Sentry fixer](https://github.com/beachside-compute/beachside/tree/main/examples/sentry-fixer#receive-through-a-managed-inbox). A coding agent can use the [Beachside CLI and recipe skills](/docs/agents/skills/).

## Find and recover a missed event

1. **No receipt.** Check the source URL, authentication and recent rejections. Look at monthly credits and storage under **Inboxes**. **Activity** shows trends and can lag behind individual receipts.
2. **Receipt but no work.** Open the receipt in **History** and inspect delivery attempts. A successful HTTPS response confirms receipt only. Check the receiver before replaying an uncertain delivery.
3. **Failed HTTPS delivery.** Fix the receiver, then replay the retained event to the affected destination. Replay uses a separate allowance and keeps the original event ID and expiry.
4. **Disconnected reader.** Resume MCP from the saved cursor. For scripts, an unacknowledged batch becomes available again after its 60-second lease. If history was truncated, reconcile missing events with the sender before accepting a gap.

```sh
beachside inbox inspect build-alerts --event "$EVENT_ID" --json
beachside inbox replay build-alerts --event "$EVENT_ID" --target "$TARGET_ID" --json
```

Pausing managed delivery leaves intake, retention expiry and independent readers running. Revoke readers and disconnect destinations separately. Removing the inbox deletes history. See [recovery and rotation](/docs/cli/cloud/#verify-and-recover) and the [inbox command reference](/docs/cli/reference/#inbox).
