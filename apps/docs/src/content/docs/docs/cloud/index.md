---
title: Getting started with Beachside Cloud
description: Sign up for the Beachside Cloud beta, choose an organization and see your first sandbox run or webhook.
---

[Sign up for the Beachside Cloud beta](https://beachsidecompute.com/#join). We'll email you an invitation when your spot is ready. Already have access? [Sign in to the dashboard](https://cloud.beachsidecompute.com/).

Beachside Cloud gives your team a shared view of sandboxes running on your own provider accounts. You can also [receive webhooks in an Agent Inbox](/docs/cloud/agent-inbox/) without a sandbox or provider account.

## Sign in and choose an org

If a teammate [invited you to an org](/docs/cloud/members/), open the invitation link to skip the beta signup. Sign in with the invited email address using an email code, GitHub or Google.

Open **Get started** in the [dashboard](https://cloud.beachsidecompute.com/) and keep it open. It updates automatically when your first sandbox runs.

## Connect the CLI

[Install the CLI](/docs/cli/#install) and sign in from your terminal. When your browser opens, check that the code matches the one in your terminal and approve it.

```sh
npm install -g @beachside/cli
beachside login
beachside whoami
```

Your first login selects your personal org. To try this with your team, run `beachside org ls` and then `beachside org use <slug>` with your team's slug. If you're a viewer on the team, try your personal org or ask an owner for the developer role.

Before you run a sandbox, use the org switcher in the dashboard to select the same org shown by `beachside whoami`.

## Say hello from a sandbox

Run a command inside a sandbox and watch it show up in Cloud. If the CLI is already connected to your provider, [skip to the command](#run-the-command).

In **Get started**, answer **Do you have an account with a sandbox provider?**

- Choose **Yes** and pick your provider to see where to find your API key.
- Choose **Not yet** to pick a provider and follow the steps to sign up and create an API key.

Copy the `beachside init` command shown for your provider into your terminal. The CLI asks for your key and keeps it on your machine.

### Run the command

```sh
beachside run -- echo "hello from Beachside"
```

You should see `hello from Beachside` in your terminal. The message came from inside the sandbox. The CLI deletes the sandbox as soon as the command finishes. Your provider may charge for the time it ran.

## See the run in Cloud

Back in **Get started**, you'll see which provider ran your sandbox and when. Choose **Open fleet** and select [History](/docs/cloud/fleet/) to find the completed run. To see how long each step took, open [Operations → Traces](/docs/cloud/tracing/).

If the dashboard is still waiting, run `beachside whoami` and check that the org matches the dashboard. If you've set `BEACHSIDE_TOKEN`, unset it to use your personal session.

## CLI sessions and shared state

Signing in switches the CLI to [shared state](/docs/cli/cloud/#org-wide-state-in-beachside-cloud) by default. Existing local records stay on your machine. See [local state options](/docs/cli/cloud/#local-state-escape-hatch) to access them.

For a coding agent, use [device login with JSON output](/docs/cli/cloud/#sign-in) for human approval or give an unattended job a [scoped credential](/docs/cloud/tokens/). Run `beachside logout` to end the local CLI session.
