# Beachside PR review

This directory is the reviewer's source. The trusted entrypoint is `.github/workflows/pr-review.yml`. It runs `main.ts` on the default branch, uses GitHub Actions OIDC to obtain short-lived credential broker grants and starts a Freestyle sandbox. Git tracks your edits. No Beachside checkout, image builder, scheduled job or long-lived broker key is needed.

## Install in a consumer repository

1. Inspect the target's existing workflows first. Keep any local edits. Use `gh repo view --json nameWithOwner,defaultBranchRef` and `beachside workflow inspect OWNER/REPO --json` on the operator machine. Choose a GitHub connection covering the repo with contents read and pull requests write and an enabled integration of kind `openrouter`. A custom ID is fine. For a self-hosted broker use `--broker NAME`, check issuer permissions and scope the GitHub token itself to this repository with contents read and pull requests write.
2. Check that `FREESTYLE_API_KEY` is available to this repository in Actions. A local provider profile cannot establish this. Ask an authorized operator to supply missing access directly in GitHub. Agree on the model and on sending changes to OpenRouter.
3. Copy `main.ts`, `review.ts`, `sandbox.ts`, `review.test.ts`, `package.json`, `bun.lock` and this README into `.github/beachside/pr-review/`. Copy `workflow.yml` to `.github/workflows/pr-review.yml`. Set the broker HTTPS origin and audience, both integration IDs, model and expected publishing account in the workflow. Use the GitHub App bot login or the self-hosted token owner's login. These are public settings. Never put keys here.
4. Preview the single rule below with the actual repository and integration IDs. Check the returned org, repository IDs, default branch and scope. The hosted `pr-review` preset requests **issues write** alongside pull requests write and contents/metadata read. This reviewer does not use issue writes. If the extra permission is unacceptable, stop before granting trust. A first self-hosted rule may also need `--audience` and switches broker workflow administration from deployment to runtime.
5. Submit the files through normal review. An open setup PR means **pending**. Once the trusted files are on the default branch, add only a missing, authorized rule by repeating the preview with `--apply PLAN_ID`. Record the `created` response with the setup change. Reuse `unchanged` rules. Resolve conflicts with the operator. On a public repository check the [Actions policy for this workflow](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target).

```sh
beachside workflow trust acme/web pr-review.yml --event pull_request_target \
  --integration github-42 --integration reviews-router --github-access pr-review --json
```

## Change when it runs

The initial event types are `opened` and `ready_for_review`. To review new commits too, add `synchronize` to the existing `pull_request_target.types` list. Keep the same workflow path, ref, event and integration IDs. No new trust is needed. Retain the default-branch, same-repo, non-draft and author checks. Keep the Actions checkout on the trusted default branch. Only the sandbox may fetch PR code.

## Verify

Run the offline checks with Bun 1.4.4 from a clean directory outside any parent workspace. They use fixtures for GitHub, grants, Pi output and the sandbox.

```sh
copy=$(mktemp -d)
cp .github/beachside/pr-review/{*.ts,package.json,bun.lock} "$copy/"
(cd "$copy" && bun install --frozen-lockfile --ignore-scripts && bun test review.test.ts)
```

With authorization, open an eligible PR or mark a draft ready. Inspect the job's `verified` or `existing` result. Check the review ID, login, submitted state, marker and commit against the current PR head yourself.

```sh
gh pr view 27 --json headRefOid,isDraft
gh api --paginate repos/{owner}/{repo}/pulls/27/reviews \
  --jq '.[] | {id,author:.user.login,state,commit_id,html_url,marked:(.body // "" | contains("<!-- beachside:pr-review:"))}'
```

For `synchronize`, push twice quickly and redeliver the final event. Expect one review for the final SHA. Jobs for the same PR and SHA serialize. Older jobs poll for a changed head during analysis. One failed poll is tolerated. Two consecutive failures stop analysis. The publisher checks for a prior review and rechecks eligibility immediately before posting. GitHub cannot atomically check the head and publish. A concurrent push can still make a review outdated. The review is attached to its exact SHA.

`sandbox.ts` fetches the event commits, generates a diff and revokes the checkout grant before starting Pi with read-only tools and a model-only grant. The runner validates the draft and posts one COMMENT with a separate GitHub grant. It never approves or merges a PR. Empty or malformed output fails. If a POST loses its reply, the runner gets a separate 15-second window to check reviews, including after a work timeout. An unconfirmed result fails as unknown. Inspect GitHub before rerunning, especially after interruption, a permission error, or a change of bot login. The job never prints raw guest output.

## Cost, interruptions and removal

Pi requests up to 8,192 output tokens per call. For `deepseek/deepseek-v4.1-flash-1017`, the reviewer requests low reasoning effort on OpenRouter to leave room for the draft. Other model IDs use their own reasoning defaults.

If the model reaches the output limit, check for an existing review on the same commit. If none was posted, you can set the repository Actions variable `PR_REVIEW_OUTPUT_LIMIT_RETRY` to the [run ID and next attempt](https://docs.github.com/en/actions/reference/workflows-and-actions/variables#default-environment-variables) separated by a colon. For example, `12345:2` selects only attempt 2 of run 12345. Re-run the failed job and remove the variable. Only that re-run asks the DeepSeek model above to use `reasoning.effort` of `none`. This can reduce review depth but leaves room for the draft within the same limit. The runner still validates the draft and verifies publication.

The runner stays active while the VM runs. Record job time from Actions and compare the logged `sandboxScopeSeconds` with provider billing. As an estimate before allowances, five billable [Linux runner minutes](https://docs.github.com/en/billing/reference/actions-runner-pricing) cost $0.030. Five overlapping [Freestyle](https://www.freestyle.sh/docs/vms/pricing-and-limits) minutes at 2 vCPUs and 4 GiB cost about $0.011 for CPU and memory. Add storage, transfer and model usage. Superseded jobs can overlap. Set a spend limit on the model key.

The job budgets 26 minutes for work inside a 30-minute timeout. It attempts grant revocation and VM destruction on failure or cancellation using separate cleanup budgets. A failed checkout grant revocation stops the run before model work. Cleanup warnings after publication preserve its verified or unknown outcome. If the runner vanishes, the VM and publisher grant expire within 30 minutes of creation, the checkout grant in five and the model grant in twenty. Inspect the logged sandbox ID and `beachside.pr-review` run ID label in Freestyle if cleanup is unclear. Check the broker for unexpired grants. Do not delete other sandboxes by name.

To stop new runs set the Actions variable `PR_REVIEW_ENABLED` to `false` or disable the workflow. Wait for existing runs and verify cleanup. Check Git history and current workflow trust. Remove only the exact unchanged, unshared rule with a recorded `created` result, using the org Credentials page or the self-hosted broker administrator. Keep reused, changed or uncertain rules. Remove the workflow and reviewer files through a reviewed Git diff, preserving local work and shared credentials.
