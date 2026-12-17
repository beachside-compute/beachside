---
title: GitHub Actions runner on exe.dev
description: Provision persistent GitHub Actions self-hosted runners on exe.dev VMs and dispatch isolated remote test runs through Beachside.
---

This recipe uses [`@beachside/exe-dev`](/docs/providers/exe-dev/) to provision, fork, inspect, and tear down GitHub Actions self-hosted runner VMs on [exe.dev](https://exe.dev), paired with a workflow that dispatches remote test execution into disposable Beachside sandboxes.

Because exe.dev Personal plans ($20/month) give you persistent Linux VMs sharing plan capacity with no per-minute billing, an exe.dev VM works well as a lightweight, always-warm **orchestrator runner**: it listens for trusted GitHub Actions jobs and runs `beachside run --push . -- ...` to execute builds or test suites in isolated sandboxes on any provider (such as [boxd](/docs/providers/boxd/) or [E2B](/docs/providers/e2b/)).

**Source:** [`recipes/exe-dev-runner`](https://github.com/beachside-compute/beachside/tree/main/recipes/exe-dev-runner) and [`.github/workflows/exe-dev-remote-tests.yml`](https://github.com/beachside-compute/beachside/blob/main/.github/workflows/exe-dev-remote-tests.yml).

## What you need

- An exe.dev API token (`EXE_API_KEY`) or local Ed25519 SSH key (`EXE_SSH_KEY_FILE`) registered with your exe.dev account.
- GitHub CLI (`gh`) authenticated with admin permission on the target repository so the setup script can mint one-hour runner registration and removal tokens.
- Provider credentials in your repository secrets for the sandboxes your runner dispatches (for example `BOXD_API_KEY` + `BOXD_ORG`, or `E2B_API_KEY`).

## Provision a runner

Run one command from your machine to create an `exeuntu` VM, install the pinned GitHub Actions runner, Bun, `@beachside/cli`, and your provider adapters, register the runner, and start it under `systemd`:

```sh
EXE_API_KEY=... GITHUB_REPOSITORY=your-org/your-repo \
  bun run --cwd recipes/exe-dev-runner provision
```

The registration token is passed via command environment (`RUNNER_TOKEN`) rather than interpolated into shell scripts, and expires after one hour.

### Fast scaling and rotation with `fork()`

`@beachside/exe-dev` supports `box.fork()`, which copies a VM's disk into a new independent VM in seconds. Instead of reinstalling `actions/runner`, Bun, and the Beachside CLI every time you add or rotate a runner, prepare one unregistered golden base VM once:

```sh
EXE_API_KEY=... GITHUB_REPOSITORY=your-org/your-repo \
  bun run --cwd recipes/exe-dev-runner base
```

Then stamp out registered runners whenever you need them:

```sh
EXE_API_KEY=... GITHUB_REPOSITORY=your-org/your-repo \
  bun run --cwd recipes/exe-dev-runner fork
```

Check running VMs or deregister and destroy them cleanly by label:

```sh
bun run --cwd recipes/exe-dev-runner status
bun run --cwd recipes/exe-dev-runner teardown          # destroys active runners, keeps base VM
bun run --cwd recipes/exe-dev-runner teardown --all    # destroys runners and base VM
```

## Dispatch remote tests from the runner

Once your runner appears under **Settings → Actions → Runners** with the `exe-dev` label, set the repository variable `EXE_DEV_RUNNER_ENABLED=true` and run [`.github/workflows/exe-dev-remote-tests.yml`](https://github.com/beachside-compute/beachside/blob/main/.github/workflows/exe-dev-remote-tests.yml):

```yaml
jobs:
  remote-test:
    if: vars.EXE_DEV_RUNNER_ENABLED == 'true'
    runs-on: [self-hosted, exe-dev]
    timeout-minutes: 30
    env:
      BEACHSIDE_PROVIDER: ${{ inputs.provider || 'boxd' }}
      BOXD_API_KEY: ${{ secrets.BOXD_API_KEY }}
      BOXD_ORG: ${{ vars.BOXD_ORG }}
    steps:
      - uses: actions/checkout@v7
      - run: |
          beachside run --push . --network internet \
            --timeout 20m --ttl 30m --retry 5m \
            --label ci=exe-dev-runner \
            -- sh -c "bun install --frozen-lockfile && bun run build:packages && bun test recipes"
```

The runner checks out the repository and pushes tracked files straight into a fresh sandbox via `beachside run --push .`. Every test run gets a clean machine and destroys it automatically when the command finishes or fails. You can also point the scheduled janitor recipes (`test-pruner`, `dependabot-batch`, `changelog`) at `runs-on: [self-hosted, exe-dev]` so your cron orchestration runs on exe.dev.

## Security notes

- **Public repositories:** Never bind a persistent self-hosted runner to `pull_request`. A pull request from a fork can edit `.github/workflows/*.yml` and execute arbitrary code directly on the runner VM. Restrict `runs-on: [self-hosted, exe-dev]` on public repos to default-branch events (`workflow_dispatch`, `schedule`, `push` on `main`, or `pull_request_target`).
- **Private repositories:** Set `RUNNER_EPHEMERAL=true` with `bun run fork` if you want each runner VM to execute a single job and exit, then replenish from the golden base VM.
- **npm Trusted Publishing:** Keep `npm publish --provenance` jobs on GitHub-hosted runners (`ubuntu-latest`), since npm OIDC provenance does not accept self-hosted runners.

## Configuration knobs

| Variable           | Default        | Purpose                                                                      |
| ------------------ | -------------- | ---------------------------------------------------------------------------- |
| `EXE_API_KEY`      | required*      | exe.dev API token (`exe0.…` / `exe1.…`).                                     |
| `EXE_SSH_KEY_FILE` | required*      | Alternative to `EXE_API_KEY`: path to an unencrypted Ed25519 key on exe.dev. |
| `EXE_PLACEMENT`    | `default`      | `default` (shared Personal/team pool) or `standalone` (per-second billing).  |
| `RUNNER_ADAPTERS`  | `boxd,e2b`     | Comma- or space-separated Beachside adapters installed on the runner VM.     |
| `RUNNER_LABELS`    | `exe-dev`      | Extra GitHub Actions runner labels (`exe-dev` is always included).           |
| `RUNNER_NAME`      | `exe-dev-<id>` | Runner name shown in GitHub.                                                 |
| `RUNNER_VERSION`   | `2.323.0`      | Pinned `actions/runner` release version.                                     |
| `RUNNER_EPHEMERAL` | `false`        | Register with `--ephemeral` so the runner handles one job and exits.         |

*Provide either `EXE_API_KEY` or `EXE_SSH_KEY_FILE`.

## Test

```sh
bun test recipes/exe-dev-runner
```

The unit tests verify provisioning, `fork()` cloning, token handling, label bounds, and deregistration + destroy behavior against a scripted exe.dev sandbox with no live API calls.
