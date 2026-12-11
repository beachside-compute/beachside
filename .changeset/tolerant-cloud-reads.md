---
"beachside": minor
"@beachside/cli": patch
---

Make SDK and CLI Beachside Cloud read paths forward-compatible with unknown fields and future roles while keeping outgoing write validation strict:

- `beachside`: add tolerant `ObservedSandboxRecordRead` for `StateClient.get` and CLI projection, strip unknown fields cleanly in `observedReference` and `sandboxUsage`, and accept future workflow roles in `GitHubOidcTokenProvider`.
- `@beachside/cli`: make persisted state record schemas (`SandboxRecord`, `ImageRecord`, `SnapshotRecord`, `SetupRecord`, `AddonRecord`, and nested metadata) and `OrgConfigBundle` read parsing tolerant of unknown fields from newer Cloud or CLI versions, accept future org roles in `/api/me`, and keep strict org-config push validation.
