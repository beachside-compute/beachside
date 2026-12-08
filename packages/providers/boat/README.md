# @beachside/boat

Experimental external Boat adapter for Beachside. Implementation and offline fixtures are available; no live Boat run has been made yet. Install with `npm install beachside @beachside/boat`. Requires Node 20+ or Bun and a Boat API key. Native SDK pinned to `@boatdev/sdk@1.16.0` (Boat Public API v1).

```ts
import { Beachside } from "beachside";
import { boatAdapter } from "@beachside/boat";

const client = await Beachside.connect({
  adapter: boatAdapter,
  credentials: { apiKey: process.env.BOAT_API_KEY! },
  config: {},
});
try {
  const box = await client.sandboxes.create();
  try {
    console.log((await box.exec(["/bin/sh", "-c", "printf ready"])).stdoutText());
  } finally { await box.destroy(); }
} finally { await client.close(); }
```

Scope is the account id from `GET /me` plus the fixed `https://boat.dev/api/v1` endpoint. References hold the sandbox id and scope, never the API key.

## Setup defaults

| Setting | Behavior |
| --- | --- |
| `network` | Optional; `"internet"` (default, open), `"blocked"` (deny all), or `{ allow: [...] }` (1–100 domains, `*.domain` wildcards, public IPv4 addresses, or public IPv4 CIDRs; mixed lists allowed). |
| `image` | `ubuntu-24.04` (stock machine), a named snapshot, or a `bsh_` share code. No OCI images. |
| `resources` | Optional minimum `{ vcpus, memoryMiB }`; picks the smallest machine type: `small` (2 vCPU, 4 GiB), `default` (4, 8 GiB), `large` (8, 16 GiB; $100/mo plan+), `xlarge` (16, 32 GiB; $250/mo plan+). Default `default`. `inspect().resources` reports Boat's size. Deprecated alias: `machine`. |
| `environment` | Omitted: `noEnv`, so sandboxes get none of the account's secrets. Set a Boat environment name to attach one. |
| `lifecycle.lifetimeSeconds` | 900; 60 s to 30 days. Expiry archives the sandbox. |
| `snapshots.preserve` / `lifecycle.suspension.preserve` | Optional. Boat keeps the disk only, so `Preserve.FILESYSTEM` (the default) is accepted and `Preserve.FILESYSTEM_AND_MEMORY` rejects at connect. |

## Behavior

- **Create** sends the Beachside submission id as `Idempotency-Key`, forwards optional `labels` (up to 20 keys) and `network` policy (`deny` / `allow`), and waits for `ready`/`idle`/`running`.
- **Create-time `env`** is sent as Boat's per-sandbox `env` (up to 100 variables, 64 KB, no reserved names such as `BOAT_ID`), which every exec and shell sees on top of an attached environment's variables; it works with `noEnv`. Restores keep the source sandbox's env.
- **Exec** supports argv and shell, `cwd`, `env`, finite stdin and deadlines up to 600 s. A small `sh` wrapper keeps arguments quoted and returns stdout/stderr as base64, so bytes survive Boat's UTF-8 text channel. Output is bounded to 1 MiB per stream.
- **Streaming processes** start the command detached (no 600 s cap) and follow Boat's attach stream, reattaching from byte offsets on Boat's 10-minute reconnect or a dropped connection. Output is UTF-8 text only, so `format: "bytes"` and callback exec are unsupported. `terminate()` uses Boat's stop endpoint. Piped stdin, terminals, signals and reopen are unsupported.
- **Files and directories** read and overwrite files up to 5 MiB under `/home/user` or `/tmp` as base64 (no-clobber file writes are unsupported), and use Boat's native file endpoints for `readDirectory`, `statFile`, `fileExists`, `makeDirectory`, `removeFile` and `moveFile` (overwrite or no-clobber).
- **Suspend/resume** maps to Boat stop (archive the disk) and resume (fresh machine). Memory and processes are not kept.
- **Renew** sets a new auto-stop window.
- **Snapshots** save the disk of a running or archived sandbox as a Boat named snapshot. Each capture gets its own `beachside-snapshot-*` name, and the reference pins the frozen artifact (`snapshotId`) as its generation, so a name saved again outside Beachside no longer restores or deletes. Restore creates a sandbox `from` the name on a fresh machine of the captured type with optional labels and network policy; memory and processes are not kept. `snapshots.list()` covers every named snapshot in the account. Named snapshots are kept until deleted.
- **Fork** (`box.fork()`) calls Boat's `POST /sandboxes/{id}/fork` with `Idempotency-Key`, spawning a fresh independent machine from a running sandbox's disk snapshot without stopping the source; supports `labels` and `lifetimeSeconds`.
- **Destroy** permanently deletes with `X-Ascii-Confirm-Delete` and waits for the deletion operation to finish removing the machine. Named snapshots survive.
- **Previews**: `preview(port)` calls Boat's host-port API with `public: true` and returns the ungated HTTPS URL (`access: "public"`). Hosting a port is idempotent; it stays hosted until the sandbox goes.
- **Unsupported**: snapshot sharing, restore size overrides, volumes, protected previews, interactive processes, file copy, symlink-following stat and regions.

Every mutation is sent once. Refusals Boat documents as effect-free become ordinary errors; lost responses and ambiguous 5xx become `OUTCOME_UNKNOWN` and are never replayed.

See the [provider page](https://beachside.run/docs/providers/boat/) and the [research issue](https://github.com/pandemicsyn/beachside/issues/40).
