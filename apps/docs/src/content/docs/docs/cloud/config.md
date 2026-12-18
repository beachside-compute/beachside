---
title: Shared configuration
description: Share provider profiles, setups and environment variables, set org defaults and manage setup caches.
---

Open **Config** to reuse a working setup across machines. Owners and developers can edit shared configuration. A workflow can read it. Review the previous version under **Versions** before restoring it. Changes apply to future creates and leave existing sandboxes alone.

- **Profiles** specify a provider, size, region, adapter settings and attached setups or env sets. Store credential references here. Each machine resolves them locally.
- **Setups** define setup and startup steps, environment and [cache settings](/docs/cli/setup/).
- **Env sets** group plain values, secret references and brokered variables. Keep secrets out of plain values. Only owners can change the preset or hosts that receive a brokered secret.
- **Defaults** set the default profile, maximum sandbox count and default tracing behavior. A lower local sandbox limit still applies.

## Share a local profile

With the [CLI connected to the intended org](/docs/cloud/), replace `dev-boxd` with a local profile. Review the preview for sensitive values and references that teammates will need to resolve.

```sh
beachside config push profile/dev-boxd --dry-run
beachside config push profile/dev-boxd --note "Share development profile"
```

Local entries with the same name take precedence. Check `beachside profile show dev-boxd` to see which settings apply. Use `beachside config pull` to refresh the offline copy or `beachside profile fork dev-boxd` for a local variant. See [config commands](/docs/cli/reference/#config) and [env commands](/docs/cli/reference/#env).

## Clear a stale cache

Under **Setup caches**, check the provider, profile and last use. **Remove record** makes the next create rebuild the cache. The provider snapshot can still incur charges. To delete it, use [the setup CLI](/docs/cli/reference/#setup) from a machine with the provider key.
