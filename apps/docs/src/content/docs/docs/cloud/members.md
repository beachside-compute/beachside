---
title: Organizations and members
description: Create or join an organization, invite teammates and choose their roles.
---

Use the org switcher in [Beachside Cloud](https://cloud.beachsidecompute.com/) to select an org or choose **Create an org**. Your CLI selection is separate. Run `beachside org ls`, then `beachside org use <slug>` and confirm with `beachside whoami`.

## Invite a teammate

Owners can invite people from **Members**, choose a role and resend or revoke pending invitations. Open the invitation link while signed in with the invited email address. If Cloud shows a different address, switch accounts before accepting.

| Role      | Access                                                                                                                                       |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Viewer    | Read Fleet, operation summaries, usage and audit history, and observe boards.                                                                |
| Developer | Also manage fleet records, boards, connections, grants and shared configuration, view traces and inspect redacted inbox history.             |
| Owner     | Also manage members and invitations, configure inboxes, delegate inbox access, change brokered secret destinations and override usage rates. |

A role grants Cloud access. Provider commands still require the appropriate provider credentials on the machine running them.

## Change access

Owners can change roles or remove members. To leave, open your own row in **Members** and choose **Leave org**. If you're the last owner, make another member an owner first.

When someone leaves, review [API tokens](/docs/cloud/tokens/), [board tokens](/docs/cloud/boards/) and [inbox readers and destinations](/docs/cloud/agent-inbox/). Org inbox keys and delivery settings can outlive their creator.
