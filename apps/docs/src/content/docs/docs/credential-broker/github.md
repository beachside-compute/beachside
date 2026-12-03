---
title: GitHub access
description: Let sandboxes clone, push and call the GitHub API through the credential broker, including from GitHub Actions.
---

A GitHub integration holds a GitHub token in the broker. Sandboxes with a grant for it use `git` and `gh` as usual, while the broker adds the real token to each request.

The commands here use the [`beachside` CLI](/docs/credential-broker/cli/) connected to your broker. Without it, use [`beachside-broker`](/docs/credential-broker/quickstart/#use-it-from-somewhere-else) with the same commands.

## Add a GitHub integration

Use a token with only the repositories and permissions the sandbox should have, such as a fine-grained personal access token. Read it from a protected file so it never appears in your shell history.

```sh
beachside broker integration create github --provider github --secret-stdin --allow-issue < /secure/path/github-token
```

`--allow-issue` lets the issuer grant it right away. A broker can hold several GitHub integrations, such as `github` and `github-tools`, but each grant uses one.

## Use it in a sandbox

```sh
beachside create --name agent --network internet --grant github
```

From the SDK, pass `broker.sandbox({ integrations: ["github"] })`. The sandbox image needs Git, and GitHub CLI if you use `gh`.

- **Git** sends HTTPS URLs under `https://github.com/` through the broker. `git clone https://github.com/owner/repo` works unchanged.
- **GitHub CLI** gets `GH_HOST` set to the broker host and `GH_ENTERPRISE_TOKEN` set to the grant. A `gh` host you selected explicitly, such as `github.com`, takes precedence over `GH_HOST`, so use `gh api --hostname "$GH_HOST"` or `--repo "$GH_HOST/owner/repo"` when in doubt.
- The broker forwards the GitHub routes that Git and common `gh` commands use. The upstream token decides which repositories the sandbox can read or write. [Supported routes](https://github.com/beachside-compute/credential-broker/blob/main/services/credential-broker/README.md#use-the-gateways).

For repositories owned by the GitHub account named `gateway`, include the `.git` suffix, as in `https://github.com/gateway/project.git`, because `/gateway/` paths belong to the broker's model gateways.

## GitHub Actions

A workflow can issue grants with its own OIDC token, so there is no long-lived secret in the repository. The broker accepts only trusted workflows and only for integrations that both the workflow policy and the administrator's allowlist permit.

1. With Broker Worker v0.5.0 or later, use `beachside-broker` from `@beachside/credential-client` v0.7.0 or later. Set `BEACHSIDE_BROKER_URL` and `BEACHSIDE_BROKER_ADMIN_KEY` for the broker you want to configure, then add the workflow. The policy takes effect without a redeploy. For a hosted tenant, use the tenant URL and admin key, and set `--audience` to `beachside-broker:<id>`.

   ```sh
   beachside-broker workflow add example-org/review-service review.yml github openrouter \
     --event push --audience https://broker.example.com/github-actions
   ```

   You can also seed the policy with `BROKER_CONFIG.githubActions`. The first `workflow add` or `workflow delete` copies the policy to the broker's registry, which becomes the active source. [Workflow policy reference](https://github.com/beachside-compute/credential-broker/blob/main/services/credential-broker/README.md#authenticate-grant-issuance).

2. Allow the same integrations for issuance if needed with `beachside-broker issuer allow github openrouter`.
3. Run `beachside-broker workflow list` to verify the policy. Use `beachside-broker workflow delete example-org/review-service review.yml --event push` to remove this workflow entry later.
4. Give the job `permissions: { id-token: write }`, install the client with `npm install @beachside/credential-client`, and request grants on the runner:

   ```ts
   import { createCredentialBroker, githubActionsOidc } from "@beachside/credential-client";

   const broker = createCredentialBroker({
     url: process.env.BEACHSIDE_BROKER_URL!,
     auth: githubActionsOidc({
       audience: "https://broker.example.com/github-actions",
       env: process.env,
     }),
   });
   ```

Keep pull-request code out of the job that requests grants, and run it inside the sandbox instead. That matters most for `pull_request_target` and `workflow_run` events.
