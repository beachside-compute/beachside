---
title: Batch Dependabot PRs with Pi
description: A daily GitHub Actions cron job that merges open Dependabot PRs into one green PR using Pi in an ephemeral Upstash Box sandbox.
---

This recipe runs every morning on a schedule (and on demand via `workflow_dispatch`). It checks for open Dependabot pull requests, starts an ephemeral [Upstash Box](/docs/providers/upstash-box/) sandbox (which already boots on Debian `node`), installs [Pi](https://github.com/earendil-works/pi), merges candidate PRs one by one, resolves lockfile or minor breaking conflicts, and bisects out any update that still fails your test suite.

Unlike static `dependabot.yml` groups — where one broken bump blocks every other update in the group — Pi reverts only the failing PR, records the exact error in the batch PR description, and ships everything else that stays green.

**Source:** [`recipes/dependabot-batch`](https://github.com/beachside-compute/beachside/tree/main/recipes/dependabot-batch) and [`.github/workflows/dependabot-batch.yml`](https://github.com/beachside-compute/beachside/blob/main/.github/workflows/dependabot-batch.yml).

## What you need

- An [Upstash Box](/docs/providers/upstash-box/) API key (`UPSTASH_BOX_API_KEY`).
- A deployed [credential broker](/docs/credential-broker/quickstart/) with a model gateway integration (`kilo` or `openrouter`).
- Optional: a read-only GitHub integration in the broker if your repository is private.

## How a run works

1. **Idempotent preflight.** List open `app/dependabot` PRs targeting `main` (skipping drafts and PRs carrying `DEPENDABOT_BATCH_IGNORE_LABEL`). Exit early without booting a sandbox if fewer than `DEPENDABOT_BATCH_MIN_PRS` (default `2`) are open, or if the existing `janitor/dependabot-batch` PR already matches the exact candidate PR numbers and head SHAs (`<!-- dependabot-batch: ... -->`).
2. **Start an ephemeral Upstash Box.** Connect with `boxKind: "ephemeral"`, `image: "node"`, a 30-minute `lifecycle.lifetimeSeconds`, compact labels (`job:dep-batch`, within Upstash Box's 20-character label limit), and a broker grant for the model gateway.
3. **Install Pi and fetch PR refs.** Install a pinned `@earendil-works/pi-coding-agent`, write Pi's `models.json` from the broker grant's environment variables inside the sandbox, clone `main`, and fetch each candidate PR into `pr-<number>`.
4. **Merge and bisect.** Run `pi --print` with [`PROMPT.md`](https://github.com/beachside-compute/beachside/blob/main/recipes/dependabot-batch/PROMPT.md). Pi merges each `pr-<number>` sequentially, regenerates the lockfile, runs tests, and reverts only PRs that cannot pass cleanly.
5. **Independent verification.** Re-run `DEPENDABOT_BATCH_SETUP_COMMAND` and `DEPENDABOT_BATCH_TEST_COMMAND` outside Pi, export `git diff --binary`, and destroy the box (revoking the grant).
6. **Open or update one PR.** The runner applies the patch to `janitor/dependabot-batch` and creates or updates one PR with `Closes #...` for every included Dependabot PR and a table explaining any excluded ones.

## Set up

### 1. Trust the workflow in your broker

Allow `.github/workflows/dependabot-batch.yml` on `refs/heads/main` for `schedule` and `workflow_dispatch`:

```sh
beachside-broker workflow add your-org/your-repo dependabot-batch.yml kilo \
  --event schedule --audience https://broker.example.com/github-actions
beachside-broker workflow add your-org/your-repo dependabot-batch.yml kilo \
  --event workflow_dispatch --audience https://broker.example.com/github-actions
```

### 2. Copy the recipe and workflow

Copy [`recipes/dependabot-batch`](https://github.com/beachside-compute/beachside/tree/main/recipes/dependabot-batch) and [`.github/workflows/dependabot-batch.yml`](https://github.com/beachside-compute/beachside/blob/main/.github/workflows/dependabot-batch.yml) into your repository, install the npm packages, and delete the `bun run build:packages` step in the workflow:

```sh
bun add beachside @beachside/upstash-box @beachside/credential-client
```

### 3. Configure secrets and variables

| Kind     | Name                             | Value                                                                         |
| -------- | -------------------------------- | ----------------------------------------------------------------------------- |
| Secret   | `UPSTASH_BOX_API_KEY`            | Write-capable Upstash Box API key.                                            |
| Secret   | `BEACHSIDE_TOKEN`                | Optional: Beachside Cloud org API token for traces and fleet visibility.      |
| Variable | `BEACHSIDE_BROKER_URL`           | The credential broker's HTTPS origin.                                         |
| Variable | `BEACHSIDE_BROKER_AUDIENCE`      | The `audience` configured in the broker policy.                               |
| Variable | `DEPENDABOT_BATCH_ENABLED`       | `true` to enable the daily schedule and manual runs.                          |
| Variable | `DEPENDABOT_BATCH_SETUP_COMMAND` | Lockfile/install command inside the sandbox (defaults to `npm install`).      |
| Variable | `DEPENDABOT_BATCH_TEST_COMMAND`  | Verification command (defaults to `npm test`).                                |
| Variable | `DEPENDABOT_BATCH_MIN_PRS`       | Optional: minimum open Dependabot PRs before batching (default `2`).          |
| Variable | `DEPENDABOT_BATCH_MAX_PRS`       | Optional: cap on PRs attempted per run (default `10`).                        |
| Variable | `DEPENDABOT_BATCH_IGNORE_LABEL`  | Optional: label to opt a Dependabot PR out of batching (e.g. `do-not-batch`). |
| Variable | `DEPENDABOT_BATCH_GATEWAY`       | Optional: `kilo` (default) or `openrouter`.                                   |
| Variable | `DEPENDABOT_BATCH_MODEL`         | Optional: model ID for Pi.                                                    |
| Variable | `DEPENDABOT_BATCH_NETWORK_ALLOW` | Optional: comma-separated host allowlist for Upstash Box egress policy.       |

## Customize for your repository

- **Merge & conflict policy:** Edit `recipes/dependabot-batch/PROMPT.md` or set `DEPENDABOT_BATCH_PROMPT` to your own prompt file. Placeholders `{{PRS}}`, `{{SETUP_COMMAND}}`, `{{TEST_COMMAND}}`, and `{{REPORT_PATH}}` are filled automatically.
- **Keep major bumps separate:** Add a `do-not-batch` label in Dependabot or set `DEPENDABOT_BATCH_IGNORE_LABEL=do-not-batch` so only minor/patch updates are rolled together.
- **Security boundary:** Dependency `postinstall` scripts and test code execute inside the ephemeral Upstash Box, never on the GitHub Actions runner and never with GitHub write permissions.

## Run locally and test

```sh
bun test recipes/dependabot-batch
```

The unit tests verify preflight filtering, Upstash Box label bounds, idempotency fingerprints, and `batchWithPi()` against a scripted sandbox with no live provider or model calls. To run live, set `UPSTASH_BOX_API_KEY`, `BEACHSIDE_BROKER_URL`, `BEACHSIDE_BROKER_ISSUER_KEY`, and `GITHUB_REPOSITORY` (with `gh` authenticated), then run `bun run --cwd recipes/dependabot-batch start`.
