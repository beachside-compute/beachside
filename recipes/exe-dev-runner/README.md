# GitHub Actions runner on `exe.dev` + Beachside remote tests

Provision and manage persistent GitHub Actions self-hosted runners on [exe.dev](https://beachside.run/docs/providers/exe-dev/) VMs using `@beachside/exe-dev`, then dispatch isolated test and CI jobs into disposable Beachside sandboxes.

- **Workflow:** [`.github/workflows/exe-dev-remote-tests.yml`](../../.github/workflows/exe-dev-remote-tests.yml) (`workflow_dispatch` and optional weekly schedule, running on `[self-hosted, exe-dev]` when `vars.EXE_DEV_RUNNER_ENABLED == 'true'`).
- **Lifecycle CLI:** [`manage.ts`](manage.ts) (`provision`, `base`, `fork`, `status`, `teardown`).

## Why this architecture works

- **Flat-rate orchestrator:** exe.dev Personal plans ($20/month) share capacity across persistent Linux VMs, so a lightweight runner stays online without per-minute GitHub Actions charges.
- **Disposable compute:** The runner stays thin (`actions/runner` + `beachside` CLI) and dispatches builds, test suites, or agent runs into fresh Beachside sandboxes (`beachside run --push . -- ...`) that are destroyed after every job.
- **Fast cloning with `fork()`:** Run `bun run base` once to prepare an unregistered golden VM, then `bun run fork` to stamp out new runners in seconds without re-downloading tools.

## Security boundary (public vs. private repos)

- **Public repositories:** Never run untrusted `pull_request` workflows on a persistent self-hosted runner (a fork PR could edit workflow YAML to execute directly on the runner VM). Bind `runs-on: [self-hosted, exe-dev]` only to default-branch events (`workflow_dispatch`, `schedule`, `push` on `main`, or `pull_request_target`).
- **Private repositories:** You can also use `RUNNER_EPHEMERAL=true` with `bun run fork` so each runner VM executes one job, deregisters itself, and is replaced by a clean fork from the base VM.
- **npm publishing:** Keep `npm publish --provenance` on GitHub-hosted runners, because npm Trusted Publishing OIDC provenance does not accept self-hosted runners.

## Commands

Set `EXE_API_KEY` (or `EXE_SSH_KEY_FILE`) and `GITHUB_REPOSITORY` (with `gh` authenticated to mint short-lived runner tokens):

```sh
# Single-step: create a VM, install runner + beachside CLI, register and start systemd service
bun run --cwd recipes/exe-dev-runner provision

# Or prepare a reusable base VM once and fork runners from it
bun run --cwd recipes/exe-dev-runner base
bun run --cwd recipes/exe-dev-runner fork

# Inspect active runner VMs for this repository
bun run --cwd recipes/exe-dev-runner status

# Deregister and destroy all runner VMs (add --all to also remove the base VM)
bun run --cwd recipes/exe-dev-runner teardown
```

## Customization knobs

| Variable                 | Default           | Purpose                                                                      |
| ------------------------ | ----------------- | ---------------------------------------------------------------------------- |
| `RUNNER_ADAPTERS`        | `boxd,e2b`        | Beachside provider adapters pre-installed on the runner VM.                  |
| `RUNNER_LABELS`          | `exe-dev`         | Extra GitHub Actions runner labels (`exe-dev` is always included).           |
| `RUNNER_NAME`            | `exe-dev-<id>`    | Explicit runner name shown in GitHub Settings → Actions → Runners.           |
| `RUNNER_VERSION`         | `2.323.0`         | Pinned `actions/runner` release version.                                     |
| `RUNNER_EPHEMERAL`       | `false`           | Set `true` to pass `--ephemeral` so the runner handles one job and exits.    |
| `EXE_PLACEMENT`          | `default`         | `default` (shared plan pool) or `standalone` (dedicated per-second billing). |

## Run offline tests

```sh
bun test recipes/exe-dev-runner
```
