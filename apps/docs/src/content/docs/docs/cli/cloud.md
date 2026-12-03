---
title: Sign in to Beachside Cloud
description: Sign the beachside CLI in to Beachside Cloud with a code, see who you are signed in as, and pick the org you work in.
---

Signing in is optional. Every other command, and the SDK, works the same whether you are signed in or not. Signed in, the CLI also keeps your current org's fleet in step with the sandboxes it creates and removes (Beachside Cloud sync), as described below.

## Sign in

```sh
beachside login
```

The CLI prints an address and a short code:

```text
To sign in, open https://cloud.beachsidecompute.com/sign-in/device on any device and enter the code WDJB-MJHT
or open https://cloud.beachsidecompute.com/sign-in/device?user_code=WDJBMJHT
The code expires in 10 minutes. Waiting for approval…
```

Open the address on any device, such as your phone, sign in there if you need to, check that the code matches, and approve. The CLI finishes on its own. On a desktop it also opens the page in your browser; over SSH, in CI or with `--no-browser` it only prints it.

The code works once and expires after 10 minutes. If you deny it, or it expires, nothing is saved; run `beachside login` again.

With `--json`, `login` prints one line as soon as the code is ready and a second when it finishes, so an agent can show the code to a person while it waits:

```json
{"ok":true,"data":{"state":"pending","verificationUri":"https://cloud.beachsidecompute.com/sign-in/device","verificationUriComplete":"https://cloud.beachsidecompute.com/sign-in/device?user_code=WDJBMJHT","userCode":"WDJB-MJHT","expiresIn":600}}
{"ok":true,"data":{"state":"signed_in","url":"https://cloud.beachsidecompute.com","user":{"id":"…","email":"you@example.com","name":"…"},"org":{"id":"org_…","slug":"you","name":"Your Org","role":"owner"},"store":"config","config":"…"}}
```

## Where the session is kept

Like provider keys from `beachside init`, the session goes in `beachside.json`, readable only by you, under `cloud`. `beachside login --store keychain` keeps it in the OS keychain instead and writes only a `keychain://` reference to the file.

The CLI sends the session only to the address that issued it, and never prints it. A session lasts seven days and is extended each time you use it, so a CLI you use at least weekly stays signed in. The CLI names itself to the server with its version, OS and machine name, so you can tell its sessions apart.

## Who you are and which org

```sh
beachside whoami          # account, current org and your role in it
beachside org ls          # your orgs and your role in each
beachside org use acme    # make acme the current org
```

The current org starts as your personal org. `org use` stores the org's id, not its name, so renaming the org does not break it. Both take `--json`.

When you are not signed in, or the session has expired or was ended, `whoami` and `org` exit with code 5 and tell you to run `beachside login`.

## Your sandboxes in the fleet

Signed in with an org chosen, the CLI keeps a record of each sandbox it creates in your current org's fleet, so it shows in the dashboard. Provider calls still go straight from your machine to the provider with your keys; Beachside Cloud never sees those keys.

Each record holds the sandbox's name, status, provider, creation time, labels and image, and the provider's reference to it (such as its id). It never holds keys, tokens, setup commands, command text or output. Names are yours within the org: a teammate's `dev` sandbox is a separate row from yours.

### Create, then confirm

`beachside create` (and `run`, which creates a sandbox too) registers the sandbox with Beachside Cloud **before** anything happens at the provider, so the fleet never misses a sandbox you made. If Beachside Cloud cannot be reached, or refuses, the create stops there with one line, nothing is created at the provider, and the name is free again:

```text
Beachside Cloud is unreachable, retrying (2 of 3)
Beachside Cloud is unreachable, retrying (3 of 3)
beachside: Beachside Cloud is unreachable (unreachable after 3 tries); try again later, or turn Beachside Cloud sync off with `cloud.reporting: false`
```

An expired or revoked session fails at once, with no retries, and tells you to run `beachside login`.

Once the provider answers, the CLI confirms: the record shows the sandbox as running, with the provider's reference, or as failed when the provider refused it.

### Remove

`beachside rm` destroys the sandbox at the provider first, always, and then deletes its record. A Beachside Cloud outage never stops a sandbox from being removed.

### When an update does not arrive

If a confirm or delete cannot be delivered, the sandbox stays as it is on your machine and the update is kept as **pending**. The CLI says exactly what is out of step:

```text
warning: web is running, but Beachside Cloud still shows it as "creating" (timed out after 3 tries). Run `beachside sync web` to retry now. Otherwise it syncs with your next create, rm, ls or whoami.
```

Pending updates are sent again only by commands that already talk to Beachside Cloud: `create`, `rm`, `ls`, `whoami` and `sync`. `ls` and `whoami` try once, so they never wait long; anything still pending gets at most one note. `exec`, `sh`, `cp` and every other command make no Beachside Cloud call and wait for nothing. `beachside ls` marks a sandbox whose update is pending with `*` after its state (`"pending": true` with `--json`), and tells Beachside Cloud which sandboxes it listed, so the fleet shows when each was last seen.

```sh
beachside sync        # send every pending update for the current org
beachside sync web    # only web's
```

`sync` only resends; it says `Nothing to sync` when nothing is pending.

Pending updates live in your state directory, one file per sandbox under `cloud-pending/<org id>/`, readable only by you. Each holds the cloud address, org, sandbox, the update and why it failed; never a token. A newer update for the same sandbox replaces an older one, and a delete replaces a confirm. Updates belong to the org and address they were written for: after you sign out, switch org or your session is revoked, they are kept, and go out with the next command once you are signed in to that org again.

### Retries

Every Beachside Cloud call is retried only when trying again can help: no connection, a timeout, `429` or a `5xx` answer (honoring `Retry-After`). Any other answer, such as `401` or `403`, fails at once. A call gets 3 attempts in all, 4 seconds each, about 300 ms and then 800 ms apart, within 15 seconds overall. Each retry prints one line on stderr, such as `Beachside Cloud timed out, retrying (2 of 3)`; with `--json`, retries and pending warnings are JSON lines on stderr instead (`{"event":"cloud_retry",…}`, `{"event":"cloud_pending",…}`), and stdout keeps its single result.

### Archive a fleet row

```sh
beachside archive web
beachside archive sbx_0123456789abcdefghij
```

`archive` removes a row from the org's fleet and does not touch the sandbox at the provider. Give a sandbox name or the `sbx_` id the dashboard shows; when several rows share the name, the CLI lists them with their owner and when each was last seen, and asks for the id. It needs a sign-in with an org chosen.

### Turn it off

Set `"reporting": false` under `cloud` in `beachside.json`, or set `BEACHSIDE_CLOUD_REPORTING=0`. With sync off, or signed out, every command works exactly as it does without Beachside Cloud and makes no Beachside Cloud call.

## Sign out

```sh
beachside logout
```

This ends the session on the server and removes it from this machine. If the server cannot be reached, the CLI still removes the session locally and says that it may still exist on the server until it expires.

## Local development and staging

Set `BEACHSIDE_CLOUD_URL` to sign in somewhere else, such as `http://localhost:5173`. Plain `http` is allowed only for `localhost`. A session from one address is never sent to another: with `BEACHSIDE_CLOUD_URL` pointing elsewhere, commands ask you to sign in there first.
