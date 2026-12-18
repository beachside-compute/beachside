---
title: Credentials and grants
description: Connect a model, gateway or GitHub installation and give one sandbox temporary access.
---

Use the hosted [credential broker](/docs/credential-broker/) to let a sandbox make authorized requests without copying your long-lived key into it. A **connection** holds the org's integration settings. A **grant** gives one sandbox temporary access. The provider key used to create the sandbox stays on the machine running the CLI.

## Connect a service

As an owner or developer, open **Credentials → Connections**.

- Under **Models and gateways**, add Anthropic, OpenAI, OpenRouter or Google Gemini, or configure a custom HTTPS endpoint and headers. Save the integration ID. Open the connection to rotate secret values, review usage by other configurations or set per-grant request limits. To change a custom URL or header name, create a replacement connection.
- Under **GitHub**, install the GitHub App or link an existing installation. Choose the repositories it can access. The installation's permissions limit what a grant can do. For CI, also [trust the workflow](/docs/cloud/workflows/).

For credentials that let an application authenticate to Cloud itself, see the **API tokens** card under **Credentials → Connections** and the [API tokens guide](/docs/cloud/tokens/).

## Give a sandbox access

With a [configured provider](/docs/cloud/) that supports the required network access, replace `reviews-router` with your model integration ID and choose an unused sandbox name.

```sh
beachside create --name review-agent --network internet --broker cloud --grant reviews-router
```

The explicit `--broker cloud` selects your org's broker even if you have a self-hosted default. See [using grants from the CLI](/docs/credential-broker/cli/) and [model gateway configuration](/docs/credential-broker/model-gateways/) to point the sandbox application at the broker.

Open **Credentials → Grants** to check the sandbox, issuer and expiry, revoke an active grant or review past grants. Revoking access leaves the sandbox running. When you're finished with this example, run `beachside rm review-agent`.

## Detect unexpected use

Under **Credentials → Canaries**, add a Slack or webhook alert destination, test it and create a [canary token](/docs/credential-broker/canary-tokens/). Save the token when shown and record where you place it. A request using it is refused and triggers an alert. Keep canaries separate from working grants.
