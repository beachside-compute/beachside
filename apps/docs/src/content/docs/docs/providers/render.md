---
title: Render
description: Use Render Sandboxes with Beachside.
---

Install `beachside` and `@beachside/render`, then create a Render API key in the [Render Dashboard](https://dashboard.render.com/u/settings#api-keys) and locate your workspace ID (`tea-...`). Use `RENDER_API_KEY`, `RENDER_WORKSPACE_ID`, and optionally `RENDER_SANDBOX_GROUP_ID` with the CLI, or pass them to `renderAdapter`. The `render({ apiKey, workspaceId, ...config })` factory combines credentials and config in one object.

```ts
import { Beachside } from "beachside";
import { renderAdapter } from "@beachside/render";

const client = await Beachside.connect({
  adapter: renderAdapter,
  config: {
    workspaceId: process.env.RENDER_WORKSPACE_ID!,
    sandboxGroupId: process.env.RENDER_SANDBOX_GROUP_ID,
  },
  credentials: { apiKey: process.env.RENDER_API_KEY! },
});
try {
  const box = await client.sandboxes.create();
  try {
    await box.writeFile("/tmp/input.bin", Uint8Array.of(0, 255));
    const result = await box.exec(["python3", "--version"]);
    console.log(result.stdoutText());
  } finally {
    await box.destroy();
  }
} finally {
  await client.close();
}
```

## Setup and defaults

- **Scope and routing**: `workspaceId` (`tea-...`) is required. `sandboxGroupId` (`sbg-...`) is optional; omitting it resolves the workspace's default sandbox group during `connect()`. Scope binds to the verified API origin, workspace ID, sandbox group ID, and group region. Key rotation within the same workspace and group preserves saved references.
- **Image**: Defaults to `"default"` (Render's base Debian image). You can also configure a prepared image ID (`sbb-...`) that has already succeeded in the verified sandbox group, or import OCI images at runtime with `client.images.build({ source: Image.oci("...") })`.
- **Resources**: Selects the smallest Render plan meeting `{ vcpus, memoryMiB }`: `1c-2g` (default), `2c-4g`, `4c-8g`, `8c-16g`, `16c-32g`, `32c-64g`, or `32c-128g`. Requests above 32 vCPUs or 131,072 MiB fail with `UNSUPPORTED` before provider IO.
- **Network**: Defaults to `"internet"` (`allow-all`). Supports `"blocked"` (`deny-all`) and HTTPS hostname allowlists (`network: { allow: ["api.github.com", "*.npmjs.org"] }`). Render allowlists match exact hostnames and leftmost `*` wildcards over HTTPS only; IPv4 CIDRs are rejected before provider IO.
- **Lifecycle**: `lifecycle.lifetimeSeconds` defaults to 900 seconds (range 60–2,592,000). `create({ lifecycle: { lifetimeSeconds: null } })` creates a sandbox with no runtime timeout. `lifecycle.idleSeconds` is optional (range 300–86,400), and `create({ lifecycle: { idleSeconds } })` overrides it per sandbox. Requests to an exposed port do not wake a suspended sandbox (they get 503), so `wakeOnRequest` is rejected; when omitted, automatic idle suspension is disabled (`0`). Render does not expose a lifetime renewal endpoint (`renew` is unsupported). Resuming restarts the runtime timeout and Render does not report the new deadline, so `inspect().expires` is `unknown` once the connection has seen the sandbox suspended.
- **Previews**: Opt-in via `preview: { access: "public", ports?: number[] }` (up to 10 ports). Protected previews are unsupported and fail before provider IO. Note that Render sandbox ingress (`exposedPorts`) must be enabled on the workspace.

## Commands, processes, and files

- **Exec**: Supports `argv` and `shell` commands, create-time and per-command `env`, bounded output up to 1 MiB, and finite binary `stdin`. Because Render's native exec stream is text-only, commands run through a POSIX `sh` wrapper that preserves exact stdout/stderr bytes and exit codes.
- **Processes**: Supports detached guest processes with streaming text/byte output, `SIGTERM`/`SIGKILL` to the process group, `status`, `reopen`, and piped `stdin`. Interactive PTY terminals are unsupported.
- **Files**: Uses Render's native binary upload/download endpoints paired with a Python 3 guest helper (included in Render's default Debian image) for atomic overwrite (`os.replace`) and atomic no-clobber (`os.link`) publication, streaming transfers, metadata, and directory operations.

## Suspend, snapshots, and images

- **Suspend and resume**: `suspend()` calls Render's native suspend endpoint (`preserve: "filesystem+memory"`, running processes preserved, open connections dropped). `resume()` wakes the sandbox on a new connection and confirms it returns to `running` with resumed execution.
- **Snapshots**: Supports both `"filesystem"` (default; fresh execution on restore) and `"runtime"` (preserves memory and CPU state; restores onto the same plan) via `snapshot: { kind }` in setup or per-call requirements. Snapshots support inspect, list, restore, and delete within the sandbox group. Native `sandboxFork` is unsupported; use snapshot + restore instead.
- **OCI images**: `client.images.build({ source: Image.oci(...) })` imports an OCI image into the verified sandbox group and returns a prepared `sbb-...` reference. Because Render deduplicates matching group/name/digest imports, imported image ownership is reported as `unknown`.
- **Volumes and labels**: Key-value sandbox labels and Render Shared Filesystems (alpha, no delete API) are unsupported and rejected before allocation.

## Recovery limits

Create, snapshot capture, snapshot restore, suspend, resume, and image import checkpoint their native IDs before polling and observe without replaying. If a create request's response is lost before the native ID is returned, the outcome is reported as `unknown` without replay because Render sandbox names are non-unique.
