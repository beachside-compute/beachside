---
title: Sign in to Beachside Cloud
description: Sign the beachside CLI in to Beachside Cloud with a code, see who you are signed in as, and pick the org you work in.
---

Signing in is optional. Every other command, and the SDK, works the same whether you are signed in or not.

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

## Sign out

```sh
beachside logout
```

This ends the session on the server and removes it from this machine. If the server cannot be reached, the CLI still removes the session locally and says that it may still exist on the server until it expires.

## Local development and staging

Set `BEACHSIDE_CLOUD_URL` to sign in somewhere else, such as `http://localhost:5173`. Plain `http` is allowed only for `localhost`. A session from one address is never sent to another: with `BEACHSIDE_CLOUD_URL` pointing elsewhere, commands ask you to sign in there first.
