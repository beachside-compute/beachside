---
title: Fleet
description: See your team's active sandboxes and find past runs in Beachside Cloud.
---

Open **Fleet** in [Beachside Cloud](https://cloud.beachsidecompute.com/) to see your team's sandboxes, who started them and which provider they're running on.

If you just followed [Getting started](/docs/cloud/#say-hello-from-a-sandbox), look under **History**. The CLI deleted your sandbox when it finished printing `hello from Beachside`, so it won't appear under **Active**.

## What shows up in Fleet?

Once you [sign in and choose an org](/docs/cloud/#connect-the-cli), the CLI reports sandboxes you create to that org by default. SDK apps can report sandboxes with a [developer token](/docs/cloud/tokens/), and [GitHub Actions](/docs/cloud/workflows/) jobs can use OIDC.

Run `beachside ls` to list your org's sandboxes in the terminal. To check a specific sandbox, run `beachside inspect <name>` with its name from **Active**. You'll need provider credentials on your machine to check its live state.

## Archiving a record

**Archive record** moves a stale entry to **Archived** and frees its name for reuse. The sandbox can keep running and accruing charges at the provider. To destroy it, use [`beachside rm <name>`](/docs/cli/reference/#rm).
