---
title: Use Beachside Cloud with recipes
description: Keep your OpenRouter key in Beachside Cloud and give Pi temporary access from a GitHub Actions workflow.
---

Use GitHub Actions OIDC to give the [issue triager](/docs/recipes/issue-triager/) or [PR reviewer](/docs/recipes/pr-review/) a 15-minute OpenRouter grant. The broker keeps your model key. Actions needs neither a Beachside org token nor an OpenRouter key.

For a new reviewer with brokered GitHub access and tracing, [copy the Cloud PR workflow](/docs/recipes/cloud-pr-review/).

## Connect OpenRouter once

In Beachside Cloud, open **Credentials → Connections** and [add OpenRouter](/docs/cloud/credentials/#connect-a-service). Save the connection ID. We'll use `reviews-router` below. Link the GitHub installation that covers your repository.

## Authorize the runner

[Trust the workflow](/docs/cloud/workflows/#trust-the-workflow) on the default branch for the event below. Select only your OpenRouter connection. Keep GitHub's built-in job token for posting and `FREESTYLE_API_KEY` on the runner.

### Issue triager

Trust `.github/workflows/issue-triager.yml` for `issues`. GitHub's OIDC token omits the action, label and issue state. Keep `types: [labeled]` and the job's checks for the `research` label and an open issue in the workflow.

In a public repository, restrict who can start a paid run. For example, add `&& contains(fromJSON('["alice","bob"]'), github.actor)` to the job's `if` condition, replacing the names with your maintainers. On a label event, `github.actor` is the person who added the label.

To [preview the rule from your machine](/docs/cli/cloud/#add-a-missing-rule), substitute your repository and connection ID.

```sh
beachside workflow trust acme/web issue-triager.yml --event issues --integration reviews-router --json
```

If the preview says `create`, verify the scope and repeat with `--apply <plan-id>`.

### PR reviewer

Trust `.github/workflows/pi-review.yml` for `pull_request_target`.

## Give Pi a temporary grant

Add `id-token: write` to the existing workflow permissions. Keep `contents: read` and the job's write permission (`issues: write` for the triager). Remove any `BEACHSIDE_TOKEN` from the job. If several Cloud orgs cover this repository, set `BEACHSIDE_ORG` to your org slug.

1. Remove the `OPENROUTER_API_KEY` entry from the step's `env` and its check at the start of `run`. Keep the Freestyle key check. Leave any shared repository secrets in place.
2. In `beachside run`, replace `--env OPENROUTER_API_KEY` with the following flags, using your connection ID.

   ```sh
   --broker cloud --grant reviews-router --grant-ttl 15m
   ```

3. Add `jq` to the sandbox's `apt-get install` line. Inside the sandbox command, just before launching Pi, point it at the broker.

   ```sh
   mkdir -p "$HOME/.pi/agent"
   jq -n "{providers: {openrouter: {baseUrl: env.OPENROUTER_BASE_URL}}}" > "$HOME/.pi/agent/models.json"
   ```

The broker supplies `OPENROUTER_BASE_URL` and a temporary `OPENROUTER_API_KEY`. Trigger the recipe and check **Credentials → Grants**. For the triager, add `research` to an open issue and check for a comment from **github-actions[bot]**. The CLI revokes the grant when it removes the sandbox. If the runner disappears, the grant expires after 15 minutes.

## Other options

- For a self-hosted broker, see the [reviewer with a separate posting step](https://github.com/beachside-compute/beachside/tree/main/examples/pr-review/portable).
- [Code Gardener](/docs/recipes/code-gardener/) uses fx and Vercel AI Gateway. Keep its `AI_GATEWAY_API_KEY`. GitHub OIDC supports `schedule` and `workflow_dispatch` as [separate trusted events](/docs/cloud/workflows/).
