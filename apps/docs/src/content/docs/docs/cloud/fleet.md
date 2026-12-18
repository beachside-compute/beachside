---
title: Fleet
description: Report sandboxes to your organization and distinguish archiving a record from destroying a sandbox.
---

**Fleet** shows sandboxes reported by your org's CLI, SDK and CI jobs. **Active** shows current records and their last reported state. **History** includes ended runs. **Archived** holds records removed from the active list.

With a [signed-in CLI and provider profile](/docs/cloud/), a developer or owner can try this with an unused name. Leave the sandbox running only while you need it.

```sh
beachside create --name fleet-demo
beachside ls
beachside inspect fleet-demo
beachside rm fleet-demo
```

Viewers can read the fleet. To work on a teammate's sandbox you also need provider access on your machine. Use `beachside ls --remote` to check what the provider can see. For an SDK app, supply a [developer token](/docs/cloud/tokens/) to report new sandboxes.

**Archive record** or `beachside archive <name>` frees a stale name in Cloud. The sandbox can keep running and accruing charges at the provider. Use `rm` to destroy it. See [shared state and recovery](/docs/cli/cloud/#org-wide-state-in-beachside-cloud).
