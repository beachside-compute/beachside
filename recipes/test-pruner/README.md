# Weekly test pruner (`boxd` + `vercel-labs/fx`)

A scheduled GitHub Actions janitor that runs [`vercel-labs/fx`](https://github.com/vercel-labs/fx) inside a [boxd](https://beachside.run/docs/providers/boxd/) microVM to audit a small slice of recent test files, remove clearly pointless tests, independently re-run the test suite, and open one small reviewable pull request.

- **Workflow:** [`.github/workflows/test-pruner.yml`](../../.github/workflows/test-pruner.yml) (weekly on Mondays at 09:00 UTC and via `workflow_dispatch`, gated on `vars.TEST_PRUNER_ENABLED == 'true'`).
- **Prompt:** [`PROMPT.md`](PROMPT.md) — edit directly or point `TEST_PRUNER_PROMPT` at your own file.

## How it stays safe

- **No GitHub write token in the sandbox.** The boxd microVM receives only a short-lived [credential broker](https://beachside.run/docs/credential-broker/) grant for the model gateway (plus an optional read-only GitHub grant for private repositories).
- **Host-enforced edit boundary.** Even if the agent edits a production source file, the script checks `git status --porcelain` against the allowed test file slice and rejects the patch.
- **Independent verification.** After `fx` exits, the script re-runs `TEST_PRUNER_TEST_COMMAND` itself before exporting the git patch.

## Customization knobs

| Variable                        | Default                                | Purpose                                                                 |
| ------------------------------- | -------------------------------------- | ----------------------------------------------------------------------- |
| `TEST_PRUNER_PROMPT`            | `recipes/test-pruner/PROMPT.md`        | Custom prompt file with your team's test-quality rubric.                |
| `TEST_PRUNER_SETUP_COMMAND`     | none                                   | Dependency/build step inside the sandbox (e.g. `bun install`).          |
| `TEST_PRUNER_TEST_COMMAND`      | `bun test`                             | Command run before and after pruning to verify the suite stays green.   |
| `TEST_PRUNER_FILES`             | recent test files (last 30 days)       | Optional comma- or newline-separated explicit list of test files.       |
| `TEST_PRUNER_LOOKBACK_DAYS`     | `30`                                   | Lookback window when discovering recently modified test files.          |
| `TEST_PRUNER_MAX_FILES`         | `8`                                    | Maximum candidate test files per weekly run.                            |
| `TEST_PRUNER_MAX_PRUNES`        | `5`                                    | Maximum tests allowed to be removed in one PR.                          |
| `TEST_PRUNER_GATEWAY`           | `kilo`                                 | `kilo`, `openrouter`, or `vercel` (Vercel AI Gateway).                  |
| `TEST_PRUNER_MODEL`             | `deepseek/deepseek-v4.1-flash-1017`    | Model ID passed to `fx ask --model`.                                    |
| `TEST_PRUNER_NETWORK_ALLOW`     | open internet                          | Optional comma-separated host allowlist for boxd's native egress rules. |
| `FX_VERSION`                    | latest                                 | Optional pinned `fx` release version passed to `fx.sh/setup.sh`.        |

## Run offline tests

```sh
bun test recipes/test-pruner
```

## Run locally

Set `BOXD_API_KEY`, `BOXD_ORG`, `BEACHSIDE_BROKER_URL`, `BEACHSIDE_BROKER_ISSUER_KEY`, and `GITHUB_REPOSITORY`, then run:

```sh
bun run --cwd recipes/test-pruner start
```
