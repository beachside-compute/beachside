---
title: Boat
description: Use the Boat adapter for full Ubuntu VMs with commands, files, archive/resume, snapshots and renewal.
---

The `@beachside/boat` package implements the public Beachside adapter interface for [Boat](https://boat.dev). Install it with `npm install beachside @beachside/boat`; it is experimental. Use Node 20+ or Bun. Native SDK version: `@boatdev/sdk@1.16.0`, Boat Public API v1.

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
  } finally {
    await box.destroy();
  }
} finally {
  await client.close();
}
```

Create an API key in the Boat dashboard. `connect` verifies it with `GET /me` and scopes everything to that account id. Sandboxes made by other members of a Boat organization are outside the scope: inspect, reopen and inventory reject or skip them.

The package also exports `boat()`, which takes credentials and config in one object and returns an adapter you pass straight to `Beachside.connect`: `Beachside.connect(boat({ apiKey }))`. It is the same setup; use whichever reads better.

## Setup

| Setting                     | Default        | Notes                                                                                                                                                                                                                         |
| --------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `network`                   | `internet`     | `"internet"` (open), `"blocked"` (deny all), or `{ allow: [...] }` (1–100 domains, `*.domain` wildcards, public IPs, or public CIDRs; hosts and CIDRs can be mixed in one list).                                              |
| `image`                     | `ubuntu-24.04` | Boat's stock Ubuntu 24.04 machine. Any other value is a Boat named snapshot (`my-base`) or a `bsh_` share code, sent as `from`. OCI images are unsupported.                                                                   |
| `resources`                 | `default` type | Minimum `{ vcpus, memoryMiB }`. Picks the smallest of `small` (2 vCPU, 4 GiB), `default` (4, 8 GiB), `large` (8, 16 GiB; $100/mo plan+) or `xlarge` (16, 32 GiB; $250/mo plan+). Deprecated alias: `machine`.                 |
| `environment`               | none           | Name of a Boat environment to attach. **Omitted, sandboxes start with `noEnv`: none of your account's variables, secret files or logins.** Name an environment only for code you trust with them.                             |
| `lifecycle.lifetimeSeconds` | 900            | 60 seconds to 30 days. Boat archives (not deletes) the sandbox when it expires; `renew()` moves the deadline. The timer counts from create or resume, not from activity. `create({ lifecycle })` can override it per sandbox. |
| `snapshots.preserve`        | filesystem     | Boat snapshots keep the disk only. `Preserve.FILESYSTEM` is accepted; `Preserve.FILESYSTEM_AND_MEMORY` is rejected at connect. `lifecycle.suspension.preserve` works the same way.                                            |

Boat runs sandboxes in the EU (Germany, Finland, France) and does not let you pick a region, so `region` is rejected. Create, restore and fork accept up to 20 native `labels` (keys matching `[A-Za-z0-9][A-Za-z0-9._/-]{0,62}`, values up to 256 bytes). Mounts, snapshot requirements and image builds are unsupported.

Create-time `env` is sent as Boat's per-sandbox environment, which applies to every command and shell on top of any attached environment's variables; per-call `env` overrides a name. It works with the default `noEnv` too, so a sandbox can get its own secret without your account's. Boat allows up to 100 variables and 64 KB in all, and reserves names such as `BOAT_ID` and `BOAT_CLI_TOKEN`; the adapter rejects those before creating anything. A restore keeps the env of the snapshot's source sandbox and takes no new `env`.

## What works

Everything below is tested on every change, using the real Boat client against a simulated API. **No live Boat run has been made yet.**

| Feature           | Support                                                                                                                                                                                  | Live tested |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Compute lifecycle | Create with an `Idempotency-Key`, inspect, inventory, reference reopening, and destroy by permanent delete with confirmed teardown.                                                      | No          |
| Commands          | argv and shell, with `cwd`, `env` and create-time `env`; exact stdout/stderr bytes up to 1 MiB per stream; finite byte stdin; deadlines up to 600 seconds.                               | No          |
| Streaming output  | Live stdout/stderr as UTF-8 text from detached commands, with no 600-second cap; stop with `terminate()`. No byte output.                                                                | No          |
| Files             | Binary read and overwrite write up to 5 MiB, under `/home/user` or `/tmp`. No-clobber writes are unsupported.                                                                            | No          |
| Directories       | Native `readDirectory`, `statFile`, `fileExists`, `makeDirectory`, `removeFile` (recursive opt-in) and `moveFile` (overwrite or no-clobber).                                             | No          |
| Network controls  | `internet` (open), `blocked` (deny all) and `{ allow: [...] }` (up to 100 domains, wildcards, public IPs or CIDRs).                                                                      | No          |
| Suspend/resume    | `suspend()` archives the disk and stops the machine; `resume()` restores the disk onto a fresh machine. Memory, processes and connections are not kept.                                  | No          |
| Renewal           | `renew()` sets a new auto-stop window of 60 seconds to 30 days.                                                                                                                          | No          |
| Snapshots         | Capture the disk of a running or archived sandbox as a named snapshot; inspect, list, restore onto a fresh machine (with optional labels) and delete. See below.                         | No          |
| Fork              | Native `box.fork()` copies a running sandbox's disk onto a fresh independent machine without stopping the source; supports `labels` and `lifetimeSeconds`.                               | No          |
| Previews          | `preview(port)` hosts the port on an ungated Boat HTTPS URL; anyone holding the URL can open it. Boat's token-gated URLs are not used, because they carry the token in the query string. | No          |
| Unsupported       | Snapshot sharing, restore size overrides, volumes, protected previews, piped input, byte streaming, terminals, symlink-following stat, file copy and regions.                            | —           |

## SSH

`box.sshTarget({ publicKey })` authorizes your OpenSSH public key on that sandbox and returns its address and SSH user, with the host key when Boat sends one. See [SSH access](/docs/guides/ssh-access/).

## Snapshots

`box.snapshot()` saves the sandbox's disk as a Boat [named snapshot](https://docs.boat.dev/api/v1) and waits for it to be ready. A running sandbox takes a fresh capture first, which can take minutes; an archived one saves the disk its stop already captured and stays archived. Memory, processes and connections are not kept: `snapshot.restore()` creates a new sandbox from the snapshot on a fresh machine of the type it was saved from, with the same `environment` or `noEnv` setting as any other create.

Each capture gets its own name (`beachside-snapshot-…`), because saving an existing Boat name replaces what it holds. The reference also records the frozen capture behind the name, so if the name is saved again outside Beachside, `inspect()`, `restore()` and `delete()` on the old reference reject with `CONFLICT` instead of using the new contents.

`client.snapshots.list()` returns every named snapshot in the account, including ones you saved with the Boat CLI or dashboard. Named snapshots are kept until you delete them and count toward your Boat plan's snapshot allowance; destroying the source sandbox does not remove them.

## How streamed commands work

`processes.start({ output: { mode: "stream" } })` starts the command detached, so Boat's 600-second limit does not apply, then follows `GET /commands/{processId}/stream`. Boat sends output there as UTF-8 text with byte offsets, and ends each connection after 10 minutes with a reconnect line; the adapter reattaches from those offsets, so nothing is lost or repeated. A dropped connection is reattached for up to 60 seconds. Invalid UTF-8 in the command's output is replaced by Boat, so byte output (`format: "bytes"`) and callback exec are not supported. Stdin is `/dev/null`. `terminate()` stops the command through Boat's stop endpoint; `detach()` leaves it running.

## How commands keep bytes and arguments

Boat runs one shell string and returns stdout/stderr as UTF-8 text. To keep argv as separate arguments and output as exact bytes, the adapter sends a small POSIX `sh` wrapper: arguments are single-quoted, the command's stdout and stderr go to private files under `/tmp`, and the wrapper returns the exit code, the byte counts and base64 of each stream (bounded in the guest). Finite stdin is uploaded to a `/tmp/beachside-stdin-*` file first and removed after the command. Your image needs `sh`, `mktemp`, `base64`, `head`, `wc` and `env`, which the stock Ubuntu machine has.

Shell commands run as `/bin/sh -c`, as Boat's `user` account. A command that hits its deadline is stopped by Boat and reported as `OUTCOME_UNKNOWN`, because its output is not returned.

## Destroy, suspend and recovery

`destroy()` permanently deletes the sandbox and its automatic snapshots with `DELETE /sandboxes/{id}` and the `X-Ascii-Confirm-Delete` header, then waits for Boat's deletion operation to finish removing the machine. Named snapshots survive, because Boat keeps them independent of their source.

`suspend()` is Boat's stop: it saves the disk first and is refused if that save fails, leaving the sandbox running. An archived sandbox uses no machine time; Boat keeps its disk free for 14 days.

Beachside sends each mutation once; the generated client and the adapter add no retries, and the SDK's convenience helpers that resend commands are not used. Create sends the Beachside submission id as Boat's `Idempotency-Key`. A refusal Boat documents as having no effect (4xx, `retryable: true`, `sandbox_restoring`, or `503 no_ready_machine`/`out_of_capacity`) is reported as that error. A lost response, `409 idempotency_in_progress` or another 5xx is `OUTCOME_UNKNOWN`. A lost or failed command result is never replayed, because Boat documents commands as not idempotent.

If provisioning outlasts the in-call wait, the sandbox id is already saved and Beachside finishes by reading its state. If a create ends `cancelled` or `error`, the error's `outcome.sandbox` holds the reference so you can inspect or destroy it.

## Limits

- Not yet tested against the live Boat service.
- No volumes, protected previews, piped input, byte streaming, terminals, file copy, symlink-following stat or region selection.
- Command deadlines go up to 600 seconds; run longer work as a streamed process.
- Files are limited to 5 MiB, under `/home/user` or `/tmp`, and no-clobber writes are unsupported.
- Suspend archives the disk only; memory, processes and connections are lost.
- Previews are public: anyone with the URL can open the port.
- Named snapshots count toward your Boat plan's allowance and survive the sandbox, so delete them when done.

See the [provider research issue](https://github.com/beachside-compute/beachside/issues/40), [Boat API docs](https://docs.boat.dev/api/v1) and [TypeScript SDK docs](https://docs.boat.dev/sdks/typescript).
