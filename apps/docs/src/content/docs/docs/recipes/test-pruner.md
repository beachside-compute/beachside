---
title: Prune pointless tests with fx
description: A weekly GitHub Actions cron job that runs vercel-labs/fx in a boxd microVM to audit recent test files, remove pointless tests, verify the suite, and open one small PR.
---

This recipe runs every Monday on a schedule (and on demand via `workflow_dispatch`). It picks a small slice of recently modified test files, starts a [boxd](/docs/providers/boxd/) microVM, installs [`vercel-labs/fx`](https://github.com/vercel-labs/fx), and asks `fx` to remove clearly pointless tests — tautological mock-mirrors, strict duplicates, dead or assertion-free tests, and fragile over-specified internals — without changing production code.

The boxd microVM never receives a GitHub write token. Model access comes from a short-lived [credential broker](/docs/credential-broker/) grant minted with the workflow's [GitHub Actions OIDC token](/docs/credential-broker/github/#github-actions). Before exporting a patch, the host script checks `git status` to enforce that only allowed test files changed and independently re-runs your test suite outside `fx`.

**Source:** [`recipes/test-pruner`](https://github.com/beachside-compute/beachside/tree/main/recipes/test-pruner) and [`.github/workflows/test-pruner.yml`](https://github.com/beachside-compute/beachside/blob/main/.github/workflows/test-pruner.yml).

## What you need

- A [boxd](/docs/providers/boxd/) member API key (`BOXD_API_KEY`) and organization slug or ID (`BOXD_ORG`).
- A deployed [credential broker](/docs/credential-broker/quickstart/) with a model gateway integration (`kilo`, `openrouter`, or `vercel` for Vercel AI Gateway).
- Optional: a read-only GitHub integration in the broker if your repository is private. Public repositories clone over HTTPS without one.

## How a run works

1. **Runner preflight.** Discover up to 8 test files modified in the last 30 days (or read `TEST_PRUNER_FILES`). If none match, exit without starting a microVM.
2. **Provision boxd microVM.** Connect to boxd with a 30-minute `lifecycle.lifetimeSeconds` (and an optional `network: { allow: [...] }` host allowlist) and mint a 30-minute broker grant for the model gateway.
3. **Install `fx` and check out the commit.** Install the native `fx` binary (~6 MiB) into `$HOME/.fx/bin`, fetch the exact commit SHA, and run your optional setup command (`TEST_PRUNER_SETUP_COMMAND`).
4. **Audit with `fx ask`.** Map the broker grant's gateway environment variables inside the guest (never through the host process) and invoke `fx ask --full-access --json` with [`PROMPT.md`](https://github.com/beachside-compute/beachside/blob/main/recipes/test-pruner/PROMPT.md).
5. **Host-enforced guardrails.** Check `git status --porcelain` and refuse the run if any file outside the candidate test slice was touched or if more than `TEST_PRUNER_MAX_PRUNES` tests were removed.
6. **Independent verification.** Re-run `TEST_PRUNER_TEST_COMMAND` outside `fx`, export `git diff` and the JSON report, and destroy the microVM (which revokes the broker grant).
7. **Open one PR.** The GitHub Actions runner applies the patch to `janitor/test-pruner-YYYY-MM-DD` and opens a pull request containing a review table of every removed test, its category, why it was dropped, and what still covers the behavior.

## Set up

### 1. Trust the workflow in your broker

Allow `.github/workflows/test-pruner.yml` on `refs/heads/main` for the `schedule` and `workflow_dispatch` events, granting only your model gateway integration (plus a read-only GitHub integration for private repositories):

```sh
beachside-broker workflow add your-org/your-repo test-pruner.yml kilo \
  --event schedule --audience https://broker.example.com/github-actions
beachside-broker workflow add your-org/your-repo test-pruner.yml kilo \
  --event workflow_dispatch --audience https://broker.example.com/github-actions
```

### 2. Copy the recipe and workflow

Copy [`recipes/test-pruner`](https://github.com/beachside-compute/beachside/tree/main/recipes/test-pruner) and [`.github/workflows/test-pruner.yml`](https://github.com/beachside-compute/beachside/blob/main/.github/workflows/test-pruner.yml) into your repository, install the npm packages, and delete the `bun run build:packages` step in the workflow:

```sh
bun add beachside @beachside/boxd @beachside/credential-client
```

### 3. Configure secrets and variables

| Kind     | Name                        | Value                                                                                               |
| -------- | --------------------------- | --------------------------------------------------------------------------------------------------- |
| Secret   | `BOXD_API_KEY`              | A boxd member API key.                                                                              |
| Secret   | `BEACHSIDE_TOKEN`           | Optional: a Beachside Cloud org API token to send SDK traces (`otlp.beachside.sh` is auto-allowed). |
| Variable | `BOXD_ORG`                  | Your boxd org slug or ID.                                                                           |
| Variable | `BOXD_REGION`               | Optional: boxd region such as `nyc` or `fra`.                                                       |
| Variable | `BOXD_IMAGE`                | Optional: OCI image reference with your runtime pre-installed (e.g. `oven/bun:1.4`).                |
| Variable | `BEACHSIDE_BROKER_URL`      | The credential broker's HTTPS origin.                                                               |
| Variable | `BEACHSIDE_BROKER_AUDIENCE` | The `audience` configured in the broker policy.                                                     |
| Variable | `TEST_PRUNER_ENABLED`       | `true` to enable the weekly schedule and manual runs.                                               |
| Variable | `TEST_PRUNER_SETUP_COMMAND` | Optional: command to install dependencies inside the microVM (e.g. `npm ci`).                       |
| Variable | `TEST_PRUNER_TEST_COMMAND`  | Test command run before and after edits; defaults to `bun test`.                                    |
| Variable | `TEST_PRUNER_GATEWAY`       | Optional: `kilo` (default), `openrouter`, or `vercel`.                                              |
| Variable | `TEST_PRUNER_MODEL`         | Optional: model ID passed to `fx ask --model`.                                                      |
| Variable | `TEST_PRUNER_NETWORK_ALLOW` | Optional: comma-separated host allowlist for boxd's native egress filter (broker host added auto).  |

## Customize for your repository

- **Rubric and tone:** Edit `recipes/test-pruner/PROMPT.md` directly, or point `TEST_PRUNER_PROMPT` at another file in your repository. The template supports `{{TEST_FILES}}`, `{{TEST_COMMAND}}`, `{{MAX_PRUNES}}`, and `{{REPORT_PATH}}`.
- **Slice size:** Adjust `TEST_PRUNER_LOOKBACK_DAYS`, `TEST_PRUNER_MAX_FILES`, and `TEST_PRUNER_MAX_PRUNES` to keep PRs small enough to review in two minutes.
- **Tighter egress:** Set `TEST_PRUNER_NETWORK_ALLOW` to `fx.sh,github.com,objects.githubusercontent.com,registry.npmjs.org` (plus any registries your stack needs) to enforce boxd's native allowlist.
- **Triggering CI on the opened PR:** Pull requests created with `GITHUB_TOKEN` do not trigger other Actions workflows. Push an empty commit, close and reopen the PR, or swap `GH_TOKEN` in the PR-creation step for a fine-grained bot token.

## Run locally and test

```sh
bun test recipes/test-pruner
```

The unit tests drive `pruneTests()` against a scripted sandbox and make no provider, broker, or model calls. To run live against a local checkout, set `BOXD_API_KEY`, `BOXD_ORG`, `BEACHSIDE_BROKER_URL`, `BEACHSIDE_BROKER_ISSUER_KEY`, and `GITHUB_REPOSITORY`, then run `bun run --cwd recipes/test-pruner start`.
