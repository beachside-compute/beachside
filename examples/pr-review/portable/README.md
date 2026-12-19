# Review PRs with Pi and a credential broker

**Just want Pi to review PRs?** [Set up the one-file workflow](https://beachside.run/docs/recipes/pr-review/). It uses two GitHub Actions secrets. For Beachside Cloud, [copy the one-file reviewer with tracing](https://beachside.run/docs/recipes/cloud-pr-review/).

Use this version if you want to keep your OpenRouter key out of the sandbox. It requires [Beachside Cloud](https://beachside.run/docs/cloud/workflows/) or a [self-hosted broker](https://beachside.run/docs/credential-broker/). GitHub Actions uses [OIDC](https://beachside.run/docs/cloud/workflows/) to request temporary access for each run. Pi reviews the code, then the runner posts the review and checks the commit.

## Set it up

1. Add `FREESTYLE_API_KEY` to your repository's Actions secrets. Connect GitHub and OpenRouter to the broker. GitHub needs read access to code and permission to write PR reviews.
2. From your repository, run `beachside workflow inspect OWNER/REPO --json`. Find the GitHub and OpenRouter connection IDs. For a self-hosted broker, add `--broker NAME` to each Beachside command.
3. Copy [workflow.yml](https://github.com/beachside-compute/beachside/blob/main/examples/pr-review/portable/workflow.yml) to `.github/workflows/pr-review.yml`. Copy `main.ts`, `review.ts`, `sandbox.ts`, `review.test.ts`, `package.json`, `bun.lock` and this README to `.github/beachside/pr-review/`.
4. In the workflow, set the broker URL, audience and both connection IDs. Set `REVIEW_LOGIN` to the GitHub account that will post reviews. Pick an OpenRouter model with tool support. Merge the files into your default branch.
5. Authorize this workflow to use the two connections. Replace the repository and IDs below with yours.

```sh
beachside workflow trust acme/web pr-review.yml --event pull_request_target \
  --integration github-42 --integration reviews-router --github-access pr-review --json
```

Check the repository and permissions. The hosted preset also grants **issues write**. If the result says `create`, repeat the command with `--apply PLAN_ID` using the returned plan ID. Keep the receipt. If it says `unchanged`, you're done. [More about workflow permissions](https://beachside.run/docs/cli/cloud/#add-a-missing-rule).

## Try it

Open a PR from a branch in the same repository against your default branch. Look for a review from `REVIEW_LOGIN` on the latest commit. On public repositories, check that [GitHub allows this workflow to use pull_request_target](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target).

To review new pushes too, add `synchronize` to `pull_request_target.types`. Keep the workflow on the default branch. Only the sandbox checks out PR code.

<details>
<summary>Testing, costs and troubleshooting</summary>

Run the offline tests from a separate directory with Bun 1.4.4.

```sh
copy=$(mktemp -d)
cp .github/beachside/pr-review/{*.ts,package.json,bun.lock} "$copy/"
(cd "$copy" && bun install --frozen-lockfile --ignore-scripts && bun test review.test.ts)
```

GitHub Actions and Freestyle both bill for time while Pi runs. OpenRouter bills for model use. Set a spending limit on the key. A sandbox or grant left behind after an interruption expires within 30 minutes.

If a run fails while posting, check the PR before trying again. GitHub may already have received the review. For a DeepSeek Flash output limit, set the Actions variable `PR_REVIEW_OUTPUT_LIMIT_RETRY` to the run ID and next attempt, such as `12345:2`. Rerun the job, then remove the variable. That attempt disables reasoning to leave room for the review.

</details>

## Turn it off

Set `PR_REVIEW_ENABLED` to `false` in Actions variables. To uninstall, let active jobs finish and remove the copied files. Only remove a broker rule if you created it for this workflow and nobody else uses it.
