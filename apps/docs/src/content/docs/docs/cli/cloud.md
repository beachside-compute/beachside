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

## Managed Sentry inbox pilot

This command requires an operator-configured Cloud pilot. The standalone fixer still accepts Sentry directly without a Cloud login. Sign in on your own machine and select the pilot org. Developers and owners can read redacted receipts. Only owners can change an inbox.

```sh
beachside inbox inspect sentry --json
beachside inbox inspect sentry --event "$RECEIPT_ID" --json
```

Inspection lists the latest 25 receipts. To work back through the history, pass the returned `nextBefore` value to `beachside inbox inspect sentry --before "$NEXT_BEFORE" --json` until no cursor remains. Start from the newest page again if the cursor expires. Use `--event` alone to look up a known receipt.

An accepted delivery means the receiver acknowledged the incident. The investigation outcome stays unknown until you check the fixer's ledger and verify the draft in GitHub. A missing inbox can mean the pilot is unavailable in this org.

Each changing command first prints a preview. Check the org, Sentry project, repository ID, revision and destination. Repeat the same command with `--apply <plan-id>` to confirm. If Cloud cannot confirm a write, inspect before taking another action.

1. Use `beachside inbox create sentry --json` to preview a paused inbox. After applying, inspect again for the source URL.
2. While paused, use `beachside inbox redirect sentry --destination fixer-v1 --if-revision 0 --json` with the operator's next approved destination. A signed challenge verifies ownership. No raw URL or key is accepted on the command line.
3. Use `beachside inbox resume sentry --json` to authorize delivery. The preview binds the currently approved receiver, including its URL and key fingerprint. A missing or changed receiver requires a fresh inspection. A failed receiver challenge returns `SETUP_FAILED`. To replace the receiver, `pause` keeps intake active. Stop the old publisher, prove the next revision and resume.
4. For a terminal delivery, `beachside inbox replay sentry --event "$RECEIPT_ID" --json` previews one further send with the original ID. It cannot force a new investigation.
5. `beachside inbox remove sentry --json` previews permanent removal of retained receipts and attempts. Retire signing keys and source configuration with the operator.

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

The SDK in your app, a Worker or CI signs in with an org API token (`bst_…`) in `BEACHSIDE_TOKEN`. Create one from the CLI while signed in; it is made in your current org and acts as you there:

```sh
beachside token create my-worker                       # developer, expires in 90 days
beachside token create ci --role viewer --expires 365  # --expires 30|90|365|never
beachside token ls                                     # the org's tokens, never their secrets
beachside token revoke <id>
```

`token create` prints `export BEACHSIDE_TOKEN=bst_…` once; it cannot be shown again, so copy it into your secret store (for a Cloudflare Worker, `wrangler secret put BEACHSIDE_TOKEN`). With `--json` the token is in `data.token`. Owners and developers can create and revoke tokens, a few a minute; each change is in the org's audit log. A `developer` token reports sandboxes and uses the org's broker; a `viewer` token only reads the fleet. You can also create and revoke tokens in the API tokens card on the Credentials page. An org API token cannot create other tokens, so unset `BEACHSIDE_TOKEN` when you run these commands.

## Who you are and which org

```sh
beachside whoami          # account, current org and your role in it
beachside org ls          # your orgs and your role in each
beachside org use acme    # make acme the current org
```

The current org starts as your personal org. `org use` stores the org's id, not its name, so renaming the org does not break it. Both take `--json`.

When you are not signed in, or the session has expired or was ended, `whoami` and `org` exit with code 5 and tell you to run `beachside login`.

## Org-wide state in Beachside Cloud

Signed in with an org chosen, the CLI stores sandbox, image and snapshot records directly in Beachside Cloud rather than duplicating them into local files. Provider calls still go straight from your machine to the provider with your keys; Beachside Cloud never sees provider keys or credentials.

- **Org-wide namespace.** Every member of the org sees the org's sandboxes, images and snapshots in `beachside ls`, `beachside snapshot ls`, `beachside image ls` and `beachside inspect`. Developers and owners can create, update, `exec`, `ssh` and `rm` org sandboxes across laptops and CI; viewers can read and list but cannot mutate.
- **Cross-machine profiles.** If another machine created a sandbox with a local profile name you don't have in `beachside.json`, the CLI automatically falls back to a single local profile for the same provider or to environment-only provider credentials. If you have multiple local profiles for that provider, pass `--profile <name>`.
- **Create, then confirm.** `beachside create` (and `run`) claims the name in Beachside Cloud **before** calling the provider, then confirms once the provider answers. If the provider refuses, the record settles to `failed` (visible in the Fleet) and immediately frees the name for reuse.
- **Usage.** The confirm also carries the sandbox's size (`resources`: vCPUs and memory, as the provider reports it, else as the profile requests it) and the provider's region label when known, so the dashboard can estimate cost from list prices. `beachside suspend <name>` and `beachside resume <name>` record `suspended` and `created`, so time asleep is not counted. If the provider confirms but Beachside Cloud cannot record the change, the command fails naming the sandbox and its provider state; run the same command again once Cloud is reachable to record it. The SDK reports the same fields (the size from `SandboxInfo.resources`, else the adapter config's `resources`; the region from the provider reference, else the create request's or the adapter config's `region`), and a confirmed `box.suspend()` or `box.resume()` on a sandbox it created.
- **Outage behavior.** If Beachside Cloud is unreachable, `ls`, creates and lookups without a [recent cached copy](#cached-lookups) fail cleanly after retries and tell you how to use local state (`--state-dir` or `"state": { "kind": "fs" }`). `beachside rm` destroys the sandbox at the provider first and then deletes the Cloud record; if the Cloud delete fails after the provider destroy succeeds, it reports that the sandbox was destroyed and tells you to retry `beachside rm --force <name>` or `beachside archive <name>` once Cloud is reachable.

### Org boards

Signed in, `beachside board` and `create --board` use the org's hosted message boards unless `--server` or `board.default` picks a self-hosted server: `beachside create --board api-backend` puts a sandbox on the org's `api-backend` board and `beachside board tui api-backend` opens it as you. See [Agent message boards](/docs/cli/boards/#org-boards).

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

When signed in to Beachside Cloud, tracing is enabled by default for sandbox commands: the CLI records CLI/SDK traces to **Operations → Traces** and injects short-lived OTLP ingest credentials into sandboxes and commands. Pass `--no-trace`, set `BEACHSIDE_TRACES=0`, or set **Defaults → Trace sandboxes by default** to **Off** in Beachside Cloud to opt out. See [Hosted tracing](/docs/cli/configuration/#hosted-tracing) for the full list of traced commands and precedence rules, and [Observability](/docs/observability/#beachside-cloud-traces-nothing-to-install) for SDK setup and agent span correlation.

## Sign out

```sh
beachside logout
```

This ends the session on the server and removes it from this machine. If the server cannot be reached, the CLI still removes the session locally and says that it may still exist on the server until it expires.

## Local development and staging

Set `BEACHSIDE_CLOUD_URL` to sign in somewhere else, such as `http://localhost:5173`. Plain `http` is allowed only for `localhost`. A session from one address is never sent to another: with `BEACHSIDE_CLOUD_URL` pointing elsewhere, commands ask you to sign in there first.
