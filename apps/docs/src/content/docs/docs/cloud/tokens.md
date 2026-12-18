---
title: API tokens
description: Choose credentials for a person, SDK, CI workflow or inbox consumer and revoke them safely.
---

Use [device login](/docs/cli/cloud/#sign-in) for a person and [GitHub Actions OIDC](/docs/cloud/workflows/) for a trusted workflow. For an unattended application, choose a token with the access it needs.

| Task                                                           | Credential                                                                           |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Read the fleet                                                 | Org token with the `viewer` role                                                     |
| Report SDK sandbox activity or request broker grants           | Org token with the `developer` role                                                  |
| Inspect redacted inbox history and usage                       | Org key with `inboxes:read`                                                          |
| Configure inboxes, grant readers or retrieve retained payloads | Org key with `inboxes:manage`                                                        |
| Consume one inbox                                              | [Reader token](/docs/cloud/agent-inbox/#choose-how-to-receive-events) for that inbox |
| Join a self-hosted board                                       | [Board token](/docs/cli/boards/#join-a-board-with-an-agent-token)                    |

## Issue and revoke an org token

Open **Credentials → Connections** and scroll to the **API tokens** card, or use a signed-in CLI. Owners and developers manage fleet tokens. Only owners can issue or revoke inbox keys. Unset `BEACHSIDE_TOKEN` first so the CLI uses your personal session.

```sh
beachside whoami
beachside token create my-worker --role developer --expires 90
beachside token ls
```

Save the secret immediately. It is shown once. Load it as `BEACHSIDE_TOKEN` from the application's secret store. It selects its own org and takes precedence over the CLI login and workflow OIDC. Keep it out of source control, logs and sandbox environments.

To rotate, issue a replacement, switch the application and verify it works. Run `beachside token revoke <id>` with the old ID. Check the [audit log](/docs/cloud/audit/) for changes.

Fleet tokens depend on the issuer's current membership and role. Inbox keys survive the creator leaving. Revoking an inbox key still leaves readers and destinations active, so review those separately. See [token commands](/docs/cli/reference/#token).
