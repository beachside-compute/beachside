---
title: Use Beachside Cloud with recipes
description: Keep your OpenRouter key in Beachside Cloud and give Pi temporary access from a GitHub Actions workflow.
---

The [PR reviewer](/docs/recipes/pr-review/) and [issue triager](/docs/recipes/issue-triager/) can use the same OpenRouter connection. Keep the prompt, trigger and GitHub token in your existing workflow. The credential broker holds your OpenRouter key and gives each sandbox a temporary token.

## Connect OpenRouter once

In Beachside Cloud, open **Credentials → Connections** and [add OpenRouter](/docs/cloud/credentials/#connect-a-service). Save the connection ID. We'll use `reviews-router` below. Keep `FREESTYLE_API_KEY` in GitHub Actions.

## Authorize the runner

### PR reviewer

[Trust the workflow](/docs/cloud/workflows/#trust-the-workflow) for `pi-review.yml` on the default branch, with the `pull_request_target` event and your OpenRouter connection. Add `id-token: write` to the existing permissions. GitHub uses OpenID Connect (OIDC) to prove which workflow is running. You don't need a Beachside secret in Actions.

### Issue triager

Beachside doesn't support GitHub OIDC for the `issues` event yet. If you can't give the runner an org token, use the [standalone recipe](/docs/recipes/issue-triager/).

For a trusted repository, you can use a [developer org token](/docs/cloud/tokens/#issue-and-revoke-an-org-token). It has broader access than a single workflow or connection. Save it as an Actions secret named `BEACHSIDE_TOKEN`. Add this line to the job's `env` alongside `FREESTYLE_API_KEY`. Keep it on the runner. Never pass it to the sandbox with `--env`.

```yaml
BEACHSIDE_TOKEN: ${{ secrets.BEACHSIDE_TOKEN }}
```

## Give Pi a temporary grant

Make these edits in either Pi workflow.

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

The broker supplies `OPENROUTER_BASE_URL` and a temporary `OPENROUTER_API_KEY`. Trigger the recipe and check **Credentials → Grants**. The CLI revokes the grant when it removes the sandbox. If the runner disappears, the grant expires after 15 minutes.

## Other options

- To broker GitHub access too, use the [PR reviewer with GitHub and model grants](https://github.com/beachside-compute/beachside/tree/main/examples/pr-review/portable). It also supports a self-hosted broker.
- [Code Gardener](/docs/recipes/code-gardener/) uses fx and Vercel AI Gateway. Keep its `AI_GATEWAY_API_KEY`. GitHub OIDC supports `schedule` and `workflow_dispatch` as [separate trusted events](/docs/cloud/workflows/).
