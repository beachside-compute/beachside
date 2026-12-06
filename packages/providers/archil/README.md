# @beachside/archil

Archil Sandboxes adapter for Beachside. Tested on every change against a simulated Archil API and process connection, and live-qualified against the Archil service (Free plan, `aws-us-east-1`, November 2026). Install with `npm install beachside @beachside/archil`. Requires Node 22.19+ or Bun, and an Archil API key; on the Free plan, set `network: "archil-managed"`. Built on Archil's official SDK, pinned to `disk@1.19.0`.

```ts
import { Beachside } from "beachside";
import { archilAdapter } from "@beachside/archil";

const client = await Beachside.connect({
  adapter: archilAdapter,
  credentials: { apiKey: process.env.ARCHIL_API_KEY! },
  config: { region: "aws-us-east-1", network: "blocked" },
});
try {
  const box = await client.sandboxes.create();
  try {
    console.log((await box.exec(["/bin/sh", "-c", "printf ready"])).stdoutText());
  } finally {
    await box.destroy();
  }
} finally {
  await client.close();
}
```

Archil keys are scoped to one account and one region, and Archil authorizes every call with the current key, so the scope is the control-plane service partitioned by region and control-plane URL. References hold the sandbox id and scope, never the API key or a fingerprint of it, so they keep working after a key rotation for the same account.

## Setup defaults

| Setting                         | Behavior                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `region`                        | `aws-us-east-1` (default), `aws-us-west-2` or `aws-eu-west-1`. A key works only in its own region.                             |
| `network` | `internet` (default) sends no policy and checks that egress is open; `blocked` sends `egress.default: "deny"`; `{ allow: [...] }` sends `default: "deny"` with those hosts and IPv4 ranges and checks them back (all three need a paid plan); `archil-managed` sends no policy and checks for Archil's managed allowlist (the Free plan). |
| `image`                         | `node:24-bookworm`, always sent explicitly. Any amd64 OCI image, or a 64-hex image id from an image build.                      |
| `resources`                     | Exact `{ vcpus, memoryMiB }`; vCPUs rounded up to whole numbers, 1–32 vCPU and 256–65536 MiB. Default 1 vCPU, 2 GiB.            |
| `lifecycle.lifetimeSeconds`     | 900; 60 s to 24 h. Per powered-on session (`max_ttl_seconds`).                                                                 |
| `lifecycle.idleSeconds`         | Optional. Pauses or deletes after that long without a process connection; otherwise idle expiry is off (`idle_ttl_seconds: 0`).|
| `lifecycle.onTimeout`           | Optional `"pause"` (default) or `"delete"` (`on_timeout`). Applies when either TTL runs out; forks inherit it.                |
| `lifecycle.suspension.preserve` | Memory and disk (pause) by default; `filesystem` stops and cold-boots.                                                         |
| `preview.access`                | `protected` (port token in `X-Archil-Token`) by default, or `public`.                                                          |
| `snapshots.preserve`            | Memory and disk by default, or `filesystem`. One mode per connection.                                                          |

## Behavior

- **Transport.** Control-plane calls go through an adapter-owned client that sends each mutation once, so the SDK's built-in retries never replay pause, stop, resume, delete or timeout. The SDK's `Sandbox` objects run on that client for processes and files, so the WebSocket protocol stays the SDK's.
- **Commands.** argv is single-quoted into Archil's command line. Raw stdout and stderr bytes are kept up to the SDK's 1 MiB capture limit; the rest is drained and marked truncated. A dropped connection reattaches at the last offset up to three times.
- **Processes and terminals.** Background processes record a PID file so signals reach the program; terminals use the native PTY.
- **Files.** Buffered reads use the SDK's chunked reader; writes, streams and metadata run through a Python 3 helper in the guest that publishes with an atomic rename or hard link.
- **Snapshots.** Capture pauses (or stops) the source, forks its checkpoint into a `bs-snap-…` holder, parks the holder and resumes the source. Restores fork the holder, so they depend on it: `restore()` needs `requireIndependentLifecycle: false`. Archil refuses to delete a sandbox with children, so destroying a source with snapshots reports it retained, and deleting a snapshot with live restores is a `CONFLICT`.
- **Fork.** `box.fork()` pauses the running source, forks its checkpoint into a new running sandbox and resumes the source, on a cleanup deadline that outlives a caller's abort. The fork is a child, so the source can't be deleted while it exists. Sources with mounted disks or a custom egress policy are refused, and `checkFork()` reports both before any effect. `labels` merge over the source's labels; `lifetimeSeconds` is refused.
- **Labels** are stored natively (up to 32 entries, keys 1–63 of `A-Za-z0-9._/:-`, values up to 256 bytes) on create, fork and restore, and returned by `sandboxes.list()`.
- **Recovery.** Each create, capture, restore and fork has an adapter-chosen `bs-…` name; a lost response is found again by that name. Recovering a fork resumes its source only while it is still paused at the checkpoint that fork made, never after a later, unrelated pause. A 4xx is reported as that error; a lost response or a 5xx is `OUTCOME_UNKNOWN`.

See the [provider guide](https://beachside.run/docs/providers/archil/) and the [research issue](https://github.com/beachside-compute/beachside/issues/188).
