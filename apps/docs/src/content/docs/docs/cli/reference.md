---
title: Command reference
description: Every beachside command, flag and exit code, generated from the CLI.
---

> Generated from `beachside schema`. Run `bun run --cwd apps/docs cli:generate` after changing a command.

## Global flags

These work with every command.

| Flag                | Description                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| `--json`            | Print one JSON document on stdout (also BEACHSIDE_JSON=1)                                            |
| `--profile <name>`  | Profile from beachside.json (also BEACHSIDE_PROFILE)                                                 |
| `--provider <id>`   | Official provider from environment credentials (also BEACHSIDE_PROVIDER)                             |
| `--config <path>`   | Config file (default ~/.config/beachside/beachside.json, also BEACHSIDE_CONFIG)                      |
| `--state-dir <dir>` | State store folder (default ~/.config/beachside/state, also BEACHSIDE_STATE_DIR)                     |
| `--offline`         | Resolve org config from the last `beachside config pull` snapshot without contacting Beachside Cloud |
| `-V, --version`     | Print the CLI version                                                                                |

## Output

With `--json`, stdout holds exactly one document: `{ok:true,data,update?}` or `{ok:false,error:{code,message,retryable,outcome,hint?,known?,details?}}`. When a newer CLI version is cached, `update` carries `{current,latest,command}`. Diagnostics always go to stderr.

`exec`, `sh` and `run` exit with the remote command's exit code; their JSON data is `{exitCode,stdout,stderr,truncated}`, and run adds sandbox `{name,id,kept}`. Without --json, output streams as it arrives where the provider supports it.

## Exit codes

| Code | Meaning                                                                                                                                 |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | success                                                                                                                                 |
| 1    | other failure                                                                                                                           |
| 2    | usage error; fix the command                                                                                                            |
| 3    | not found                                                                                                                               |
| 4    | unsupported by this provider or profile, adapter missing or broken, npm or a password-manager CLI not installed, or store limit reached |
| 5    | authentication or permission failure, or an unreadable password-manager secret                                                          |
| 6    | outcome unknown: an effect may have happened, inspect before retrying                                                                   |
| 7    | retryable: rate limit, capacity, timeout or unavailable before any effect                                                               |
| 8    | partial: some steps were confirmed; read error.known                                                                                    |
| 9    | setup failed: a setup or startup step exited nonzero or timed out; error.known.sandbox names the sandbox if it was kept                 |
| 125  | exec/run: the CLI or provider failed; details in the error                                                                              |
| 130  | interrupted by SIGINT (129 for SIGHUP, 143 for SIGTERM); an interrupted run still destroys its sandbox                                  |

## init

Set up providers: install the adapter, store the key, check it works and save a profile (guided in a terminal).

```sh
beachside init [<provider>] [--profile <name>] [--api-key <key|ref>] [--set k=v]... [--network <policy>] [--store keychain|config] [--default] [--try]
```

| Flag                         | Description                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `--for <org-profile>`        | Bind personal local credentials (keychain://, op://, env:...) to an org profile without shadowing its settings      |
| `--profile <name>`           | The profile to write (default: the provider id; needed with --module)                                               |
| `--api-key <key\|ref>`       | The provider key: a value, - to read it from stdin, env:NAME, or an op://, bws://, pass:// or keychain:// reference |
| `--credential <key=value>`   | Any other credential, with the same value forms (repeatable)                                                        |
| `--set <key=value>`          | A config setting, such as target=us; JSON values are parsed (repeatable)                                            |
| `--network <policy>`         | The profile's network setting, such as internet or blocked                                                          |
| `--store <keychain\|config>` | Where a pasted or piped key goes: beachside.json (mode 0600, the default) or the OS keychain                        |
| `--default`                  | Make this profile the default                                                                                       |
| `--try`                      | Also create a sandbox, run one command and destroy it                                                               |
| `--force`                    | Replace a profile of the same name that differs                                                                     |
| `--no-check`                 | Skip asking the provider whether it accepts the key (offline setup)                                                 |
| `--no-input`                 | Never ask questions, even in a terminal (also BEACHSIDE_NO_INPUT=1 or CI)                                           |
| `--module <package\|path>`   | Set up another adapter instead of an official provider; needs --profile                                             |
| `--export <name>`            | The --module export that holds the adapter (default: default)                                                       |

Examples:

```sh
beachside init
beachside init e2b --api-key env:E2B_API_KEY --default
beachside init boxd --api-key env:BOXD_API_KEY --set org=org-123 --network internet
printf %s "$KEY" | beachside init daytona --api-key - --set target=us --store keychain
beachside init boxd --profile boxd-work --api-key op://work/boxd/key --set org=org-456
beachside init --module @acme/beachside-adapter --export acmeAdapter --profile acme --api-key env:ACME_KEY
```

## telemetry

Show or change basic CLI usage telemetry (on by default; SDK sends none).

```sh
beachside telemetry [status | enable | disable]
```

Examples:

```sh
beachside telemetry status
beachside telemetry disable
```

## create

Create a sandbox and print its name.

```sh
beachside create [--name <name>] [--image <oci-ref> | --prepared <id> | --snapshot <name>] [--network <policy>] [--ttl <duration|none>] [--idle <duration> [--wake-on-request]] [--env K=V]... [--setup <name|path>]... [--setup-cmd <shell>]... [--with rex|herdr]...
```

| Flag                         | Description                                                                                                                                                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--name <name>`              | Store name (default: generated, like sb-1a2b3)                                                                                                                                          |
| `--image <oci-ref>`          | OCI image, e.g. python:3.12; default is the profile's image                                                                                                                             |
| `--prepared <id>`            | Provider-prepared image id (template, snapshot name)                                                                                                                                    |
| `--network <policy>`         | blocked or internet; default is the profile's policy                                                                                                                                    |
| `--label <k=v>`              | Label to set (repeatable)                                                                                                                                                               |
| `--env <K=V>`                | Environment variable for every command in the sandbox (repeatable; K alone copies it from here)                                                                                         |
| `--env-file <path>`          | Read K=V lines into the sandbox environment (repeatable; --env wins)                                                                                                                    |
| `--env-set <name>`           | Attach a named env set (variables and broker grants) from org config or beachside.json (repeatable)                                                                                     |
| `--build`                    | Build --image now if this provider needs a build and none is recorded                                                                                                                   |
| `--ttl <duration>`           | Destroy the sandbox after this long even if nothing removes it, e.g. 30m or 2h, or `none` to keep it until you remove it (where the provider allows); default is the profile's lifetime |
| `--idle <duration>`          | Sleep the sandbox after this long idle, e.g. 5m; what counts as activity depends on the provider                                                                                        |
| `--wake-on-request`          | Require that a request to a preview URL wakes the sleeping sandbox; fails on providers that cannot                                                                                      |
| `--snapshot <name>`          | Restore a snapshot recorded by `beachside snapshot create` instead of an image                                                                                                          |
| `--retry <duration>`         | Keep retrying for up to this long when the provider refuses before creating anything (rate limit, capacity), e.g. 5m                                                                    |
| `--grant <integration>`      | Give the sandbox a credential-broker grant for this integration (repeatable; id=BASE_URL_ENV,API_KEY_ENV picks the variable names)                                                      |
| `--grant-ttl <duration>`     | How long the grant lasts, up to 7d (default 1h); renew it with `beachside broker grant renew <sandbox>`                                                                                 |
| `--broker <name>`            | Broker for --grant: a name in beachside.json, or cloud for your signed-in Beachside Cloud org (default: BEACHSIDE_BROKER, BEACHSIDE_BROKER_URL, defaultBroker, or cloud)                |
| `--setup <name\|path>`       | Run a named setup from beachside.json or a local script once the sandbox starts (repeatable, comma-separated)                                                                           |
| `--setup-cmd <shell>`        | Run a shell line as a setup step, after --setup (repeatable)                                                                                                                            |
| `--startup <path>`           | Run a local script every time the sandbox comes up without its processes, such as after a restore (repeatable)                                                                          |
| `--startup-cmd <shell>`      | Run a shell line as a startup step (repeatable)                                                                                                                                         |
| `--no-default-setup`         | Skip the setups the profile lists by default                                                                                                                                            |
| `--quiet-setup`              | Show setup step names and failures, not their output                                                                                                                                    |
| `--setup-timeout <duration>` | Overall limit for setup and startup, e.g. 45m (default 30m; each step 10m)                                                                                                              |
| `--cache`                    | Cache this setup as a snapshot and restore it next time, even if no named setup asks for it                                                                                             |
| `--no-cache`                 | Neither use nor build a setup cache for this sandbox                                                                                                                                    |
| `--refresh-cache`            | Build the setup cache again now, replacing the current one                                                                                                                              |
| `--board <name>`             | Mint a token on this board (your org's when signed in) and set BEACHBAR_URL and BEACHBAR_TOKEN in the sandbox; `rm` revokes it                                                          |
| `--board-role <role>`        | The token's role on the board: worker (default), lead or observer                                                                                                                       |
| `--board-agent <name>`       | The sandbox's name on the board (default: the sandbox name)                                                                                                                             |
| `--board-ttl <duration>`     | How long the board token lasts (default: --ttl, else 7d)                                                                                                                                |
| `--create-board`             | Create the --board first if it does not exist (at a terminal, create asks instead)                                                                                                      |
| `--trace`                    | Record CLI/SDK traces to Beachside Cloud and inject OTLP trace environment variables into the sandbox (on by default when signed in; pass --no-trace to disable)                        |
| `--no-trace`                 | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                                                                                         |
| `--if-not-exists`            | Return the named sandbox if it is still alive instead of failing                                                                                                                        |
| `--rm-on-failure`            | Remove the sandbox if its setup fails, instead of keeping it to look at                                                                                                                 |
| `--with <server>`            | Install and start a server reachable over your tailnet: rex or herdr (repeatable; needs TAILSCALE_AUTH_KEY, implies --network internet)                                                 |

Examples:

```sh
beachside create --name web --network internet
beachside create --name job-42 --if-not-exists --json
beachside create --name ci --env-file .env --env API_TOKEN
beachside create --name job-42 --ttl 1h
beachside create --name hook --ttl none --idle 5m --wake-on-request --startup-cmd '/app/hook &'
beachside create --name job-42 --retry 5m --json
beachside create --name web --with rex
beachside create --name web --setup node --setup-cmd 'npm i -g pnpm'
beachside create --name web --setup ./setup.sh --startup-cmd 'pnpm dev > /tmp/dev.log 2>&1 &'
beachside create --name web --setup node --cache
beachside create --name worker-1 --network internet --board api-backend
```

## ls

List sandboxes in the store with their current state.

```sh
beachside ls [--offline | --remote]
```

| Flag        | Description                                                         |
| ----------- | ------------------------------------------------------------------- |
| `--offline` | Show stored records without asking providers                        |
| `--remote`  | List the profile's sandboxes from the provider instead of the store |

Examples:

```sh
beachside ls
beachside ls --json
beachside ls --remote --provider daytona
```

## adopt

Add a sandbox from the provider's listing to the store so other commands reach it.

```sh
beachside adopt <id> [--name <name>]
```

| Flag            | Description                                    |
| --------------- | ---------------------------------------------- |
| `--name <name>` | Store name (default: generated, like sb-1a2b3) |

Examples:

```sh
beachside ls --remote
beachside adopt 4f1c2a --name worker
```

## inspect

Show a sandbox's state, expiry and reference.

```sh
beachside inspect <sandbox>
```

| Flag         | Description                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `--trace`    | Record CLI/SDK traces for this command to Beachside Cloud (on by default when signed in; pass --no-trace to disable) |
| `--no-trace` | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                      |

Examples:

```sh
beachside inspect web --json
```

## preview

Print the URL that reaches a sandbox port and whether a request wakes it.

```sh
beachside preview <sandbox> <port>
```

| Flag         | Description                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `--trace`    | Record CLI/SDK traces for this command to Beachside Cloud (on by default when signed in; pass --no-trace to disable) |
| `--no-trace` | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                      |

Examples:

```sh
beachside preview hook 8080
beachside preview web 3000 --json
```

## suspend

Suspend a sandbox on a provider that supports it; it keeps its state.

```sh
beachside suspend <sandbox>
```

| Flag         | Description                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `--trace`    | Record CLI/SDK traces for this command to Beachside Cloud (on by default when signed in; pass --no-trace to disable) |
| `--no-trace` | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                      |

Examples:

```sh
beachside suspend web
```

## resume

Resume a suspended sandbox.

```sh
beachside resume <sandbox>
```

| Flag         | Description                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `--trace`    | Record CLI/SDK traces for this command to Beachside Cloud (on by default when signed in; pass --no-trace to disable) |
| `--no-trace` | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                      |

Examples:

```sh
beachside resume web
```

## rm

Destroy sandboxes and remove their records.

```sh
beachside rm <sandbox>... | --all [--force]
```

| Flag         | Description                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `--all`      | Every sandbox in this store                                                                                          |
| `--force`    | Also destroy sandboxes this CLI did not create, or drop unreachable records                                          |
| `--trace`    | Record CLI/SDK traces for this command to Beachside Cloud (on by default when signed in; pass --no-trace to disable) |
| `--no-trace` | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                      |

Examples:

```sh
beachside rm web
beachside rm --all
```

## gc

Destroy the provider's sandboxes that carry the given labels, such as a killed job's, and prune stale setup caches.

```sh
beachside gc --label k=v... [--older-than <duration>] [--dry-run]
```

| Flag                      | Description                                                                   |
| ------------------------- | ----------------------------------------------------------------------------- |
| `--label <k=v>`           | Only sandboxes with this label set at create (repeatable; all must match)     |
| `--older-than <duration>` | Only sandboxes the provider says were created at least this long ago, e.g. 2h |
| `--dry-run`               | List what would be destroyed and change nothing                               |

Examples:

```sh
beachside gc --label run=$GITHUB_RUN_ID
beachside gc --label ci=true --older-than 2h --dry-run
```

## exec

Run a command in a sandbox; exits with the command's exit code.

```sh
beachside exec <sandbox> [--cwd <dir>] [--env K=V]... [--stdin] -- <command> [args...]
```

| Flag                   | Description                                                                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--cwd <dir>`          | Working directory in the sandbox                                                                                                                                  |
| `--env <K=V>`          | Environment variable for this command (repeatable; K alone copies it from here)                                                                                   |
| `--env-file <path>`    | Read K=V lines into this command's environment (repeatable; --env wins)                                                                                           |
| `--stdin`              | Send this process's stdin to the command                                                                                                                          |
| `--stdin-file <path>`  | Send a local file as the command's stdin                                                                                                                          |
| `--timeout <duration>` | Execution deadline, e.g. 90s or 10m (default 300s)                                                                                                                |
| `--max-output <size>`  | Captured output limit for buffered and --json output, e.g. 1m                                                                                                     |
| `--no-stream`          | Print the output when the command ends instead of as it arrives                                                                                                   |
| `--trace`              | Record CLI/SDK traces to Beachside Cloud and inject OTLP trace environment variables into this command (on by default when signed in; pass --no-trace to disable) |
| `--no-trace`           | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                                                                   |

Exits with the remote command's exit code; failures of the CLI itself exit 125.

Examples:

```sh
beachside exec web -- ls -la /
beachside exec web --cwd /work --env CI=1 -- npm test
```

## sh

Run a shell script in a sandbox; exits with its exit code.

```sh
beachside sh <sandbox> '<script>' | beachside sh <sandbox> -- '<script>' | beachside sh <sandbox> - < script.sh
```

| Flag                   | Description                                                                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--cwd <dir>`          | Working directory in the sandbox                                                                                                                                  |
| `--env <K=V>`          | Environment variable for this command (repeatable; K alone copies it from here)                                                                                   |
| `--env-file <path>`    | Read K=V lines into this command's environment (repeatable; --env wins)                                                                                           |
| `--stdin`              | Send this process's stdin to the command                                                                                                                          |
| `--stdin-file <path>`  | Send a local file as the command's stdin                                                                                                                          |
| `--timeout <duration>` | Execution deadline, e.g. 90s or 10m (default 300s)                                                                                                                |
| `--max-output <size>`  | Captured output limit for buffered and --json output, e.g. 1m                                                                                                     |
| `--no-stream`          | Print the output when the command ends instead of as it arrives                                                                                                   |
| `--trace`              | Record CLI/SDK traces to Beachside Cloud and inject OTLP trace environment variables into this command (on by default when signed in; pass --no-trace to disable) |
| `--no-trace`           | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                                                                   |

Exits with the remote command's exit code; failures of the CLI itself exit 125.

Examples:

```sh
beachside sh web 'cd /work && make test'
beachside sh web -- '-n is fine here'
beachside sh web - < setup.sh
```

## run

Create a sandbox, run one command, and always destroy it.

```sh
beachside run [create flags] [exec flags] [--keep] [--push <path>] -- <command> [args...]
```

| Flag                         | Description                                                                                                                                                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--name <name>`              | Store name (default: generated, like sb-1a2b3)                                                                                                                                          |
| `--image <oci-ref>`          | OCI image, e.g. python:3.12; default is the profile's image                                                                                                                             |
| `--prepared <id>`            | Provider-prepared image id (template, snapshot name)                                                                                                                                    |
| `--network <policy>`         | blocked or internet; default is the profile's policy                                                                                                                                    |
| `--label <k=v>`              | Label to set (repeatable)                                                                                                                                                               |
| `--env <K=V>`                | Environment variable for this command (repeatable; K alone copies it from here)                                                                                                         |
| `--env-file <path>`          | Read K=V lines into this command's environment (repeatable; --env wins)                                                                                                                 |
| `--env-set <name>`           | Attach a named env set (variables and broker grants) from org config or beachside.json (repeatable)                                                                                     |
| `--build`                    | Build --image now if this provider needs a build and none is recorded                                                                                                                   |
| `--ttl <duration>`           | Destroy the sandbox after this long even if nothing removes it, e.g. 30m or 2h, or `none` to keep it until you remove it (where the provider allows); default is the profile's lifetime |
| `--idle <duration>`          | Sleep the sandbox after this long idle, e.g. 5m; what counts as activity depends on the provider                                                                                        |
| `--wake-on-request`          | Require that a request to a preview URL wakes the sleeping sandbox; fails on providers that cannot                                                                                      |
| `--snapshot <name>`          | Restore a snapshot recorded by `beachside snapshot create` instead of an image                                                                                                          |
| `--retry <duration>`         | Keep retrying for up to this long when the provider refuses before creating anything (rate limit, capacity), e.g. 5m                                                                    |
| `--grant <integration>`      | Give the sandbox a credential-broker grant for this integration (repeatable; id=BASE_URL_ENV,API_KEY_ENV picks the variable names)                                                      |
| `--grant-ttl <duration>`     | How long the grant lasts, up to 7d (default 1h); renew it with `beachside broker grant renew <sandbox>`                                                                                 |
| `--broker <name>`            | Broker for --grant: a name in beachside.json, or cloud for your signed-in Beachside Cloud org (default: BEACHSIDE_BROKER, BEACHSIDE_BROKER_URL, defaultBroker, or cloud)                |
| `--setup <name\|path>`       | Run a named setup from beachside.json or a local script once the sandbox starts (repeatable, comma-separated)                                                                           |
| `--setup-cmd <shell>`        | Run a shell line as a setup step, after --setup (repeatable)                                                                                                                            |
| `--startup <path>`           | Run a local script every time the sandbox comes up without its processes, such as after a restore (repeatable)                                                                          |
| `--startup-cmd <shell>`      | Run a shell line as a startup step (repeatable)                                                                                                                                         |
| `--no-default-setup`         | Skip the setups the profile lists by default                                                                                                                                            |
| `--quiet-setup`              | Show setup step names and failures, not their output                                                                                                                                    |
| `--setup-timeout <duration>` | Overall limit for setup and startup, e.g. 45m (default 30m; each step 10m)                                                                                                              |
| `--cache`                    | Cache this setup as a snapshot and restore it next time, even if no named setup asks for it                                                                                             |
| `--no-cache`                 | Neither use nor build a setup cache for this sandbox                                                                                                                                    |
| `--refresh-cache`            | Build the setup cache again now, replacing the current one                                                                                                                              |
| `--board <name>`             | Mint a token on this board (your org's when signed in) and set BEACHBAR_URL and BEACHBAR_TOKEN in the sandbox; `rm` revokes it                                                          |
| `--board-role <role>`        | The token's role on the board: worker (default), lead or observer                                                                                                                       |
| `--board-agent <name>`       | The sandbox's name on the board (default: the sandbox name)                                                                                                                             |
| `--board-ttl <duration>`     | How long the board token lasts (default: --ttl, else 7d)                                                                                                                                |
| `--create-board`             | Create the --board first if it does not exist (at a terminal, create asks instead)                                                                                                      |
| `--trace`                    | Record CLI/SDK traces to Beachside Cloud and inject OTLP trace environment variables into this command (on by default when signed in; pass --no-trace to disable)                       |
| `--no-trace`                 | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                                                                                         |
| `--cwd <dir>`                | Working directory in the sandbox                                                                                                                                                        |
| `--stdin`                    | Send this process's stdin to the command                                                                                                                                                |
| `--stdin-file <path>`        | Send a local file as the command's stdin                                                                                                                                                |
| `--timeout <duration>`       | Execution deadline, e.g. 90s or 10m (default 300s)                                                                                                                                      |
| `--max-output <size>`        | Captured output limit for buffered and --json output, e.g. 1m                                                                                                                           |
| `--no-stream`                | Print the output when the command ends instead of as it arrives                                                                                                                         |
| `--keep`                     | Keep the sandbox and print its name on stderr                                                                                                                                           |
| `--push <path>`              | Send a local folder to ~/work first and run the command there                                                                                                                           |
| `--exclude <glob>`           | Skip matching paths (repeatable; a pattern without / matches any name)                                                                                                                  |
| `--include-ignored`          | Send every file, not only git-tracked and unignored ones                                                                                                                                |

Exits with the remote command's exit code; failures of the CLI itself exit 125.

Examples:

```sh
beachside run -- python3 -c 'print(2 + 2)'
beachside run --network internet -- curl -sI https://example.com
beachside run --push . --timeout 15m --ttl 30m -- sh -c 'npm ci && npm test'
beachside run --push . --setup-cmd 'npm ci' -- npm test
```

## image

Build OCI images for providers that need it, and list, delete or forget the builds.

```sh
beachside image build <oci-ref> [--name <name>] [--refresh] | ls [--remote] | inspect <name> | rm <name> [--force] | forget <name>
```

| Flag            | Description                                                             |
| --------------- | ----------------------------------------------------------------------- |
| `--name <name>` | Record name for a build (default: from the reference, like python-3-12) |
| `--refresh`     | Build again even if this reference is recorded                          |
| `--remote`      | List the images on the provider for this profile, not the local records |
| `--force`       | Delete a recorded image this CLI did not verifiably create              |

Examples:

```sh
beachside image build python:3.12 --provider e2b
beachside create --image python:3.12 --provider e2b
beachside image ls
beachside image ls --remote --provider e2b
beachside image rm python-3-12
beachside image forget python-3-12
```

## snapshot

Capture a sandbox as a snapshot, and list, inspect, delete or forget snapshots.

```sh
beachside snapshot create <sandbox> [--name <name> [--replace]] | ls [--remote] | inspect <name> | rm <name> [--force] | forget <name>
```

| Flag            | Description                                                                |
| --------------- | -------------------------------------------------------------------------- |
| `--name <name>` | Record name for a capture (default: <sandbox>-snap)                        |
| `--replace`     | Capture --name again; the old snapshot is deleted once the new one exists  |
| `--remote`      | List the snapshots on the provider for this profile, not the local records |
| `--force`       | Delete a recorded snapshot this CLI did not verifiably capture             |

Examples:

```sh
beachside snapshot create web --name deps
beachside create --snapshot deps --name web-2
beachside run --snapshot deps -- npm test
beachside snapshot create web --name deps --replace
beachside snapshot ls
beachside snapshot rm deps
```

## setup

Run setup in an existing sandbox, list named setups, or fork an org setup locally.

```sh
beachside setup <sandbox> [--setup <name|path>]... [--setup-cmd <shell>]... [--force] | setup ls | setup fork <name> [--force] | setup cache ls|rm <setup>|prune [--dry-run]
```

| Flag                         | Description                                                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `--setup <name\|path>`       | Run a named setup from beachside.json or a local script once the sandbox starts (repeatable, comma-separated)        |
| `--setup-cmd <shell>`        | Run a shell line as a setup step, after --setup (repeatable)                                                         |
| `--startup <path>`           | Run a local script every time the sandbox comes up without its processes, such as after a restore (repeatable)       |
| `--startup-cmd <shell>`      | Run a shell line as a startup step (repeatable)                                                                      |
| `--no-default-setup`         | Skip the setups the profile lists by default                                                                         |
| `--quiet-setup`              | Show setup step names and failures, not their output                                                                 |
| `--setup-timeout <duration>` | Overall limit for setup and startup, e.g. 45m (default 30m; each step 10m)                                           |
| `--force`                    | Run every step even if already recorded, or overwrite an existing local setup on `setup fork`                        |
| `--dry-run`                  | setup cache rm and prune: list what would be deleted and change nothing                                              |
| `--trace`                    | Record CLI/SDK traces for this command to Beachside Cloud (on by default when signed in; pass --no-trace to disable) |
| `--no-trace`                 | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                      |

Examples:

```sh
beachside setup ls
beachside setup fork node-tools
beachside setup web
beachside setup web --setup playwright
beachside setup web --setup node --force
beachside setup cache ls
beachside setup cache rm node
beachside setup cache prune --dry-run
```

## cp

Copy files or directories to or from a sandbox.

```sh
beachside cp [-r] <src> <dst>   (one side is <sandbox>:/path)
```

| Flag               | Description                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `--no-clobber`     | Fail instead of overwriting an existing file                                                                         |
| `-r, --recursive`  | Copy directories as one tar archive (needs tar in the sandbox)                                                       |
| `--exclude <glob>` | Skip matching paths (repeatable; a pattern without / matches any name)                                               |
| `--trace`          | Record CLI/SDK traces for this command to Beachside Cloud (on by default when signed in; pass --no-trace to disable) |
| `--no-trace`       | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                      |

Examples:

```sh
beachside cp ./app.py web:/work/app.py
beachside cp web:/work/out.json ./out.json
beachside cp -r ./src web:/work --exclude node_modules
beachside cp -r web:/work/coverage ./coverage
```

## push

Send a local folder's git-tracked and unignored files into a sandbox.

```sh
beachside push <sandbox>[:/dir] [path]   (default: . to ~/work in the sandbox)
```

| Flag                | Description                                                                                                          |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `--exclude <glob>`  | Skip matching paths (repeatable; a pattern without / matches any name)                                               |
| `--include-ignored` | Send every file, not only git-tracked and unignored ones                                                             |
| `--trace`           | Record CLI/SDK traces for this command to Beachside Cloud (on by default when signed in; pass --no-trace to disable) |
| `--no-trace`        | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                      |

Examples:

```sh
beachside push ci
beachside push ci:/srv/app ./app --exclude '*.log'
beachside exec ci --cwd /srv/app -- npm test
```

## cat

Print a file from a sandbox.

```sh
beachside cat <sandbox>:/path
```

| Flag         | Description                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `--trace`    | Record CLI/SDK traces for this command to Beachside Cloud (on by default when signed in; pass --no-trace to disable) |
| `--no-trace` | Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults                      |

Examples:

```sh
beachside cat web:/etc/os-release
```

## doctor

Check config, the provider connection and that the provider accepts the credentials, without creating anything.

```sh
beachside doctor
```

Examples:

```sh
beachside doctor --provider e2b
```

## adapter

Install, list or remove the adapters the CLI loads, in ~/.config/beachside/adapters.

```sh
beachside adapter add <provider|package>[@version]... | ls | rm <provider|package>...
```

Examples:

```sh
beachside adapter add e2b
beachside adapter add daytona vercel --json
beachside adapter add @acme/beachside-adapter@1.2.0
beachside adapter ls
beachside adapter rm e2b
```

## profile

List profiles, show where a profile's settings come from, pick the default, fork an org profile or remove one.

```sh
beachside profile ls | show [<name>] | use <name> | fork <name> [--force] | rm <name> [--force]
```

| Flag      | Description                                                                           |
| --------- | ------------------------------------------------------------------------------------- |
| `--force` | rm: remove even when stored records use it; fork: overwrite an existing local profile |

Examples:

```sh
beachside profile ls
beachside profile show e2b --json
beachside profile use boxd
beachside profile fork dev-boxd
beachside profile rm old-daytona
```

## env

List org and local env sets, inspect variables and grants, or fork an org env set locally.

```sh
beachside env ls | show <name> | fork <name> [--force]
```

| Flag      | Description                               |
| --------- | ----------------------------------------- |
| `--force` | fork: overwrite an existing local env set |

Examples:

```sh
beachside env ls
beachside env show staging
beachside env fork staging
```

## config

Pull org config for offline use, or push local profiles, setups and env sets to your org.

```sh
beachside config pull | push [<kind/name>...] [--inline-files] [--drop-local] [--note <text>] [--dry-run]
```

| Flag             | Description                                                                         |
| ---------------- | ----------------------------------------------------------------------------------- |
| `--inline-files` | push: inline local setup script files (`file:` and `./` steps) into `script:` steps |
| `--drop-local`   | push: remove pushed local shadows from beachside.json after upload                  |
| `--note <text>`  | push: version note recorded in org config history                                   |
| `--dry-run`      | push: print what would change without uploading anything                            |

Examples:

```sh
beachside config pull
beachside config push --dry-run
beachside config push profile/dev-boxd setup/node-tools --inline-files --drop-local
```

## broker

Set up credential brokers for --grant, and manage a broker's integrations, issuer allowlist, grants and canaries.

```sh
beachside broker add <name> (--url <origin> [--issuer-key <ref>] [--admin-key <ref>] | --deployment <.env.deploy>) [--default] | ls | use <name> | rm <name> | status | config show | integration <setup|list|show|create|rotate|enable|disable|delete> ... | issuer <show|allow|deny|set> ... | grant <issue|list|renew|revoke> ... | canary <issue|list|show|revoke> ... | alert <add|list|test|delete> ... [--broker <name>]
```

| Flag                      | Description                                                                                                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--broker <name>`         | The broker to manage: a name in beachside.json, or cloud for your signed-in Beachside Cloud org (default: BEACHSIDE_BROKER, BEACHSIDE_BROKER_URL, defaultBroker, or cloud) |
| `--url <origin>`          | add: the broker's HTTPS origin                                                                                                                                             |
| `--issuer-key <key\|ref>` | add: the issuer key: env:NAME, an op://, bws://, pass:// or keychain:// reference, - for stdin, or the value                                                               |
| `--admin-key <key\|ref>`  | add: the admin key, only needed to manage integrations from this machine                                                                                                   |
| `--deployment <path>`     | add: read the URL and key references from the broker's .env.deploy (BEACHSIDE_BROKER_URL, BROKER_ISSUER_KEY, BROKER_ADMIN_KEY)                                             |
| `--default`               | add: make it the default broker                                                                                                                                            |
| `--no-check`              | add: save without asking the broker about the keys                                                                                                                         |
| `--ttl <duration>`        | grant issue\|renew: how long the grant lasts, up to 7d                                                                                                                     |
| `--all`                   | grant list: every grant, with the admin key                                                                                                                                |

Examples:

```sh
beachside broker add work --deployment ./credential-broker/.env.deploy
beachside broker add work --url https://broker.example.com --issuer-key env:BROKER_ISSUER_KEY --admin-key op://infra/broker/admin
beachside broker status
beachside broker integration setup
beachside broker issuer allow openrouter
beachside create --name agent --network internet --grant github --grant openrouter --grant-ttl 7d
beachside broker grant list
beachside broker grant renew agent --ttl 7d
beachside broker canary issue openrouter --label 'decoy .env' --env > decoy.env
beachside broker integration --help   # every management command and flag
```

## board

Agent message boards: your Beachside Cloud org's boards and self-hosted beachbar Workers, side by side.

```sh
beachside board ls | create <name> | use <cloud|name> | join <name> --url --token | leave <name> | show | archive | rm --yes | set | guard | usage | tui [name] | token mint|ls|revoke | mcp [agent] | server add|ls|use|rm | <board command> [--board <name>] [--server <name>]
```

Examples:

```sh
beachside board create api-backend
beachside board use api-backend
beachside board task add 'Add a rate limiter. Done when: bun test passes.'
beachside create --name worker-1 --network internet --board api-backend
beachside board tui api-backend
beachside board mcp reviewer --role observer --ttl 8h --json
beachside board join api-backend-riley --url <board url> --token -
beachside board status --board api-backend-riley
beachside board server add local --url http://localhost:8787 --admin-key env:BEACHBAR_ADMIN_KEY
beachside board create test --server local
beachside board help   # every board command
```

## login

Sign in to Beachside Cloud with a code you approve in a browser on any device (optional; no other command needs it).

```sh
beachside login [--store keychain|config] [--no-browser]
```

| Flag                         | Description                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `--store <keychain\|config>` | Where the session goes: beachside.json (mode 0600, the default) or the OS keychain |
| `--no-browser`               | Only print the address and code; never open a browser                              |

Examples:

```sh
beachside login
beachside login --store keychain
beachside login --json   # one line with the code, one when it finishes
```

## logout

Sign out of Beachside Cloud: end the session and remove it from this machine.

```sh
beachside logout
```

Examples:

```sh
beachside logout
```

## whoami

Show the Beachside Cloud account you are signed in as, the current org and your role.

```sh
beachside whoami
```

Examples:

```sh
beachside whoami
beachside whoami --json
```

## org

List your Beachside Cloud orgs with your role in each, or pick the current one.

```sh
beachside org ls | use <slug>
```

Examples:

```sh
beachside org ls
beachside org use sandcastle
```

## inbox

Manage Cloud inboxes and MCP Events readers, inspect receipts and process leased events.

```sh
beachside inbox <list|inspect|activity|create|update|test|rotate|grant|revoke|connect|disconnect|pause|resume|replay|remove|claim|ack> [name or UUID] [--dry-run | --apply <plan-id>]
```

| Flag                          | Description                                                                                                    |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `--storage`                   | Check storage across active inboxes when listing                                                               |
| `--days <count>`              | Activity over 1 (default), 7 or 30 days                                                                        |
| `--source <kind>`             | Set a custom, github or sentry source                                                                          |
| `--event-name <name>`         | Custom event name (default webhook.received)                                                                   |
| `--auth <scheme>`             | Custom source authentication, hmac (default) or bearer                                                         |
| `--field <key:type>`          | Select a custom field (json, string, integer, number or boolean). Append ? for optional. Omit to keep all JSON |
| `--repository-id <id>`        | GitHub repository ID, also optional with Sentry                                                                |
| `--github-event <event>`      | GitHub event, issues, pull_request or push                                                                     |
| `--project <id>`              | Sentry project ID                                                                                              |
| `--installation <uuid>`       | Sentry integration installation UUID                                                                           |
| `--label <name>`              | Reader or managed destination name                                                                             |
| `--webhook`                   | Allow this reader to register its own HTTPS callbacks                                                          |
| `--url <https-url>`           | Public callback address without credentials or a query                                                         |
| `--url-env <variable>`        | Read the full callback address from this environment variable                                                  |
| `--target <id>`               | Destination ID from inspection to disconnect or replay to                                                      |
| `--attempt-before <sequence>` | Inspect older delivery attempts for --event using nextAttemptBefore                                            |
| `--before <sequence>`         | List older receipts using nextBefore from inspection                                                           |
| `--event <id>`                | Receipt ID to inspect or replay                                                                                |
| `--data`                      | Include the full payload for an owner or inboxes:manage key in JSON receipt inspection                         |
| `--dry-run`                   | Preview without submitting credentials or applying the change                                                  |
| `--yes`                       | Confirm permanent inbox removal                                                                                |
| `--secret-env <variable>`     | Read a credential from the named environment variable                                                          |
| `--apply <plan-id>`           | Apply a reviewed plan while the identity and settings still match                                              |
| `--secret-stdin`              | Supply the source secret, reader token or signing key on stdin when applying                                   |
| `--max-events <count>`        | Claim at most 1 to 50 events                                                                                   |
| `--lease <uuid>`              | Acknowledge this claim after processing the batch                                                              |
| `--accept-gap`                | Confirm reconciliation of a truncated batch when acknowledging it                                              |

Examples:

```sh
beachside inbox list --json
beachside inbox list --storage --json
beachside inbox create alerts --source custom --auth bearer --secret-env SOURCE_SECRET --json
beachside inbox update alerts --source custom --auth bearer --event-name alerts.received --dry-run --json
beachside inbox create build-alerts --source custom --event-name build.failed --field build:integer --secret-stdin --json
beachside inbox inspect build-alerts --json
beachside inbox activity build-alerts --days 7 --json
beachside inbox grant build-alerts --label investigator --webhook --secret-stdin --json
beachside inbox connect build-alerts --label releases --url https://receiver.example.com/events --secret-stdin --json
beachside inbox claim <inbox-uuid> --max-events 10 --json
beachside inbox ack <inbox-uuid> --lease <lease-uuid> --json
```

## workflow

Inspect broker connections, preview GitHub Actions trust or add a missing rule.

```sh
beachside workflow inspect <owner/repo> [--broker <name>] | trust <owner/repo> <file.yml> --event <event> --integration <id>... [--github-access <preset>] [--audience <aud>] [--broker <name>] [--apply <plan-id>]
```

| Flag                       | Description                                                                     |
| -------------------------- | ------------------------------------------------------------------------------- |
| `--broker <name>`          | Use a configured broker or the signed-in org's cloud broker                     |
| `--event <event>`          | GitHub Actions event for this default-branch workflow                           |
| `--integration <id>`       | Allow this exact integration (repeatable)                                       |
| `--github-access <preset>` | Required for GitHub connections, read-only or pr-review (includes issues write) |
| `--audience <aud>`         | First self-hosted trust only, the OIDC audience for this broker                 |
| `--apply <plan-id>`        | Create the missing rule if this preview still matches                           |

Examples:

```sh
beachside workflow inspect acme/web --json
beachside workflow trust acme/web pr-review.yml --event pull_request_target --integration github-42 --integration reviews-router --github-access pr-review --json
```

## token

Create, list or revoke your Beachside Cloud org's API tokens (BEACHSIDE_TOKEN for the SDK and CI).

```sh
beachside token create <name> [--role developer|viewer|inboxes:read|inboxes:manage] [--expires 30|90|365|never] | ls | revoke <id>
```

| Flag                                                       | Description                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------ |
| `--role <developer\|viewer\|inboxes:read\|inboxes:manage>` | create: what the token may do (default: developer)                 |
| `--expires <30\|90\|365\|never>`                           | create: days until the token stops working, or never (default: 90) |

Examples:

```sh
beachside token create my-worker
beachside token create ci --role viewer --expires 365 --json
beachside token ls
beachside token revoke 0123456789abcdefghjkmnpqrstvwxy
```

## archive

Archive a sandbox's row in the Beachside Cloud fleet; the sandbox at the provider is untouched.

```sh
beachside archive <name|sbx_id>
```

Examples:

```sh
beachside archive web
beachside archive sbx_0123456789abcdefghij
```

## providers

List official providers, whether their adapter is installed and their credentials set.

```sh
beachside providers
```

Examples:

```sh
beachside providers --json
```

## skill

Print the agent skill for this CLI, or set it up for your coding agents.

```sh
beachside skill [show | setup | status | remove] [--agent <name>]... [--project]
```

| Flag             | Description                                                                           |
| ---------------- | ------------------------------------------------------------------------------------- |
| `--agent <name>` | Only this agent: claude, codex, opencode or pi (repeatable; default: detected agents) |
| `--project`      | Use this folder's .agents/skills (and .claude/skills) instead of your home            |
| `--dry-run`      | Report what setup or remove would change without changing anything                    |
| `--force`        | Let setup replace a beachside-cli skill that beachside did not install                |

Examples:

```sh
beachside skill
beachside skill setup
beachside skill setup --project --dry-run
beachside skill status --json
beachside skill remove --agent claude
```

## upgrade

Check for a newer Beachside CLI release or upgrade the installed binary.

```sh
beachside upgrade [version] [--check]
```

| Flag      | Description                                               |
| --------- | --------------------------------------------------------- |
| `--check` | Check npm for a newer version without installing anything |

Examples:

```sh
beachside upgrade
beachside upgrade --check
beachside upgrade --check --json
beachside upgrade 0.28.1
```

## completion

Print a shell completion script for zsh, bash or fish.

```sh
beachside completion <zsh|bash|fish>
```

Examples:

```sh
source <(beachside completion zsh)   # in ~/.zshrc
source <(beachside completion bash)  # in ~/.bashrc
beachside completion fish > ~/.config/fish/completions/beachside.fish
```
