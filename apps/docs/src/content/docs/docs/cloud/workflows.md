---
title: GitHub Actions
description: Trust a specific GitHub workflow to report sandboxes and use selected Cloud integrations through OIDC.
---

A trusted GitHub Actions job can report sandboxes to [Fleet](/docs/cloud/fleet/) with its repository and run details and request grants for approved integrations. Cloud exchanges GitHub's OIDC token for a short-lived workflow credential. The job still needs access to its sandbox provider.

## Trust the workflow

1. As an owner or developer, [link the GitHub installation](/docs/cloud/credentials/) covering the repository. Add any model connection the job needs.
2. On your machine, sign in to the target org, unset `BEACHSIDE_TOKEN` and run `beachside workflow inspect acme/web --json` with your repository. Check installation permissions, integration IDs and existing trust.
3. Under **Credentials → Connections → GitHub Actions**, trust the intended repository, workflow and event. Select only the integrations the job needs. You can also [preview and apply a rule with the CLI](/docs/cli/cloud/#add-a-missing-rule) using an authenticated GitHub CLI. A job cannot authorize itself.

## Opt in from CI

Add the following to the trusted job, preserving any other required permissions. Replace `acme` with your org slug. Setting `BEACHSIDE_ORG` opts in and selects the org when a repository belongs to several.

```yaml
permissions:
  contents: read
  id-token: write
env:
  BEACHSIDE_ORG: acme
```

Remove any static `BEACHSIDE_TOKEN` from the job to use OIDC. Run the [CI example](/docs/cli/ci/) and check Fleet history. If a grant fails, compare the integration ID with the rule and verify GitHub App access. Edit or remove the trust rule when the workflow changes.

See [Cloud authentication in CI](/docs/cli/cloud/#in-ci) for other opt-ins and the [PR reviewer with a credential broker](/docs/recipes/pr-review/#use-a-credential-broker) for a working application.
