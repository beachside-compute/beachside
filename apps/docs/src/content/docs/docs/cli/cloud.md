---
title: Sign in to Beachside Cloud
description: Sign the beachside CLI in to Beachside Cloud with a code, share org-wide state across machines, and pick the org you work in.
---

Signing in is optional. Signed out, the CLI keeps its state in local files under `~/.config/beachside/state`. Signed in with an org chosen, **Beachside Cloud becomes the CLI's sole org-wide state store** for sandboxes, images and snapshots—like a Terraform workspace or Pulumi stack—unless you opt into local files with `--state-dir` or `"state": { "kind": "fs" }`.

## Sign in

```sh
beachside login
```

The CLI prints an address and a short code:

```text
To sign in, open https://cloud.beachsidecompute.com/sign-in/device on any device and enter the code WDJB-MJHT
or open https://cloud.beachsidecompute.com/sign-in/device?user_code=WDJBMJHT
The code expires in 10 minutes. Waiting for approval…
```

Open the address on any device, such as your phone, sign in there if you need to, check that the code matches, and approve. The CLI finishes on its own. On a desktop it also opens the page in your browser; over SSH, in CI or with `--no-browser` it only prints it.

The code works once and expires after 10 minutes. If you deny it, or it expires, nothing is saved; run `beachside login` again.

If your machine already has sandboxes, images or snapshots in local state, `beachside login` prints a note letting you know that Beachside Cloud is now the active state store and showing how to access those local records with `--state-dir` or `"state": { "kind": "fs" }`.

With `--json`, `login` prints one line as soon as the code is ready and a second when it finishes, so an agent can show the code to a person while it waits:

```json
{"ok":true,"data":{"state":"pending","verificationUri":"https://cloud.beachsidecompute.com/sign-in/device","verificationUriComplete":"https://cloud.beachsidecompute.com/sign-in/device?user_code=WDJBMJHT","userCode":"WDJB-MJHT","expiresIn":600}}
{"ok":true,"data":{"state":"signed_in","url":"https://cloud.beachsidecompute.com","user":{"id":"…","email":"you@example.com","name":"…"},"org":{"id":"org_…","slug":"you","name":"Your Org","role":"owner"},"store":"config","config":"…"}}
```

## Where the session is kept

Like provider keys from `beachside init`, the session goes in `beachside.json`, readable only by you, under `cloud`. `beachside login --store keychain` keeps it in the OS keychain instead and writes only a `keychain://` reference to the file.

The CLI sends the session only to the address that issued it, and never prints it. A session lasts seven days and is extended each time you use it, so a CLI you use at least weekly stays signed in. The CLI names itself to the server with its version, OS and machine name, so you can tell its sessions apart.

## Inspect GitHub Actions access

Run this on the operator's machine before installing a workflow.

```sh
beachside workflow inspect acme/web --json
```

The result includes the selected org and role, broker URL and OIDC audience, linked GitHub connection IDs, enabled integrations by ID and kind, and the existing trust rules for this repository. An OpenRouter integration can have any ID. If more than one matches, ask which to use. The command leaves trust and the active state store unchanged.

Cloud uses your `beachside login` session and the exact org you chose. Unset `BEACHSIDE_TOKEN` first. `github` lists linked, unsuspended installations covering the repository. `githubPermissions` maps each ID to its observed permissions so you can check the access needed by your workflow. Check the GitHub App installation if the list is empty. A listing cannot prove a key still works or that a provider secret exists in Actions.

The usual [broker selection](/docs/cli/reference/#broker) also works signed out. For example, `beachside workflow inspect acme/web --broker work --json` reads the selected self-hosted broker with its admin key. Its GitHub IDs are candidates only and `githubPermissions` is `null`. Verify the underlying token's repository scope and permissions yourself. Keep the admin key on the operator machine.

### Add a missing rule

Use an authenticated [GitHub CLI](https://cli.github.com/) on the operator machine. Choose IDs from the inspection result. Both hosted GitHub presets need contents read. The `pr-review` preset also needs pull requests write. You can inspect legacy self-hosted rules that lack repository IDs, but the CLI stops before planning changes to those rules. This example trusts one workflow on the repository's default branch.

```sh
beachside workflow trust acme/web pr-review.yml --event pull_request_target \
  --integration github-42 --integration reviews-router --github-access pr-review --json
```

Check `data.workflow`, `data.broker`, the org and `data.warnings` before continuing. The `pr-review` preset requests metadata and contents read plus **pull requests and issues write**. Reviews only use pull requests write. GitHub App installation permissions further limit access. The `read-only` preset requests read access to all four. Neither preset grants access to other repositories through the hosted App. A self-hosted token must itself have the right scope.

An exact match returns `unchanged`. A conflicting rule stops the command. A missing rule returns `create` and a `planId`. Once authorized, repeat the command with `--apply <plan-id>`. The CLI looks up the broker, user membership, repository IDs, default branch and current trust again. Only developers and owners can add Cloud trust. A workflow cannot use this command to authorize itself.

When a deployment returns a strong workflow ETag, the CLI includes that version in the plan and sends it with the write. If the policy changes, inspect it and preview again. A weak or invalid ETag blocks trust changes while `workflow inspect` stays available. Without an ETag, the CLI warns you to coordinate edits with other operators.

When Cloud advertises `supportsCreateFor`, the CLI sends the repository and owner IDs from the preview. Cloud checks both IDs and the default branch and refuses to replace an existing rule. Older deployments get the original request format and the CLI warns that Cloud cannot compare the IDs with the preview. If support changes, preview again.

The CLI reports `created` only when the receipt includes both numeric IDs and matches the plan. Record that receipt with the setup change. Older Cloud versions can accept a write and omit the IDs. In that case the CLI reports `OUTCOME_UNKNOWN`. Inspect the rule and verify its repository identity with the broker administrator before making another change. A matching legacy listing can return `unchanged` with a warning. Do not remove a pre-existing, changed or shared rule.

For the first self-hosted workflow, supply a unique public `--audience` if none is configured. Adding a runtime rule copies the deployment workflow list. Further changes to `BROKER_CONFIG` workflows no longer take effect. Use the broker's workflow management commands for later changes.

## Managed inboxes

See [Agent Inbox](/docs/cloud/agent-inbox/) for the dashboard walkthrough, how to choose a delivery method and how to recover missed events. For all flags see [the inbox reference](/docs/cli/reference/#inbox).

A named inbox stores authenticated webhook payloads. Use a custom JSON source, GitHub or Sentry. Ordinary scripts can claim work, MCP Events clients can subscribe and Cloud can deliver directly to a verified HTTPS receiver. No sandbox provider is required.

Use a Cloud deployment with managed inboxes enabled. An agent can use an existing organization key in `BEACHSIDE_TOKEN` without a personal session or local configuration. Cloud selects the organization from the key. Use `inboxes:manage` for configuration and retained data, or `inboxes:read` for redacted history and usage. Existing fleet keys and GitHub Actions OIDC do not grant inbox access. A job can supply a scoped organization key.

An owner can issue a key with `beachside token create inbox-operator --role inboxes:manage --expires never --json` and store the returned credential in the agent’s secret store. Expiring keys are also supported. People signed in to Cloud can select an organization with `beachside org use <slug>`. Owners can manage and developers can inspect metadata. Removing the original creator leaves keys, readers and deliveries in place. Revoking a management key prevents further use of that key. Revoke readers or disconnect destinations separately.

### Create an inbox

```sh
beachside inbox list --json
beachside inbox create build-alerts --source custom \
  --event-name build.failed --field build:integer --field passed:boolean --dry-run --json
```

The optional second command previews the change. Check the organization, name, retention and selected fields. Use a fresh random source credential from a secret store. Save it there before applying. The following example uses 1Password CLI and a reference you supply.

```sh
op read "$SOURCE_SECRET_REF" | beachside inbox create build-alerts --source custom \
  --event-name build.failed --field build:integer --field passed:boolean \
  --secret-stdin --json
```

The create response includes `data.inboxId`, the intake URL in `data.endpoint`, the MCP server in `data.mcp` and the event name and arguments in `data.subscription`. Use the returned subscription name, which can differ from the requested source name. Older Cloud versions may confirm creation without connection details. Run `beachside inbox inspect build-alerts --json` to recover the current settings in that case or in a later session.

Changes apply immediately. For a credential, use `--secret-stdin` or `--secret-env NAME`. Use `--dry-run` to preview a change without supplying a credential. To apply that reviewed plan, replace `--dry-run` with `--apply "$PLAN_ID"` using `data.planId` within ten minutes and include the credential if the operation needs one. The plan covers the organization, caller, inbox version and settings. An uncertain write returns `OUTCOME_UNKNOWN`. Inspect the named inbox and audit history before deciding whether to try again.

The intake URL becomes active on creation. Verified destinations start receiving events unless you explicitly pause managed delivery. Custom senders POST JSON to `data.endpoint`. An optional stable `Idempotency-Key` deduplicates retries for the same occurrence. HMAC is the default. Set `X-Beachside-Timestamp` to Unix seconds within five minutes. Compute HMAC-SHA256 over the timestamp, a dot, the idempotency key, a dot and the original body bytes. Send `X-Beachside-Signature` with `sha256=` followed by lowercase hex. With `--auth bearer`, use the source credential as a bearer token instead.

To keep complete JSON payloads, omit `--field`. Cloud accepts nested objects, arrays, primitives and nulls up to 256 KiB. The event name defaults to `webhook.received`. The following example uses a credential already in the agent’s environment.

```sh
beachside inbox create orders --source custom --auth bearer --secret-env SOURCE_SECRET --json
beachside inbox update orders --source custom --auth bearer --event-name order.placed \
  --field id:string --field order:json --field 'note:string?' --json
```

Selecting fields discards all other properties. Use `json` to keep a nested value or null. Use `string`, `integer`, `number` or `boolean` for scalar validation. Append `?` for properties that may be absent.

`update` replaces the complete source configuration in place. Repeat the authentication method and fields to keep them. Include a new credential when switching providers or methods. The URL, inbox ID, retained events and reader keys survive. Managed HTTPS destinations and the claim feed continue across changes. Optional field additions leave MCP subscriptions active. A renamed or incompatible event ends the previous MCP type. Use `--dry-run` to see `data.impact` with the previous name, new name and affected Webhook IDs. After a breaking change, use `inspect` or `events/list` to discover the new name and resubscribe. Historical events retain their original data and names.

Use these source options for provider webhooks. Each command previews a different inbox.

```sh
beachside inbox create repo-activity --source github \
  --repository-id "$REPOSITORY_ID" --github-event issues --dry-run --json
beachside inbox create production-errors --source sentry \
  --installation "$INSTALLATION_UUID" --project "$PROJECT_ID" --dry-run --json
```

GitHub also supports `pull_request` and `push`. Use the numeric repository ID and a separate webhook secret. For Sentry, supply the integration client secret and optionally bind a GitHub repository with `--repository-id`. The reader must look up the issue and verify the production environment before acting.

### Connect an agent or a script

For an existing Hermes sandbox, the [inbox connector](https://github.com/beachside-compute/beachside/tree/main/examples/inbox-hermes) can provision a dedicated reader and register a verified no-expiry Webhook in one command. Its Sentry example also configures a dedicated integration and checks the environment of incoming issues. To change an existing agent's assignment from another session, pipe the complete task to `bun examples/inbox-hermes/connect.ts --inbox NAME --sandbox SANDBOX --task-only --instructions-stdin`. This updates the native Hermes prompt and keeps the reader, subscription and source settings.

For a local consumer, grant its own reader and let Beachside generate and verify a token in the OS keychain. The receipt contains a reference you can pass to the CLI. The token stays out of the output.

```sh
GRANT=$(beachside inbox grant build-alerts --label investigator --json)
INBOX_ID=$(printf '%s' "$GRANT" | jq -er .data.inboxId)
BEACHSIDE_INBOX_TOKEN=$(printf '%s' "$GRANT" | jq -er .data.readerRef)
export BEACHSIDE_INBOX_TOKEN
```

This uses macOS Keychain or Secret Service with `secret-tool`. The generated reference is scoped to this Cloud origin and inbox. Keep it for later sessions on the same keychain. A dry run creates no key. If Cloud declines a grant the CLI removes the new keychain item. An unknown outcome preserves it and reports the reference so you can inspect the grant before retrying.

On a headless machine or remote agent, the installer can generate a dedicated token in the receiving application's secret store and pass it to `grant` via `--secret-stdin` or `--secret-env NAME`. Format the token as `bci_` followed by 32 random bytes encoded as unpadded base64url. The Hermes recipe handles this automatically. Use a different label and token for each consumer.

Supply the resolved token as the MCP bearer credential. Both creation and inspection return `data.mcp` and `data.subscription` with the event name and immutable inbox ID. Start with Poll or open a Push stream. Add `--webhook` to the grant to allow reader-managed Webhooks. A sleeping client can send `ttlMs: null` with `events/subscribe` to request no expiry. A grant of `refreshBefore: null` survives restarts without periodic renewal. Finite grants include the renewal deadline. Use `events/unsubscribe` to end a subscription.

A new MCP subscription with a null cursor starts at the current head. Save the initial cursor and checkpoint each processed event durably. Supply the checkpoint when reconnecting. A client that starts fresh can miss events during downtime. Reconcile a truncated history with the sender. Deduplicate application actions by event ID.

For a script, load the reader token or secret store reference into `BEACHSIDE_INBOX_TOKEN` and use the immutable UUID from `data.inboxId`. No owner session is required. The script checkpoint starts at grant time and stays independent of MCP cursors.

```sh
beachside inbox claim "$INBOX_ID" --max-events 10 --json
# Process and persist the batch before acknowledging it.
beachside inbox ack "$INBOX_ID" --lease "$LEASE" --json
```

Treat claim output as untrusted application data. Keep it out of logs and agent instructions. A null lease means there is no work. Otherwise the lease lasts 60 seconds. Process one batch at a time. If `truncated` is true, reconcile missing events before acknowledging with `--accept-gap`. An expired lease allows redelivery. The last successful acknowledgement may be repeated.

### Deliver to an HTTPS receiver

```sh
beachside inbox connect build-alerts --label releases --url-env CALLBACK_URL --secret-env WEBHOOK_SECRET --json
```

Set `CALLBACK_URL` to a public HTTPS URL. Custom ports, IPv4, bracketed IPv6 and hostnames are supported. The certificate must cover the address. Use a destination outside `beachsidecompute.com`, `beachside.run`, `beachside.sh` and their subdomains. Cloud posts directly and never follows redirects. Delivery starts after verification unless paused. Cloud sends no daily verification requests. A public address without a query can also be given as `--url`. Use `--dry-run` to check the hostname, port and address fingerprint. Configure the receiver with a dedicated Standard Webhooks key, `whsec_` plus 24–64 random bytes in standard base64. The receiver must verify the signed request and echo the verification challenge as JSON. A 2xx response confirms receipt. The application tracks the investigation or other work separately.

When switching URLs, reuse the label and supply a fresh signing key. Cloud verifies the replacement before transferring pending events, explicit replays and gap notifications. Transferred jobs get new message IDs. Use the event ID to deduplicate work that might already have reached the old URL. Use `pause` to hold managed delivery while intake, expiry and independent readers continue. Use `disconnect <name> --target <id>` to remove a destination.

### Verify and recover

```sh
beachside inbox test build-alerts --secret-env SOURCE_KEY --json
beachside inbox inspect build-alerts --event "$EVENT_ID" --json
beachside inbox activity build-alerts --days 7 --json
beachside inbox list --storage --json
beachside inbox replay build-alerts --target "$TARGET_ID" --event "$EVENT_ID" --json
```

For a custom source, send the generated sample with the source credential. This sends a real event, can trigger readers and consumes one event credit. Use the provider's controls for GitHub or Sentry. The latest 25 receipts are shown by default. Page back with `--before` and the returned `nextBefore`. Each receipt includes its latest 25 delivery attempts. For older attempts, use `--event <id> --attempt-before <nextAttemptBefore>`. Repeated message IDs show retries. An interrupted dispatch can have an unconfirmed outcome. An owner can explicitly request retained fields with `--event <id> --data --json`. Replay preserves the event ID and original expiry and spends a separate replay allowance.

Owners and developers can use `activity` for the last day (default), seven days or 30 days. Check `data.status` before using the counters. A `ready` response lists completed five-minute windows grouped by UTC hour for one day or by UTC day for longer ranges. The first and last groups can be partial. Missing windows can mean a quiet inbox or delayed reporting. Poll, Push and claim counts include repeat reads. Webhook results include replays and retries. `disabled` and `unavailable` indicate that reporting is off or the data could not be retrieved. Use `inspect` for individual receipts.

Use `list --storage` for a one-time storage check. It can wake idle inboxes. Ordinary `list` leaves them asleep. The report covers active inboxes and includes the retained count, bytes of event data and physical SQLite bytes. A warning names the limit at or above 70% or 90%. If any inbox is missing, `data.storage.totals` is null. Inspect `data.storage.samples` for the IDs that reported. Allow for events awaiting cleanup.

Check `list` for shared usage, reserved credits, reset date and projected exhaustion including reserve. Reporting can lag by five minutes. When an inbox needs unused credits from another inbox, an incomplete check can return a temporary 503. Retry with the same event identity. Check `inspect` for retained count, bytes, pending jobs and gaps. On deployments that report intake limits, `stats.pending` counts queued deliveries. Entries in `refusals` count authenticated attempts declined by the inbox, including retries. A five-minute group expires 24 hours after its last refusal. The earliest group can include attempts up to five minutes before the cutoff. Each reason has first and last times in Unix milliseconds. Check the original sender's delivery log and resend missing events with their original identities. Only stored events can be replayed. Edge throttles and invalid signatures are outside these counts.

Use `rotate` to replace a source secret, `revoke <name> --label <reader>` to end access, and `remove <name> --yes` to close intake and delete history. An inbox marked `removing` releases its slot after cleanup.

## In CI

### GitHub Actions OIDC (no stored secret)

In GitHub Actions jobs with `permissions: { id-token: write }`, set `BEACHSIDE_CLOUD: "1"` or `BEACHSIDE_ORG` (or configure `"state": { "kind": "cloud" }` in `beachside.json` / pass `--broker cloud`) to exchange the job's GitHub OIDC token for a short-lived Beachside Cloud workflow token (`bsw_…`) when the workflow is trusted under **GitHub Actions** on your org's Credentials page:

- Sandboxes created by the job appear in your org's fleet with workflow and run provenance.
- `beachside create --grant <integration>` uses your org's hosted broker, scoped strictly to the integrations approved on that workflow policy.
- No `BEACHSIDE_TOKEN` secret or `beachside login` session is needed. If your repository is linked to more than one org, set `BEACHSIDE_ORG` to the org slug or id.
- **Explicit opt-in only.** `permissions: { id-token: write }` alone never requests a GitHub OIDC token or contacts Beachside Cloud, so workflows that enable `id-token: write` for npm provenance, cosign, or cloud deploys are unaffected unless you opt in. Set `BEACHSIDE_CLOUD=1`, `BEACHSIDE_ORG`, or `"state": { "kind": "cloud" }` to opt in for fleet state, traces, and grants; `--broker cloud` opts in for credential grants only (in the SDK: `BEACHSIDE_CLOUD=1`, `BEACHSIDE_ORG`, `cloud: true`, or `cloud: { ... }`). When opted in, an untrusted workflow fails loudly so misconfiguration is immediately visible.

### Static org API token

Set `BEACHSIDE_TOKEN` to an org API token, and the CLI uses it instead of a `beachside login` session or GitHub Actions OIDC: sandboxes it creates show in that org's fleet, and `create --grant` uses that org's broker. The token picks its own org. It is sent only to Beachside Cloud, never printed by the commands that use it, and wins over a stored session or OIDC while it is set.

## Org API tokens

The SDK in your app, a Worker or CI signs in with an org API token (`bst_…`) in `BEACHSIDE_TOKEN`. Create one from the CLI while signed in to the intended organization.

```sh
beachside token create my-worker                       # developer, expires in 90 days
beachside token create ci --role viewer --expires 365  # --expires 30|90|365|never
beachside token ls                                     # the org's tokens, never their secrets
beachside token revoke <id>
```

`token create` prints `export BEACHSIDE_TOKEN=bst_…` once; it cannot be shown again, so copy it into your secret store (for a Cloudflare Worker, `wrangler secret put BEACHSIDE_TOKEN`). With `--json` the token is in `data.token`. Owners and developers can create and revoke fleet tokens. Owners manage inbox-scoped keys. Each change appears in the audit log. A `developer` token reports sandboxes and uses the organization’s broker. A `viewer` token only reads the fleet. You can also create and revoke tokens under **Credentials → Connections** in the **API tokens** card. An org API token cannot create other tokens, so unset `BEACHSIDE_TOKEN` when you run these commands.

## Who you are and which org

```sh
beachside whoami          # account, current org and your role in it
beachside org ls          # your orgs and your role in each
beachside org use acme    # make acme the current org
```

The current org starts as your personal org. `org use` stores the org's id, not its name, so renaming the org does not break it. Both take `--json`.

When you are not signed in, or the session has expired or was ended, `whoami` and `org` exit with code 5 and tell you to run `beachside login`.

## Org-wide state in Beachside Cloud

See [Fleet](/docs/cloud/fleet/) for the dashboard views and [Shared configuration](/docs/cloud/config/) to share profiles, setups and env sets.

Signed in with an org chosen, the CLI stores sandbox, image and snapshot records directly in Beachside Cloud rather than duplicating them into local files. Provider calls still go straight from your machine to the provider with your keys; Beachside Cloud never sees provider keys or credentials.

- **Org-wide namespace.** Every member of the org sees the org's sandboxes, images and snapshots in `beachside ls`, `beachside snapshot ls`, `beachside image ls` and `beachside inspect`. Developers and owners can create, update, `exec`, `ssh` and `rm` org sandboxes across laptops and CI; viewers can read and list but cannot mutate.
- **Cross-machine profiles.** If another machine created a sandbox with a local profile name you don't have in `beachside.json`, the CLI automatically falls back to a single local profile for the same provider or to environment-only provider credentials. If you have multiple local profiles for that provider, pass `--profile <name>`.
- **Create, then confirm.** `beachside create` (and `run`) claims the name in Beachside Cloud **before** calling the provider, then confirms once the provider answers. If the provider refuses, the record settles to `failed` (visible in the Fleet) and immediately frees the name for reuse.
- **Usage.** The confirm also carries the sandbox's size (`resources`: vCPUs and memory, as the provider reports it, else as the profile requests it) and the provider's region label when known, so the dashboard can estimate cost from list prices. `beachside suspend <name>` and `beachside resume <name>` record `suspended` and `created`, so time asleep is not counted. If the provider confirms but Beachside Cloud cannot record the change, the command fails naming the sandbox and its provider state; run the same command again once Cloud is reachable to record it. The SDK reports the same fields (the size from `SandboxInfo.resources`, else the adapter config's `resources`; the region from the provider reference, else the create request's or the adapter config's `region`), and a confirmed `box.suspend()` or `box.resume()` on a sandbox it created.
- **Outage behavior.** If Beachside Cloud is unreachable, `ls`, creates and lookups without a [recent cached copy](#cached-lookups) fail cleanly after retries and tell you how to use local state (`--state-dir` or `"state": { "kind": "fs" }`). `beachside rm` destroys the sandbox at the provider first and then deletes the Cloud record; if the Cloud delete fails after the provider destroy succeeds, it reports that the sandbox was destroyed and tells you to retry `beachside rm --force <name>` or `beachside archive <name>` once Cloud is reachable.

### Org boards

**Hosted Boards are coming soon.** You can use [self-hosted boards](/docs/cli/boards/#self-hosted-boards) today.

For orgs with Boards enabled, `beachside board` and `create --board` use the org's hosted message boards unless `--server` or `board.default` picks a self-hosted server: `beachside create --board api-backend` puts a sandbox on the org's `api-backend` board and `beachside board tui api-backend` opens it as you. See [Agent message boards](/docs/cli/boards/#org-boards).

### Cost estimates

The dashboard's Usage page multiplies each sandbox's running hours by its size and the provider's list price. That only works for providers that bill on the size a running sandbox is allocated: Archil, Daytona, E2B and Freestyle.

Providers that bill on what a sandbox actually uses (boxd, Upstash Box, Vercel Sandbox and Modal) or on a flat plan (exe.dev) show `n/a`. Two sandboxes of the same size can cost very different amounts there, so Beachside counts their hours but does not estimate their cost. Their invoice is the only reliable number.

Estimates cover compute only: storage, snapshots, egress, free tiers, credits and plan minimums are not included.

### Cached lookups

To find a sandbox quickly, the CLI keeps the last record it read or wrote for each sandbox under `~/.config/beachside/cloud-cache`, one folder per Beachside Cloud address and org. `exec`, `sh`, `inspect`, `cp`, `push` and `cat` use a copy younger than 5 minutes instead of asking Beachside Cloud. An older copy is never used: past 5 minutes they ask Beachside Cloud, and fail like any other lookup while it is unreachable. Each cached lookup and each `ls` first deletes every expired copy from disk. Beachside Cloud stays the source of truth: every create, update and remove still goes there, and `beachside ls` always asks it and drops copies of sandboxes it no longer has.

A copy can be stale, for example when a teammate removed the sandbox a few minutes ago. When the provider then answers that the sandbox is gone, the CLI drops the copy and says so; running the command again looks the name up in Beachside Cloud. `beachside logout` deletes the cache.

### Retries

Every Beachside Cloud call is retried only when trying again can help: no connection, a timeout, `429` or a `5xx` answer (honoring `Retry-After`). Any other answer, such as `401` or `403`, fails at once. A call gets 3 attempts in all, 4 seconds each, about 300 ms and then 800 ms apart, within 15 seconds overall. Each retry prints one line on stderr, such as `Beachside Cloud timed out, retrying (2 of 3)`; with `--json`, retries are JSON lines on stderr instead (`{"event":"cloud_retry",…}`), and stdout keeps its single result.

### Archive a fleet row

```sh
beachside archive web
beachside archive sbx_0123456789abcdefghij
```

`archive` removes a row from the org's active fleet, immediately frees its name for reuse, and does not touch the sandbox at the provider. Give a sandbox name or the `sbx_` id the dashboard shows; when several rows share the name, the CLI lists them with their owner and when each was last seen, and asks for the id. It needs a sign-in with an org chosen.

Cloud state stores setup outcomes and digests. Replay is available for requests that use named setups only. For a setup that used an inline command or a local script, pass the setup flags again to replay it. Use the local state store to retain those replay inputs.

### Local state escape hatch

To keep CLI state in local files while signed in:

- Pass `--state-dir <path>` on any command (or set `BEACHSIDE_STATE_DIR`) for a local state directory, or
- Set `"state": { "kind": "fs" }` (with an optional `"dir"`) in `beachside.json`. Existing `"cloud": { "reporting": false }` or `BEACHSIDE_CLOUD_REPORTING=0` opt-outs also stay on local state unless `"state": { "kind": "cloud" }` is set.

To require Beachside Cloud state (and fail rather than falling back to local files if signed out), set `"state": { "kind": "cloud" }`.

## Traces

See [Tracing](/docs/cloud/tracing/) to find a trace and [Operations](/docs/cloud/operations/) for aggregate timings and failures.

When signed in to Beachside Cloud, tracing is enabled by default for sandbox commands: the CLI records CLI/SDK traces to **Operations → Traces** and injects short-lived OTLP ingest credentials into sandboxes and commands. Pass `--no-trace`, set `BEACHSIDE_TRACES=0`, or set **Config → Defaults → Trace by default** to **Off** in Beachside Cloud to opt out. See [Hosted tracing](/docs/cli/configuration/#hosted-tracing) for the full list of traced commands and precedence rules, and [Observability](/docs/observability/#beachside-cloud-traces-nothing-to-install) for SDK setup and agent span correlation.

## Sign out

```sh
beachside logout
```

This ends the session on the server and removes it from this machine. If the server cannot be reached, the CLI still removes the session locally and says that it may still exist on the server until it expires.

## Local development and staging

Set `BEACHSIDE_CLOUD_URL` to sign in somewhere else, such as `http://localhost:5173`. Plain `http` is allowed only for `localhost`. A session from one address is never sent to another: with `BEACHSIDE_CLOUD_URL` pointing elsewhere, commands ask you to sign in there first.
