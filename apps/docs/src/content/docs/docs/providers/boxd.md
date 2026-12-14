---
title: boxd
description: Use the boxd adapter for microVMs booted from OCI images, with suspend/resume, independent disks and public previews.
---

The `@beachside/boxd` package implements the public Beachside adapter interface for [boxd](https://docs.boxd.sh) microVMs. Install it with `npm install beachside @beachside/boxd`. Use Node 20+ or Bun. Native SDK version: `@boxd-sh/sdk@0.3.9`.

```ts
import { Beachside } from "beachside";
import { boxdAdapter } from "@beachside/boxd";

const client = await Beachside.connect({
  adapter: boxdAdapter,
  credentials: { apiKey: process.env.BOXD_API_KEY! },
  config: { org: "my-org" },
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

Use a member API key. Each boxd key is fenced to one org; `connect` checks that `org` (by ID or slug) is one the key can see, including a team org that is not your default, and reads the cluster zone. Everything is scoped to that org. Userless org keys and custom endpoints are not supported.

The package also exports `boxd()`, which takes credentials and config in one object and returns an adapter you pass straight to `Beachside.connect`: `Beachside.connect(boxd({ apiKey, org: "my-org" }))`. It is the same setup; use whichever reads better.

## Setup

| Setting                         | Default                               | Notes                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `org`                           | required                              | The ID (`org-…`) or slug of the org the key belongs to; find it on your [boxd org page](https://app.boxd.sh/org). The CLI reads it from `BOXD_ORG`.                                                                                                                                                                                          |
| `network`                       | `internet`                            | `blocked` lets machines reach nothing outside; `internet` leaves egress open; `{ allow: [...] }` reaches only the listed hosts and public IPv4 ranges (see [Egress](#egress)). Machines are always isolated from peers and metadata services. Deprecated alias: `networkPolicy`.                                                             |
| `region`                        | the org's home region                 | A boxd region such as `fra` (Frankfurt) or `nyc` (New York) that is enabled for your org. Machines, disks and snapshots stay in it. The CLI reads it from `BOXD_REGION`.                                                                                                                                                                     |
| `image`                         | cluster default image                 | An OCI image reference. boxd boots it directly.                                                                                                                                                                                                                                                                                              |
| `resources`                     | 2 vCPUs, 8 GiB RAM (account default)  | Minimum `{ vcpus, memoryMiB }`. Picks the smallest of 1, 2, 4 or 8 vCPUs with 4, 8, 16 or 32 GiB RAM. Deprecated alias: `size` (a vCPU count). The private disk is fixed at 100 GB.                                                                                                                                                          |
| `lifecycle.lifetimeSeconds`     | 900                                   | No maximum; values under 60 become 60. Also the default `renew()` window. `create({ lifecycle })` can override it per sandbox, and `lifetimeSeconds: null` there keeps the machine until you destroy it. Deprecated alias: top-level `lifetimeSeconds`.                                                                                      |
| `lifecycle.idleSeconds`         | boxd default: hibernate after 4 hours | Sleep after this long without network traffic; values under 60 become 60. `create({ lifecycle: { idleSeconds } })` overrides it per sandbox.                                                                                                                                                                                                 |
| `lifecycle.wakeOnRequest`       | none                                  | Only `true`: boxd always wakes a sleeping machine on a request to its preview URL.                                                                                                                                                                                                                                                           |
| `sleep`                         | `hibernate`                           | `hibernate` writes memory to disk and bills only disk; it wakes in about 85 ms. `standby` keeps memory in RAM and bills it; it wakes almost instantly, and boxd still hibernates it 4 hours later. Applies only to an idle timer from `lifecycle.idleSeconds` or a per-create `idleSeconds`; without one, boxd's own 4-hour hibernate stays. |
| `idle.ignoreOutbound`           | the org default                       | `true`: only inbound connections keep the machine awake, not its own outbound traffic.                                                                                                                                                                                                                                                       |
| `botProtection`                 | `on`                                  | boxd's browser check on the machine's main `<name>.boxd.sh` address: `on`, `sleep_only` or `off`. Preview URLs are never checked. See [Sleep and wake](#sleep-and-wake).                                                                                                                                                                     |
| `preview.access`                | `public`                              | `public` pins routes with `auth: "off"`. `protected` pins routes with `auth: "on"` and mints a short-lived machine-scoped `bxdm_` Bearer token on `preview(port)`. See [Previews](#previews).                                                                                                                                                |
| `preview.ports`                 | `[3000]`                              | 1 to 16 distinct ports to route at create and restore.                                                                                                                                                                                                                                                                                       |
| `volumes.sizeBytes`             | 10 GiB                                | Size of each new disk, from 1 GiB to 1 TiB, subject to your quota.                                                                                                                                                                                                                                                                           |
| `snapshots.preserve`            | `Preserve.FILESYSTEM_AND_MEMORY`      | Snapshots always keep memory. `Preserve.FILESYSTEM` is rejected at connect.                                                                                                                                                                                                                                                                  |
| `lifecycle.suspension.preserve` | `Preserve.FILESYSTEM_AND_MEMORY`      | `suspend()` always keeps memory. `Preserve.FILESYSTEM` is rejected at connect.                                                                                                                                                                                                                                                               |

`create({ labels })` and `restore({ labels })` set boxd machine labels, which `sandboxes.list()` returns. Keys are 1 to 63 characters of `a-z 0-9 . _ / -`, start and end with a letter or digit, and cannot use the `boxd/` prefix; values are up to 256 characters, and a machine holds at most 64. A restore merges its labels over the ones the snapshot captured. `create({ region })` must match the configured `region`; to use another region, connect with that `region`. A reference made in one region does not open from a connection to another.

## Egress

`network: { allow: [...] }` uses boxd's native egress allowlist: up to 256 host names, `*.` wildcards (subdomains only) and public IPv4 addresses or ranges, mixed in one list. Private, shared and loopback ranges such as `10.0.0.0/8` reject at connect. boxd admits HTTP and HTTPS by host name and other traffic by address, learning the addresses of listed names as the machine resolves them, and refuses DNS lookups of names that are not listed. The hosts of any boxd secret bound to the machine are always reachable.

boxd sets the allowlist on a machine created from an image once the machine exists, so Beachside applies it (or `blocked`) right after create, before the machine is handed to you; the image's own startup can run for that moment with open egress. A restore sends its allowlist in the machine spec, so it is in force from the first boot. boxd checks entries only when they are applied and refuses provider-wide wildcards such as `*.amazonaws.com`; if it refuses the list, the machine is set to reach nothing and the create reports a partial outcome you can destroy.

## Environment variables

Create-time `env` applies to every command and process, including after reopening; per-call `env` overrides a name. boxd's own create-time `env` reaches only the image's main process, not commands, and a machine spec (whose `env` does reach commands) cannot name an image. So the adapter writes the variables to `~/.beachside.env` for the command user (mode `0600`) before handing the machine to you, and every command reads that file before its own `env`. The file is on the machine's disk, so `fork()` and snapshots keep it. The values are never saved in references or recovery records; a create interrupted before the file is written reports `OUTCOME_UNKNOWN`, so destroy that machine and create another. Up to 128 variables, 32 KiB each and 256 KiB in all. Restores take no `env`. See [environment variables](/docs/guides/images-and-networking/#set-environment-variables).

[Brokered secrets](/docs/guides/secrets/) (`secret(value, { hosts })`) become private unattached boxd secrets bound to those hosts, listed in a machine spec. The machine's variable holds a `bxds_` placeholder, and boxd swaps the real value into HTTPS requests to the hosts (URL, headers and body) and back out of their responses. Your program sends the header itself, so use the format the service expects (for example `Authorization: Bearer $OPENAI_API_KEY`). A spec starts from the default image, so `create()` refuses brokered secrets with any other image. boxd names a secret after its variable, so sandboxes that use the same name share one value: setting it again for a new sandbox changes it for the others. Destroy deletes a secret once no machine lists it. Basic auth (git over HTTPS) is refused because the placeholder is base64-encoded there; use the `github-api` preset or a plain `secret()`. Snapshot restores do not take brokered secrets, and what a fork keeps is not checked live yet.

## What works

| Feature                      | Support                                                                                                | Live tested    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ | -------------- |
| Sandbox lifecycle            | Create, inspect and destroy.                                                                           | Yes            |
| Reconnect later              | Reopen a saved reference with credentials for the same org.                                            | Yes            |
| Lifetime renewal             | `renew()` resets the expiry; at least 60 seconds, no maximum.                                          | Yes            |
| Pause and resume             | Keeps memory, processes and sockets.                                                                   | Yes            |
| Commands                     | argv and shell, with `cwd`, `env` and create-time `env`; exact output bytes, up to 1 MiB combined.     | Yes            |
| Streaming output             | Live stdout/stderr as text or exact bytes; stop with `terminate()`. No terminals.                      | No             |
| Command input                | Finite stdin up to 1 MiB.                                                                              | Yes            |
| Files                        | Binary read and overwrite write up to 1 MiB; no-clobber writes; streams.                               | Yes            |
| Directories                  | List, stat, exists, mkdir, remove, copy and move. Most need Python 3.                                  | Yes            |
| HTTP previews                | Public (`auth: "off"`) and protected (`auth: "on"` + `bxdm_` Bearer token) routes on configured ports. | Yes (public)   |
| Images                       | Boots OCI images. Image builds and image get, list and delete are not supported.                       | Yes (OCI boot) |
| Network controls             | `internet` (the default), `blocked` and `{ allow: [...] }` allowlists.                                 | Hand-checked   |
| Labels and regions           | Labels on create and restore, returned by listing. One region per connection.                          | No             |
| Snapshots                    | Memory and disk capture, version-pinned restore into a new machine, inspect, list and delete.          | Yes            |
| Fork                         | `box.fork()` copies a running machine's memory, disk and processes.                                    | Hand-checked   |
| Volumes and mounts           | Independent disks: create, inspect, list, delete and whole-disk mounts at create.                      | Yes            |
| Listing sandboxes and images | Lists every machine in the org, with no ownership claim. Images: not supported.                        | No             |

Live results cover the tested image, region and network setting; see [Provider support](/docs/providers/support/).

## Files and Python

Native reads, overwrite writes and command input need nothing in the image. `readDirectory()` uses Python when the image has it; without Python it falls back to boxd's own listing, which reports a symlink to a folder as a folder. `listFiles()`, stat/exists, no-clobber writes, mkdir/remove, copy/move and file streams need **Python 3 in your Linux image**; Beachside does not install it. Each helper call has a 30-second deadline.

Use streams for files over 1 MiB; they move 1 MiB pieces through boxd's native upload and download, with no default size limit, and a streamed read can see concurrent changes. Directory listings are complete or fail with `OUTPUT_CAPACITY`.

Copies and streamed writes without overwrite need hard links in the destination filesystem, and moves without overwrite need Linux `renameat2`. Moves across filesystems fail without touching the source. A failed streamed write can leave a `.beachside-<uuid>` temporary file beside the destination, named in the error; an interrupted no-clobber buffered write can leave partial contents. See [files and output](/docs/guides/files-and-output/).

## Background processes

Start a server with `box.processes.start()` and call `detach()` to leave it running. On boxd's default image, and on any image that runs systemd, the process runs in its own session: it keeps running after `detach()` and after your program exits, until it ends or the machine is destroyed. It also survives sleep, because boxd keeps the machine's memory. Detaching closes the connection to boxd. Output written after that is discarded, so redirect it to a file if you need it. Plain shell backgrounding works there too, for example `nohup ./server > server.log 2>&1 &` with `box.exec()`.

```ts
const server = await box.processes.start({ command: { kind: "argv", argv: ["./server"] } });
await server.detach();
```

On other images, such as `python:3.12-slim`, boxd gives each command its own process namespace, and everything in it stops when the command's connection closes. `nohup` and `setsid` do not help. There `detach()` rejects with `UNSUPPORTED` and changes nothing: the process keeps running only while your program stays connected.

A detached process is not restarted if it crashes or the machine reboots. For that, run it as a systemd service through `box.exec()`, for example `sudo systemd-run --unit=server --property=Restart=always /home/boxd/server`; a unit made by `systemd-run` survives crashes, and an enabled unit file also survives reboots.

## Previews

Public previews are the default (`preview: { access: "public", ports: [3000] }`). Every configured port is pinned at create with `auth: "off"` so org-wide proxy-auth defaults cannot silently require sign-in. **Public routes are open to anyone with the URL.** After starting a server, `box.preview(3000)` returns `{ access: "public", url }`. It only looks up the existing route on a running machine and verifies `auth` is off; it does not create routes or wake the machine, and the URL does not prove your server is ready.

With `preview: { access: "protected", ports: [3000] }`, configured ports are pinned with `auth: "on"` so anonymous requests are rejected with `401`. Each `box.preview(3000)` call verifies the route still requires auth and mints a fresh short-lived machine-scoped token (`bxdm_…`, 1 hour expiry) returned as `{ access: "protected", url, headers: { Authorization: "Bearer …" }, expiresAt }`. Note that boxd machine tokens also permit exec, file and lifecycle operations on that single machine (never other machines, create/fork, egress or secrets). See [preview access](/docs/guides/preview-access/).

## Sleep and wake

A machine with `idleSeconds` sleeps after that long without network traffic and wakes when a request reaches its preview URL, with memory, processes and disk intact. `wakeOnRequest: true` is always accepted. By default any traffic in either direction keeps it awake; with `idle.ignoreOutbound: true` only inbound connections do. Without the setting, the org default decides, so `capabilities().idle` promises only inbound connections and `inspect()` reports the machine's own rule. CPU work alone looks idle, and cron jobs and timers do not run while the machine sleeps.

Every machine also has a main address, `<name>.boxd.sh`, which crawlers find and probe within seconds. Each probe would reset the idle timer or wake the machine, so Beachside leaves [bot protection](https://docs.boxd.sh/guides/bot-protection.md) on: boxd answers requests to that address with a browser check. Preview URLs are separate subdomain routes that boxd never checks, so webhooks and API clients reach them, and a crawler that finds one can still wake the machine. Set `botProtection: "off"` only if non-browser clients must use the main address.

## SSH

`box.sshTarget()` returns the machine's port on the boxd SSH proxy, user `boxd`, and the proxy's host key. It authenticates with an SSH key linked to your boxd account; `sshTarget({ publicKey })` links that key first, which lets it reach every machine your account can. A machine with SSH turned off is refused. See [SSH access](/docs/guides/ssh-access/).

## Snapshots

`box.snapshot()` always saves memory and disk together; boxd has no filesystem-only capture, so `snapshots: { preserve: Preserve.FILESYSTEM }` fails at connect. boxd pauses the machine briefly and it keeps running; a restored machine resumes the captured processes under a new ID, with its own name, URL and private IP. Processes that cached the old hostname or address keep the stale value.

Every capture gets its own name and the reference remembers the captured version. `restore()` passes `snapshotVersion` to boot that exact version natively and verifies the booted version afterwards; if someone saves that snapshot name again outside Beachside, `inspect()`, `restore()` and `delete()` fail with `CONFLICT` before changing anything. A restore keeps the captured size, applies the requested network policy, your configured lifetime and preview settings, and cannot attach disks. Snapshots do not expire, so delete them when you are done. See [snapshots and volumes](/docs/guides/snapshots-and-volumes/).

## Fork

`box.fork()` uses boxd's native fork. The source pauses for a fraction of a second to hand over its memory and keeps running; the fork is a new machine that continues the source's processes, with its own name, URL and private IP. It keeps the source's size, egress and copy-on-write disk, so later writes on either machine don't reach the other. `labels` merge over the source's labels, and `lifetimeSeconds` replaces the configured lifetime. boxd pauses the automations a fork inherits, so nothing runs twice. Destroying either machine leaves the other running.

A source whose egress no longer matches the connection's `blocked`, `internet` or allowlist (for example, changed outside Beachside) is refused, because the fork would inherit it. See [Fork a running sandbox](/docs/guides/snapshots-and-volumes/#fork-a-running-sandbox).

## Storage and recovery

`suspend()` uses boxd's native pause, and `resume()` wakes the machine under the same ID. Inspecting or reopening does not wake it, and commands, file calls and processes on a suspended machine fail with `UNAVAILABLE` instead of waking it (boxd itself would wake it). Inbound traffic can still wake it.

A disk attaches to one machine at a time, including read-only mounts, with no subpaths. Disks survive destroy and must be deleted explicitly; they have no expiry. Persistence and locking on mounted disks are not established, so destroying a machine with mounts fails with `UNSUPPORTED` unless you pass `storage: "allow-unconfirmed"` (or set `cleanup: { storage: "allow-unconfirmed" }` when connecting). Before deleting the machine, Beachside flushes and freezes its writable disks (`fsfreeze`, when the image has it) so the next machine can mount them, read-only too. Stop your writers first. Cleanup reports the retained disk IDs.

A refused create carries a matching code and boxd's reason, for example `CAPACITY` for a quota. boxd writes the expiry together with the machine, on creates, restores and forks. If egress, preview setup or the first readiness check is unconfirmed, you get a partial create whose `outcome.sandbox` you can reopen and destroy. A disk whose create response was lost is not tracked; check your boxd disks and confirm it is yours before deleting it. See [recovery](/docs/guides/recovery/#partial-and-unknown-outcomes).

## Limits

- boxd sets egress on a machine created from an image once it exists, so the image's own startup can run for a moment with open egress before `blocked` or the allowlist applies. Restores carry their egress from the first boot.
- Public previews are reachable by anyone with the URL; protected previews mint machine-scoped `bxdm_` Bearer tokens that also allow exec/file/lifecycle access on that machine.
- Snapshots of machines with mounted disks are rejected, and restores cannot attach disks or change the captured size.
- Image builds and image management are unsupported, and restores take no `env`. Each connection works in one region.
- Buffered command output, stdin and file transfers are limited to 1 MiB; most filesystem operations need Python 3.
- On images that do not run systemd, processes end when the connection that started them closes, and `detach()` is refused.
- Disks survive destroy and must be deleted explicitly. Closing the client destroys nothing.

See the [provider research issue](https://github.com/beachside-compute/beachside/issues/41), [live test evidence](https://github.com/beachside-compute/beachside/blob/main/packages/providers/boxd/qualification/live-qualification.md) and the [boxd TypeScript SDK docs](https://docs.boxd.sh/reference/typescript-sdk).
