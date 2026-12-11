---
"beachside": minor
"@beachside/cli": patch
---

Make Beachside Cloud sandbox state authoritative across the SDK and CLI and unify the sandbox key model:

- Delete `CloudSync`'s in-memory pending queue, `resend()`, `pendingUpdates()`, `onPending`, and `CloudPendingEvent`.
- Pre-check Beachside Cloud before `destroy()`, `suspend()`, and `resume()` so unreachable or refusing Cloud fails with `effect: "none"` before touching the provider.
- Throw `BeachsideError` with `code: "CLOUD_WRITE_FAILED"`, `effect: "applied"`, `retryable: false`, and `reference` (carrying the provider sandbox reference) when a post-provider Cloud write fails.
- Expose versioned CAS `StateClient.updateRecord()` on `beachside/reporting` and wire SDK lifecycle updates and CLI `CloudStateStore.update()` through `If-Match`.
- Drop the 26-char client `sbx_…` ID from SDK and Cloud payloads (keeping `newSandboxId()` strictly for local `FsStateStore`), key Cloud sandbox rows by org-unique `name`, and support caller-chosen `name` on SDK `sandboxes.create({ name })`, `fork({ name })`, and `snapshot.restore({ name })`.
