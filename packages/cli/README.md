# @beachside/cli

`beachside` creates and manages sandboxes on any Beachside provider from the command line. It is built for agents first: nothing prompts outside a terminal, every command has a stable `--json` form, and exit codes clearly indicate what to do next. People set up providers with `beachside init`, a guided setup in the terminal that is an ordinary flag-driven command everywhere else.

Install it with `npm install -g @beachside/cli` (or `bun add -g @beachside/cli`); `beachside --version` prints the installed version. Adapters are installed separately.

## Quick start

```sh
beachside init                                # guided: pick providers, paste keys, check, save profiles
# or, without questions (CI, scripts, agents):
beachside init e2b --api-key env:E2B_API_KEY
beachside create --name web
beachside exec web -- uname -a
beachside cp ./app.py web:/work/app.py
beachside push web                            # this folder's git files, to ~/work
beachside cp -r web:/home/user/work/dist ./dist
beachside rm web

beachside run -- python3 -c 'print(2 + 2)'   # create, run, always destroy
```

Install the adapter for each provider with `beachside adapter add e2b` (or `daytona`, `vercel`, ...). It runs npm in `~/.config/beachside/adapters`, installs the latest version (or a specific `<provider>@<version>`), and checks that the package exports the adapter. Third-party adapters are added by scoped package name (`beachside adapter add @acme/beachside-adapter`) or with an explicit `npm:` prefix; a bare unknown name is refused so a typo can't install someone else's package. The CLI also finds adapters installed next to itself. Adapters receive your credentials, so the current project's `node_modules` is searched only when you opt in with `"adapters": { "searchProject": true }` or `BEACHSIDE_PROJECT_ADAPTERS=1`. `beachside providers` shows what is installed and which credentials are set.

Directory copies (`cp -r` and `push`) transfer file contents, permission bits and symbolic links. Host-specific extended metadata, including macOS resource forks and extended attributes, is not preserved.

## Commands

| Command | What it does |
| --- | --- |
| `create [--name] [--image <oci-ref> \| --prepared <id>] [--network] [--label k=v] [--if-not-exists]` | Create a sandbox, print its name |
| `create --with rex\|herdr` | Also install a server reachable over your Tailscale tailnet (needs `TAILSCALE_AUTH_KEY`); prints how to connect: an address to add in Rex, or the `hc machine add` command that adds the sandbox to the Herdr app. See [Remote workspace with Rex](https://beachside.run/docs/cli/rex/) and [Servers in a sandbox](https://beachside.run/docs/cli/#servers-in-a-sandbox) |
| `ls [--offline]` | List store records with live state (`running`, `gone`, `unreachable`, ...) |
| `inspect <sandbox>` | State, expiry and reference |
| `rm <sandbox>... \| --all [--force]` | Destroy and forget; only sandboxes this CLI created unless `--force`. `--all` skips the others and reports them |
| `exec <sandbox> [--cwd] [--env K=V] [--stdin \| --stdin-file] [--timeout] [--max-output] [--no-stream] -- cmd...` | Run argv; output streams where the provider can; exit code passes through |
| `sh <sandbox> '<script>'` (or `-- '<script>'`) | Run a shell script; same flags as exec |
| `run [create and exec flags] [--keep] -- cmd...` | Create, run one command, destroy |
| `image build <oci-ref> [--name] [--refresh]` | Build an OCI image on a provider that needs a build first, and record it |
| `image ls [--remote]`, `image inspect <name>`, `image rm <name> [--force]`, `image forget <name>` | List, show, delete or drop image records; `ls --remote` lists the provider's images, `rm` deletes a built image on the provider (only builds this CLI created unless `--force`), `forget` only drops the record |
| `cp [-r] [--exclude <glob>] <src> <dst>` | Copy a file, or a directory with `-r`; one side is `<sandbox>:/path` |
| `push <sandbox>[:/dir] [path]` | Send a local folder's git-tracked and unignored files (default `.` to `~/work`); `run --push <path>` does the same before its command |
| `cat <sandbox>:/path` | Print a file |
| `init [<provider>] [--api-key] [--set k=v] [--network] [--store] [--default] [--try]` | Set up providers: guided in a terminal, flag-driven everywhere else |
| `inbox list` · `inbox inspect <name>` | Check shared usage, [managed inboxes](https://beachside.run/docs/cli/cloud/#managed-inboxes), receipts and MCP Events subscriptions. Owners and scoped organization keys can configure an inbox in one command. |
| `inbox create <name>` | Get the intake URL, MCP server and subscription arguments in the create receipt. |
| `inbox grant <name> --label <reader>` | Generate a token in the OS keychain and return a reference for claim and ack. An installer can instead supply a reader token from the target's secret store. |
| `inbox activity <name> --days 7` | View aggregate intake, repeat reads and webhook attempts for the last 1, 7 or 30 days. |
| `inbox claim <uuid>` · `inbox ack <uuid> --lease <uuid>` | Process events using an inbox reader token and an independent durable checkpoint. |
| `doctor` | Check config, credentials and the connection; creates nothing |
| `adapter add <provider\|package>[@version]...`, `adapter ls`, `adapter rm <provider\|package>...` | Install, list or remove adapters in `~/.config/beachside/adapters` |
| `providers` | Official providers, install state and missing credentials |
| `schema` | Machine-readable description of every command, flag and exit code |
| `skill [show \| setup \| status \| remove]` | Print the agent skill for this CLI, or set it up for your coding agents |
| `completion <zsh\|bash\|fish>` | Print a shell completion script |

A `<sandbox>` is a store name, a native id held in the store, or `@file.json` holding a saved sandbox reference.

## Output and exit codes

With `--json` (or `BEACHSIDE_JSON=1`) stdout holds exactly one document: `{"ok":true,"data":...}` or `{"ok":false,"error":{"code","message","retryable","outcome","hint?","known?","details?"}}`. Diagnostics go to stderr. When `rm` stops partway, `error.details` lists what was `removed`, `skipped` and `failed`.

Inside Rex or a Herdr app (herdr-core) terminal, or anywhere with `BEACHSIDE_PROGRAM_STATUS=on`, commands that change or wait on sandboxes report working/done/error on the terminal tab with the Program Status Protocol (OSC 7501). Reports go to stderr only when it is a terminal; `BEACHSIDE_PROGRAM_STATUS=off` turns them off. `cp` and `push` also show upload progress, and `run`, `exec` and `sh` send a desktop notification (OSC 777) when they finish after more than 30 seconds (`BEACHSIDE_NOTIFY_AFTER=<seconds>|off`).

| Code | Meaning |
| --- | --- |
| 0 | success |
| 1 | other failure (including a taken `--name` or an existing `cp --no-clobber` target) |
| 2 | usage error |
| 3 | not found |
| 4 | unsupported, adapter missing (`ADAPTER_NOT_INSTALLED`) or failing to load (`ADAPTER_LOAD_FAILED`), password-manager CLI not installed, or `limits.maxSandboxes` reached |
| 5 | authentication or permission, including a password-manager secret that cannot be read |
| 6 | outcome unknown: an effect may have happened, inspect before retrying |
| 7 | retryable before any effect (rate limit, capacity, timeout, unavailable) |
| 8 | partial: some steps confirmed, see `error.known` |

`exec`, `sh` and `run` exit with the remote command's exit code. Their own failures always use 125, so they never look like a command's result; providers report deadlines differently, so there is no separate deadline code. A missing exit status is 125 with `OUTCOME_UNKNOWN` and the captured output in `error.known.exec`, never 0. If `run` cannot destroy its sandbox it exits 125 with `CLEANUP_FAILED`, and the command's result is inside that one error document.

Human output from `exec`, `sh` and `run` streams as it arrives where the adapter streams process output (Daytona, E2B and Vercel today), as bytes or, for text-only transports, as text; elsewhere, and with `--json` or `--no-stream`, it is printed when the command ends, limited by `--max-output`. Streaming commands have no native deadline, so the CLI enforces `--timeout` (default 300s) itself: it asks the provider to terminate the command and exits 125 with `TIMEOUT`.

SIGINT, SIGTERM and SIGHUP all stop local waiting (and ask the provider to terminate a streaming command) and let `run` clean up, then exit 130, 143 or 129 (`INTERRUPTED` for `run`); a second signal exits at once.

## Shell completion

```sh
source <(beachside completion zsh)    # add to ~/.zshrc
source <(beachside completion bash)   # add to ~/.bashrc
beachside completion fish > ~/.config/fish/completions/beachside.fish
```

Completion covers commands, flags, `--provider` ids, `--profile` names from `beachside.json`, sandbox names for `exec`, `sh`, `inspect`, `rm`, `cp` and `cat`, and image record names for `image inspect`, `image rm` and `image forget`. Sandbox names come from the local store, so pressing tab never calls a provider.

## Agent skill

The CLI carries an agent skill that matches its own version. `beachside skill` prints the guide; `beachside skill setup` installs a short skill into `~/.agents/skills/beachside-cli/` and, when Claude Code is set up, `~/.claude/skills/beachside-cli/` that tells the agent to read the guide from the installed CLI, so upgrading needs no rerun. Add `--project` to use the current folder, `--agent` to choose agents and `--dry-run` to preview. `beachside skill status` reports each copy and `beachside skill remove` removes what setup installed. A copy installed another way is left alone unless you pass `--force`.

## Configuration

`~/.config/beachside/beachside.json` (`$XDG_CONFIG_HOME/beachside`, or `--config` / `BEACHSIDE_CONFIG`):

```json
{
  "default": "e2b",
  "profiles": {
    "e2b": { "provider": "e2b", "credentials": { "apiKey": "env:E2B_API_KEY" }, "config": { "network": "internet" } },
    "local": { "module": "./my-adapter.js", "export": "myAdapter", "config": {}, "credentials": {} }
  },
  "state": { "kind": "fs", "dir": "~/.config/beachside/state" },
  "limits": { "maxSandboxes": null }
}
```

- Profile selection: `--profile`, `BEACHSIDE_PROFILE`, `--provider`, `BEACHSIDE_PROVIDER`, then `default`.
- `provider` names an official adapter (`@beachside/<provider>`); `config` and `credentials` are that adapter's own settings. `module` and `export` load any adapter, either a definition or a bound adapter.
- Credentials can be written in the profile directly, as `env:NAME` references, or as password-manager references (below). Keep the file private (`chmod 600`) if it holds keys. Env-only providers read `DAYTONA_API_KEY` and `DAYTONA_TARGET`; `E2B_API_KEY`; `BOXD_API_KEY`, `BOXD_ORG` and optionally `BOXD_REGION`; `BOAT_API_KEY`; `FREESTYLE_API_KEY`; `ARCHIL_API_KEY`, optionally `ARCHIL_REGION` (default `aws-us-east-1`; or `aws-us-west-2`, `aws-eu-west-1`) and `ARCHIL_NETWORK=archil-managed` on the Free plan; `EXE_API_KEY`; `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID`; `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, `MODAL_APP_NAME` and `MODAL_ENVIRONMENT`.
- `limits.maxSandboxes` (or `BEACHSIDE_MAX_SANDBOXES`) caps how many sandboxes the store may hold. Unset means uncapped.

## Password managers

Any `config` or `credentials` value (including one that comes from a provider's environment variable) can name a secret in a password manager. The CLI reads it with the manager's own command-line tool, using that tool's sign-in, only when the profile connects. It never writes the value anywhere.

| Reference | Read with | Sign-in |
| --- | --- | --- |
| `op://vault/item/field` | `op read` (1Password CLI) | desktop app integration, `op signin` or `OP_SERVICE_ACCOUNT_TOKEN` |
| `bws://<secret-id>` | `bws secret get` (Bitwarden Secrets Manager CLI) | `BWS_ACCESS_TOKEN` |
| `pass://path/to/entry` | `pass show` (first line of the entry) | your GPG agent |

```json
{ "profiles": { "e2b": { "provider": "e2b", "credentials": { "apiKey": "op://Dev/E2B/credential" } } } }
```

If the tool is not installed the command exits 4 (`SECRET_TOOL_MISSING`); if it cannot read the secret it exits 5 (`SECRET_UNAVAILABLE`) with the tool's own message. Each reference is read at most once per command.

## Images

`--image` always takes an OCI reference, such as `python:3.12` or `ghcr.io/org/tool@sha256:...`. A provider-specific template or snapshot goes in the profile's `image` setting or `--prepared <id>`.

- boxd and Modal boot the OCI image directly. Nothing is built or kept.
- E2B and Daytona must build it into a prepared image first. A build is slow, may cost money, and leaves a provider-side template or snapshot behind that destroying a sandbox does not delete. So `create --image` and `run --image` only use a build already recorded for the same reference and profile; otherwise they fail with exit 4 before creating anything, naming the command to run:

  ```sh
  beachside image build python:3.12 --provider e2b   # once
  beachside run --image python:3.12 --provider e2b -- python3 --version
  ```

  Pass `--build` to build a missing image during `create` or `run`, or set `"images": { "autoBuild": true }` in `beachside.json` to always do so. Each reference is built once per profile either way.
- Vercel takes neither and rejects `--image`.

`beachside image build` records the reference as typed, the profile, the prepared image (bound to the provider account that built it) and the provider-side resources it left. Running it again for a recorded reference does nothing unless you pass `--refresh`, which builds again, for example after a mutable tag such as `python:3.12` moved; pin a digest for an exact image. `image rm <name>` deletes a built image on the provider through `images.delete` and then drops the record; it works where the provider supports image deletion (E2B and Daytona) and exits 4 with `UNSUPPORTED` elsewhere. Without `--force` it only deletes builds this CLI verifiably created, so a build recovered from an older record or of unknown ownership needs `--force`. It refuses, with no effect, a record without a confirmed build, a record that shares the same prepared image, and an image the provider reports as public, shared or still in use. An image that is already gone counts as deleted. If the delete's outcome is unknown, `rm` exits 6, keeps the record in a `deleting` state with its recovery reference, and the next `image rm` asks the provider how the original request ended instead of sending it again. If the provider gives no operation to check, the record stays built and `rm` says so; check the provider before running it again, which sends a new delete. If that check itself fails (for example the profile now reaches another account), the record stays `deleting` with its recovery reference, so a later `image rm` from the original account can still check it. `image forget` removes the record without deleting anything and prints the resources the provider still holds. `image ls --remote` lists the images the provider reports for the profile (up to 1,000), marks the ones with a local record, and says how complete the provider's listing is; a listed image is not proof that you own it. A build whose outcome is unknown (exit 6) keeps its record, and `image inspect` asks the provider again how it ended. Providers do not report a resolved digest, so records do not have one.

## State store

Sandbox references are kept as one JSON file per sandbox in `~/.config/beachside/state/sandboxes/<name>.json`, and image records in `images/<name>.json` next to it (override with `--state-dir` or `BEACHSIDE_STATE_DIR`, relative to the working directory, or `state.dir`, relative to the config file). Records hold references only, never credentials. A name is claimed before the provider call, so a crash or uncertain create leaves a record that `ls` shows. An uncertain create also keeps the SDK's recovery reference: `rm` and `inspect` use it to ask how the original request ended (never resending it) and `rm` destroys the sandbox if one was made; otherwise `rm --force` drops the record. Records are written whole (a temporary file linked or renamed into place) and updates take a short per-record lock, so concurrent CLI processes on one machine never see half-written files; `ls` skips an unreadable record with a warning. The `maxSandboxes` check is best effort under concurrent creates. The store sits behind a small per-record interface (create-if-absent, compare-and-swap update, paged list) so object storage can back it later.

## Not yet

Planned for later steps: `--lifetime`/`--idle`/`--port` create flags, detached processes and logs, preview URLs, suspend/resume/renew, `gc`, snapshots and volumes, `beachside adapter add`, an S3-compatible store, KeePassXC references, and MCP mode.

## Development

Tests run the real CLI as a subprocess against the fake provider; they make no provider calls:

```sh
bun test packages/cli
```

Inside this repository the official adapters are development dependencies of the CLI, so `bun packages/cli/src/main.ts` finds them from any directory without an adapters install.
