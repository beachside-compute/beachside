# Review pull requests with Pi

For a first review, [copy the one-file Pi workflow](../recipes/pi-review.yml) and [add two Actions secrets](https://beachside.run/docs/recipes/pr-review/). For brokered GitHub and OpenRouter access and end-to-end tracing, use the [one-file Cloud workflow](../recipes/pr-review.yml) and [setup guide](https://beachside.run/docs/recipes/cloud-pr-review/). For a self-hosted broker, see [PR reviews with a credential broker](portable/README.md).

Beachside's own [workflow](../../.github/workflows/pr-review.yml) runs [the TypeScript SDK recipe](../recipes/review.ts). See [its setup guide](https://beachside.run/docs/recipes/sdk-pr-review/).

## Shared reviewer for Cloud and the credential broker

The rest of this page describes the original [shared runner](review.ts) used by the Cloud and credential broker repositories.

The GitHub Actions workflow reviews each pull request when it is opened ready for review, or when a draft is marked ready. Pi runs in a Freestyle sandbox, reads the change in a clone of the repository without building or running it, and posts one comment-only review: a brief summary plus an inline comment on each line it has a finding about.

The repository holds no GitHub or model keys. The job asks the [credential broker](https://beachside.run/docs/credential-broker/) for a grant with its own GitHub Actions OIDC token. The grant lets `git` and `gh` in the sandbox reach GitHub, and Pi reach the model gateway, through the broker. The only secret in the repository is the Freestyle API key, which stays on the runner.

- Call [`review.ts`](review.ts) from the consuming repository’s workflow.
- [`.github/workflows/pr-review-maintenance.yml`](../../.github/workflows/pr-review-maintenance.yml) runs [`image.ts`](image.ts) weekly and [`sweep.ts`](sweep.ts) hourly.

## When it runs

The review job runs on `pull_request_target` for `opened` and `ready_for_review`, only when all of these hold:

- the repository variable `PR_REVIEW_ENABLED` is `true`;
- the pull request is not a draft;
- the pull request comes from this repository, never a fork;
- its author is an `OWNER`, `MEMBER` or `COLLABORATOR` of the repository.

`pull_request_target` runs the workflow from the default branch, so a pull request cannot change the workflow or the scripts. The job checks out only the default branch. The pull request is cloned inside the sandbox, through the broker. A pull request is reviewed when it becomes ready for review; later pushes do not start another review. Marking it ready again after it went back to draft starts a new review, which cancels one still running for the same pull request.

## What the review does

1. Connects to Freestyle with the newest prepared image, or the plain `freestyle/ubuntu-sm` base when there is none.
2. Creates a sandbox with a 30-minute Freestyle lifetime and a 30-minute grant for the GitHub and model integrations.
3. Installs Git, GitHub CLI, Node and Pi if the image does not have them already.
4. Clones the repository, fetches the base branch and `refs/pull/<n>/head`, and checks out the head.
5. Writes Pi's `models.json` inside the sandbox from the grant's base URL. Pi reads the grant token from the environment.
6. Runs `pi --print` with the `read`, `bash`, `grep`, `find` and `ls` tools and asks for exactly one comment-only review, with a short summary and inline comments, which Pi posts with `gh api`.
7. Passes when Pi exits 0 and the sandbox is cleaned up; the review Pi posts is the output.
8. Destroys the sandbox, which also revokes the grant.

## Logs

The job log shows the steps, Pi's exit code and how much it printed, but not what Pi printed. The review on the pull request is the output. A pull request could talk Pi into printing its environment, which holds the grant token, and Actions logs of a public repository are public. When Pi fails, the log shows the last 20 lines of its stderr. Anything shaped like a grant, trace ingest token, GitHub token or model key (`bsg_`, `bsi_`, `github_pat_`, `ghp_`, `sk-`) is blanked out of everything logged.

Set `PR_REVIEW_DEBUG` to `true` to print Pi's full output, still with those shapes blanked out. Turn it off again afterwards.

Set `BEACHSIDE_TRACES=1` (with `BEACHSIDE_TOKEN` or trusted GitHub Actions OIDC) to export Beachside SDK spans and Pi model/tool spans (via [`@beachside/pi-otel`](../../packages/pi-otel/)) to Beachside Cloud.

The log is not the only way out: Pi could also be talked into writing the token in the review, or sending it over the network. That is why the grant only reads code, posts reviews and calls the model, and expires after 30 minutes. A spend limit on the gateway key caps the rest.

## Model gateway

The reviewer allows up to 8,192 output tokens per model call. With `deepseek/deepseek-v4.1-flash-1017` on OpenRouter, it requests [low reasoning effort](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) to leave room for tool calls and the review. Other models and Kilo keep their existing reasoning settings.

If Pi reports an output limit, confirm that no review was posted before re-running the job. To reserve the response for tools and findings, set the repository Actions variable `PR_REVIEW_OUTPUT_LIMIT_RETRY` to the [run ID and next attempt](https://docs.github.com/en/actions/reference/workflows-and-actions/variables#default-environment-variables) separated by a colon. For example, `12345:2` selects only the second attempt of run 12345. Re-run the failed job and remove the variable. On that attempt the DeepSeek Flash model above requests `reasoning.effort` of `none`, which can reduce review depth. All other attempts keep low effort. The workflow never retries on its own.

The default is Kilo AI Gateway with `deepseek/deepseek-v4.1-flash-1017`. Set the repository variable `PR_REVIEW_GATEWAY` to `openrouter` to use OpenRouter instead, and `PR_REVIEW_MODEL` to pick another model ID. Both gateways are broker integrations: the grant sets `KILO_BASE_URL` and `KILO_API_KEY`, or `OPENROUTER_BASE_URL` and `OPENROUTER_API_KEY`, in every command. The repository variables `PR_REVIEW_GATEWAY_INTEGRATION` and `PR_REVIEW_GITHUB_INTEGRATION` override the integration IDs, which default to `kilo` (or `openrouter`) and `github-review`. A gateway that is an HTTP endpoint sets variables named after its ID, so `kilo-gateway` sets `KILO_GATEWAY_BASE_URL`.

## Leaks

Every resource expires on its own, so cleanup steps are a backup:

| Resource | Expiry | Active cleanup |
| --- | --- | --- |
| Sandbox | Freestyle deletes it 30 minutes after creation. | Destroyed when the review ends, even after a failure. The hourly sweep destroys any sandbox labelled `beachside.pr-review` that is older than an hour. |
| Grant | Broker expiry after 30 minutes. | Revoked when the sandbox is destroyed. |
| Image snapshot | Freestyle deletes it 8 days after capture. | Replaced weekly. |
| Image build sandbox | Freestyle deletes it 30 minutes after creation. | Destroyed after capture; also covered by the sweep. |

The review job has a 30-minute timeout. A runner that disappears mid-job leaves only resources that expire within 30 minutes.

## Set up

### 1. Broker integrations

Add a GitHub integration backed by a fine-grained personal access token for the repositories to review, with **Contents: read** and **Pull requests: write** only. That lets the agent clone and post reviews, but not push or merge. Reviews appear as the token's owner, so a dedicated bot account reads best.

```sh
beachside broker integration create github-review --provider github --secret-stdin --allow-issue < /secure/path/review-token
```

Add Kilo AI Gateway with `beachside broker integration setup`, choose Kilo AI Gateway, and keep the ID `kilo`. For OpenRouter, the existing `openrouter` integration works.

### 2. Trust this workflow

Add the workflow to `githubActions` in the broker's `BROKER_CONFIG` and deploy the broker again. Pick an audience unique to the deployment. For this repository:

```json
{
  "githubActions": {
    "audience": "https://broker.example.com/github-actions",
    "workflows": [
      {
        "repositoryId": "1388434225",
        "repositoryOwnerId": "353477479",
        "repository": "beachside-compute/beachside",
        "ref": "refs/heads/main",
        "workflowRef": "beachside-compute/beachside/.github/workflows/pr-review.yml@refs/heads/main",
        "event": "pull_request_target",
        "integrations": ["github-review", "kilo", "openrouter"]
      }
    ]
  }
}
```

Run `beachside broker issuer allow github-review kilo openrouter` if the issuer may not grant them yet, and `beachside broker config show` to check what the deployed broker trusts. See [GitHub Actions](https://beachside.run/docs/credential-broker/github/#github-actions). Integrations under other IDs, such as the `github-<installation id>` a Beachside Cloud org gets from its GitHub App or a custom endpoint named `kilo-gateway`, go in `integrations` and `issuer allow` under those IDs, and in the `PR_REVIEW_GITHUB_INTEGRATION` and `PR_REVIEW_GATEWAY_INTEGRATION` variables below.

### 3. Repository settings

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `FREESTYLE_API_KEY` | A Freestyle API key. |
| Secret | `BEACHSIDE_TOKEN` | Optional: a Beachside Cloud org API token, so review sandboxes show in the org's fleet. |
| Variable | `BEACHSIDE_BROKER_URL` | The broker's HTTPS origin. |
| Variable | `BEACHSIDE_BROKER_AUDIENCE` | The `audience` from the policy above. |
| Variable | `PR_REVIEW_ENABLED` | `true` to turn reviews, images and sweeps on. |
| Variable | `PR_REVIEW_GATEWAY` | Optional: `kilo` (default) or `openrouter`. |
| Variable | `PR_REVIEW_MODEL` | Optional: a model ID; defaults to `deepseek/deepseek-v4.1-flash-1017`. |
| Variable | `PR_REVIEW_DEBUG` | Optional: `true` to print Pi's full output in the job log. |
| Variable | `PR_REVIEW_GITHUB_INTEGRATION` | Optional: the GitHub integration's ID; defaults to `github-review`. |
| Variable | `PR_REVIEW_GATEWAY_INTEGRATION` | Optional: the gateway integration's ID; defaults to `kilo` or `openrouter`. |

On a public repository, GitHub also blocks `pull_request_target` until an Actions policy allows it; without one the review fails before its first step. Under the organization's **Actions** > **Policies**, create an active policy that targets this repository and the workflow pattern `.github/workflows/pr-review.yml`, with **Restrict events** allowing `pull_request_target`. See [GitHub's guidance](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target).

Then run **PR review maintenance** once by hand to build the first image. Reviews still work before it exists; they install the tools at the start, which takes longer.

## Images

`image.ts` boots `freestyle/ubuntu-sm`, installs Git and GitHub CLI from apt (GitHub's signed repository for `gh`), Node 24 from its checksummed release tarball, and Pi from npm at a pinned version, then captures a Freestyle snapshot with an 8-day retention. The retention is a day longer than the weekly schedule, so each repo holds one image most of the time. Every repo that runs the reviewer builds its own image on the same Freestyle account, and the account caps how many snapshots it can hold, so a longer retention makes the last repo's build fail with `429 LIMIT_EXCEEDED`. The snapshot ID goes into the Actions cache as `pr-review-image-<run>`, and review jobs restore the newest one. When the cached snapshot has expired, the review falls back to the base image and installs the tools itself. A version change in [`shared.ts`](shared.ts) makes older images reinstall until the next build. On November 21, 2026, a live build took 49 seconds, and a sandbox created from the snapshot was ready with no reinstall in under a second.

## Run it locally

Outside Actions, set `BEACHSIDE_BROKER_ISSUER_KEY` instead of the audience, plus `GITHUB_REPOSITORY`, `PR_NUMBER`, `PR_BASE_REF` and `FREESTYLE_API_KEY`, and run `bun run --cwd examples pr-review`. The review is posted for real.

## Test

```sh
bun test examples/pr-review
```

The tests drive the review against a scripted sandbox: the install check, the clone, Pi's command line and environment, and the posted-review check. They also run the guest `models.json` writer under Node and check the sweep's selection. They make no provider, broker or model calls.
