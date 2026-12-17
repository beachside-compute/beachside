# Daily Dependabot PR batcher (`Upstash Box` + `Pi`)

A scheduled GitHub Actions janitor that merges open Dependabot pull requests into one batched PR using [Pi](https://github.com/earendil-works/pi) inside an ephemeral [Upstash Box](https://beachside.run/docs/providers/upstash-box/) sandbox.

Unlike static `dependabot.yml` groups (where one broken update blocks the whole group), Pi merges candidate PRs one by one, resolves lockfile conflicts, verifies the test suite, and bisects out any breaking bump with an explanation while keeping the rest of the batch green.

- **Workflow:** [`.github/workflows/dependabot-batch.yml`](../../.github/workflows/dependabot-batch.yml) (daily at 08:00 UTC and via `workflow_dispatch`, gated on `vars.DEPENDABOT_BATCH_ENABLED == 'true'`).
- **Prompt:** [`PROMPT.md`](PROMPT.md) — edit directly or set `DEPENDABOT_BATCH_PROMPT` to your own file.

## How it stays safe

- **No GitHub write credentials in the sandbox.** Dependency `postinstall` scripts and tests run inside an ephemeral Upstash Box with only a short-lived [credential broker](https://beachside.run/docs/credential-broker/) grant for the model gateway (plus an optional read-only GitHub grant for private repositories).
- **Idempotent daily runs.** The PR body embeds a fingerprint comment (`<!-- dependabot-batch: ... -->`) of candidate PR numbers and head SHAs; unchanged days exit during preflight without starting a sandbox.
- **Independent verification.** After Pi finishes, the script re-runs `DEPENDABOT_BATCH_SETUP_COMMAND` and `DEPENDABOT_BATCH_TEST_COMMAND` itself before exporting the git patch.

## Customization knobs

| Variable                           | Default                               | Purpose                                                                      |
| ---------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------- |
| `DEPENDABOT_BATCH_PROMPT`          | `recipes/dependabot-batch/PROMPT.md`  | Custom prompt file controlling merge/conflict/bisect rules.                  |
| `DEPENDABOT_BATCH_SETUP_COMMAND`   | `npm install`                         | Dependency/lockfile regeneration command (e.g. `bun install`).               |
| `DEPENDABOT_BATCH_TEST_COMMAND`    | `npm test`                            | Verification command (e.g. `bun run check && bun test`).                     |
| `DEPENDABOT_BATCH_MIN_PRS`         | `2`                                   | Minimum open Dependabot PRs required before starting a batch run.            |
| `DEPENDABOT_BATCH_MAX_PRS`         | `10`                                  | Maximum Dependabot PRs attempted in a single batch.                          |
| `DEPENDABOT_BATCH_IGNORE_LABEL`    | none                                  | Skip Dependabot PRs carrying this label (e.g. `do-not-batch`).               |
| `DEPENDABOT_BATCH_BRANCH`          | `janitor/dependabot-batch`            | Branch name for the rolling batched PR.                                      |
| `DEPENDABOT_BATCH_GATEWAY`         | `kilo`                                | `kilo` or `openrouter` via the credential broker.                            |
| `DEPENDABOT_BATCH_MODEL`           | `deepseek/deepseek-v4.1-flash-1017`   | Model ID passed to `pi --model`.                                             |
| `DEPENDABOT_BATCH_NETWORK_ALLOW`   | open internet                         | Optional comma-separated host allowlist for Upstash Box egress policy.       |

## Run offline tests

```sh
bun test recipes/dependabot-batch
```

## Run locally

Set `UPSTASH_BOX_API_KEY`, `BEACHSIDE_BROKER_URL`, `BEACHSIDE_BROKER_ISSUER_KEY`, and `GITHUB_REPOSITORY` (with `gh` authenticated), then run:

```sh
bun run --cwd recipes/dependabot-batch start
```
