---
title: Getting started with Beachside Cloud
description: Sign in to Beachside Cloud, select an organization and see your first sandbox run or webhook.
---

[Beachside Cloud](https://cloud.beachsidecompute.com/) gives your team a shared view of sandboxes running on your own provider accounts. You can also [receive webhooks in an Agent Inbox](/docs/cloud/agent-inbox/) without a sandbox or provider account.

## Sign in and choose an org

Use the email on your beta invitation or [organization invitation](/docs/cloud/members/). Sign in with an email code or a connected sign-in provider such as GitHub or Google. If you received an org invitation, open its link with the invited address.

In the dashboard, choose your org and open **Get started**. To connect a terminal, install the [CLI](/docs/cli/#install) and approve the matching device code in your browser.

```sh
npm install -g @beachside/cli
beachside login
beachside whoami
beachside org ls
```

If you see your personal org and want to work with a team, run `beachside org use <slug>` with the team's slug. Check the org and role before creating anything. An existing `BEACHSIDE_TOKEN` selects its own org. Unset it to use your personal session.

Signing in switches the CLI to [shared state](/docs/cli/cloud/#org-wide-state-in-beachside-cloud) by default. Existing local records stay on your machine. See [local state options](/docs/cli/cloud/#local-state-escape-hatch) to access them.

## Find your first sandbox run in Cloud

As a developer or owner, use a provider account you control. If you already have a working default profile, skip `init`. Provider charges may apply.

```sh
beachside init
beachside doctor
beachside run -- echo "hello from Beachside"
```

The CLI calls the provider from your machine and destroys the temporary sandbox when the command ends. Look in [Fleet → History](/docs/cloud/fleet/) for the run and [Operations → Traces](/docs/cloud/tracing/) for its timing.

For a coding agent, use [device login with JSON output](/docs/cli/cloud/#sign-in) for human approval or give an unattended job a [scoped credential](/docs/cloud/tokens/). Run `beachside logout` to end the local CLI session.
