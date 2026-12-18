import { parseArgs } from "node:util";
import manifest from "../package.json" with { type: "json" };
import {
  catCommand,
  cpCommand,
  createCommand,
  doctorCommand,
  execCommand,
  Flags,
  adoptCommand,
  inspectCommand,
  previewCommand,
  lifecycleCommand,
  lsCommand,
  providersCommand,
  pushCommand,
  rmCommand,
  runCommand,
  shCommand,
  setupCommand,
} from "./commands";
import {
  commandExitCode,
  describeError,
  managementExitCode,
  Output,
  redact,
  usage,
  type Streams,
} from "./output";
import { Session, type Context } from "./session";
import { imageCommand } from "./images";
import { snapshotCommand } from "./snapshots";
import { skillCommand } from "./skill";
import { adapterCommand } from "./adapters";
import { profileCommand } from "./profiles";
import { configActions, configCommand, envActions, envCommand } from "./org-config-commands";
import { brokerActions, brokerCommand, managedGroups } from "./broker";
import { boardCommand } from "./board";
import {
  loginCommand,
  logoutCommand,
  orgActions,
  orgCommand,
  whoamiCommand,
} from "./cloud-account";
import { archiveCommand } from "./cloud-fleet";
import { tokenActions, tokenCommand } from "./cloud-tokens";
import { inboxCommand } from "./inbox";
import { inboxActions, inboxFlags } from "./inbox-flags";
import { workflowCommand } from "./workflow";
import { initCommand, initFlagSpecs, interactive } from "./init";
import { gcCommand } from "./gc";
import { complete, completionCommand, formatCompletion } from "./completion";
import { configJsonSchema, type Env } from "./config";
import { programStatus } from "./program-status";
import { eventProperties, record, telemetryCommand, type Delivery } from "./telemetry";
import {
  formatUpdateNotice,
  maybeSpawnUpdateCheck,
  readCachedUpdate,
  runBackgroundUpdateCheck,
  upgradeCommand,
} from "./update";

type FlagSpec = {
  type: "string" | "boolean";
  multiple?: boolean;
  short?: string;
  value?: string;
  description: string;
};

type CommandSpec = {
  name: string;
  summary: string;
  usage: string;
  flags: Readonly<Record<string, FlagSpec>>;
  /** Accepts a command after `--`. */
  passthrough: boolean;
  /** exec-style commands pass the remote exit code through and use 125 for CLI failures. */
  remoteExit: boolean;
  /**
   * Reads only the global flags and `--broker`; every other argument reaches the command as given.
   * `--help` shows this command's help before an action or after one of `local`, else it passes on.
   */
  raw?: { local: readonly string[] };
  examples: readonly string[];
  run: (session: Session, flags: Flags) => Promise<number>;
};

const globalFlags = {
  json: {
    type: "boolean",
    description: "Print one JSON document on stdout (also BEACHSIDE_JSON=1)",
  },
  profile: {
    type: "string",
    value: "name",
    description: "Profile from beachside.json (also BEACHSIDE_PROFILE)",
  },
  provider: {
    type: "string",
    value: "id",
    description: "Official provider from environment credentials (also BEACHSIDE_PROVIDER)",
  },
  config: {
    type: "string",
    value: "path",
    description: "Config file (default ~/.config/beachside/beachside.json, also BEACHSIDE_CONFIG)",
  },
  "state-dir": {
    type: "string",
    value: "dir",
    description: "State store folder (default ~/.config/beachside/state, also BEACHSIDE_STATE_DIR)",
  },
  offline: {
    type: "boolean",
    description:
      "Resolve org config from the last `beachside config pull` snapshot without contacting Beachside Cloud",
  },
  help: { type: "boolean", short: "h", description: "Show help" },
  version: { type: "boolean", short: "V", description: "Print the CLI version" },
} satisfies Record<string, FlagSpec>;

/** Flags that pick what runs in a sandbox after it starts; shared by create, run and setup. */
const setupFlags = {
  setup: {
    type: "string",
    multiple: true,
    value: "name|path",
    description:
      "Run a named setup from beachside.json or a local script once the sandbox starts (repeatable, comma-separated)",
  },
  "setup-cmd": {
    type: "string",
    multiple: true,
    value: "shell",
    description: "Run a shell line as a setup step, after --setup (repeatable)",
  },
  startup: {
    type: "string",
    multiple: true,
    value: "path",
    description:
      "Run a local script every time the sandbox comes up without its processes, such as after a restore (repeatable)",
  },
  "startup-cmd": {
    type: "string",
    multiple: true,
    value: "shell",
    description: "Run a shell line as a startup step (repeatable)",
  },
  "no-default-setup": {
    type: "boolean",
    description: "Skip the setups the profile lists by default",
  },
  "quiet-setup": {
    type: "boolean",
    description: "Show setup step names and failures, not their output",
  },
  "setup-timeout": {
    type: "string",
    value: "duration",
    description: "Overall limit for setup and startup, e.g. 45m (default 30m; each step 10m)",
  },
} satisfies Record<string, FlagSpec>;

/** Setup cache controls; shared by create and run. */
const cacheFlags = {
  cache: {
    type: "boolean",
    description:
      "Cache this setup as a snapshot and restore it next time, even if no named setup asks for it",
  },
  "no-cache": {
    type: "boolean",
    description: "Neither use nor build a setup cache for this sandbox",
  },
  "refresh-cache": {
    type: "boolean",
    description: "Build the setup cache again now, replacing the current one",
  },
} satisfies Record<string, FlagSpec>;

const createFlags = {
  name: {
    type: "string",
    value: "name",
    description: "Store name (default: generated, like sb-1a2b3)",
  },
  image: {
    type: "string",
    value: "oci-ref",
    description: "OCI image, e.g. python:3.12; default is the profile's image",
  },
  prepared: {
    type: "string",
    value: "id",
    description: "Provider-prepared image id (template, snapshot name)",
  },
  network: {
    type: "string",
    value: "policy",
    description: "blocked or internet; default is the profile's policy",
  },
  label: { type: "string", multiple: true, value: "k=v", description: "Label to set (repeatable)" },
  env: {
    type: "string",
    multiple: true,
    value: "K=V",
    description:
      "Environment variable for every command in the sandbox (repeatable; K alone copies it from here)",
  },
  "env-file": {
    type: "string",
    multiple: true,
    value: "path",
    description: "Read K=V lines into the sandbox environment (repeatable; --env wins)",
  },
  "env-set": {
    type: "string",
    multiple: true,
    value: "name",
    description:
      "Attach a named env set (variables and broker grants) from org config or beachside.json (repeatable)",
  },
  build: {
    type: "boolean",
    description: "Build --image now if this provider needs a build and none is recorded",
  },
  ttl: {
    type: "string",
    value: "duration",
    description:
      "Destroy the sandbox after this long even if nothing removes it, e.g. 30m or 2h, or `none` to keep it until you remove it (where the provider allows); default is the profile's lifetime",
  },
  idle: {
    type: "string",
    value: "duration",
    description:
      "Sleep the sandbox after this long idle, e.g. 5m; what counts as activity depends on the provider",
  },
  "wake-on-request": {
    type: "boolean",
    description:
      "Require that a request to a preview URL wakes the sleeping sandbox; fails on providers that cannot",
  },
  snapshot: {
    type: "string",
    value: "name",
    description: "Restore a snapshot recorded by `beachside snapshot create` instead of an image",
  },
  retry: {
    type: "string",
    value: "duration",
    description:
      "Keep retrying for up to this long when the provider refuses before creating anything (rate limit, capacity), e.g. 5m",
  },
  grant: {
    type: "string",
    multiple: true,
    value: "integration",
    description:
      "Give the sandbox a credential-broker grant for this integration (repeatable; id=BASE_URL_ENV,API_KEY_ENV picks the variable names)",
  },
  "grant-ttl": {
    type: "string",
    value: "duration",
    description:
      "How long the grant lasts, up to 7d (default 1h); renew it with `beachside broker grant renew <sandbox>`",
  },
  broker: {
    type: "string",
    value: "name",
    description:
      "Broker for --grant: a name in beachside.json, or cloud for your signed-in Beachside Cloud org (default: BEACHSIDE_BROKER, BEACHSIDE_BROKER_URL, defaultBroker, or cloud)",
  },
  ...setupFlags,
  ...cacheFlags,
  board: {
    type: "string",
    value: "name",
    description:
      "Mint a token on this board (your org's when signed in) and set BEACHBAR_URL and BEACHBAR_TOKEN in the sandbox; `rm` revokes it",
  },
  "board-role": {
    type: "string",
    value: "role",
    description: "The token's role on the board: worker (default), lead or observer",
  },
  "board-agent": {
    type: "string",
    value: "name",
    description: "The sandbox's name on the board (default: the sandbox name)",
  },
  "board-ttl": {
    type: "string",
    value: "duration",
    description: "How long the board token lasts (default: --ttl, else 7d)",
  },
  "create-board": {
    type: "boolean",
    description:
      "Create the --board first if it does not exist (at a terminal, create asks instead)",
  },
  trace: {
    type: "boolean",
    description:
      "Record CLI/SDK traces to Beachside Cloud and inject OTLP trace environment variables into the sandbox (on by default when signed in; pass --no-trace to disable)",
  },
  "no-trace": {
    type: "boolean",
    description:
      "Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults",
  },
} satisfies Record<string, FlagSpec>;

const execFlags = {
  cwd: { type: "string", value: "dir", description: "Working directory in the sandbox" },
  env: {
    type: "string",
    multiple: true,
    value: "K=V",
    description: "Environment variable for this command (repeatable; K alone copies it from here)",
  },
  "env-file": {
    type: "string",
    multiple: true,
    value: "path",
    description: "Read K=V lines into this command's environment (repeatable; --env wins)",
  },
  stdin: { type: "boolean", description: "Send this process's stdin to the command" },
  "stdin-file": {
    type: "string",
    value: "path",
    description: "Send a local file as the command's stdin",
  },
  timeout: {
    type: "string",
    value: "duration",
    description: "Execution deadline, e.g. 90s or 10m (default 300s)",
  },
  "max-output": {
    type: "string",
    value: "size",
    description: "Captured output limit for buffered and --json output, e.g. 1m",
  },
  "no-stream": {
    type: "boolean",
    description: "Print the output when the command ends instead of as it arrives",
  },
  trace: {
    type: "boolean",
    description:
      "Record CLI/SDK traces to Beachside Cloud and inject OTLP trace environment variables into this command (on by default when signed in; pass --no-trace to disable)",
  },
  "no-trace": {
    type: "boolean",
    description:
      "Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults",
  },
} satisfies Record<string, FlagSpec>;

const sandboxTraceFlags = {
  trace: {
    type: "boolean",
    description:
      "Record CLI/SDK traces for this command to Beachside Cloud (on by default when signed in; pass --no-trace to disable)",
  },
  "no-trace": {
    type: "boolean",
    description:
      "Disable tracing for this command, overriding BEACHSIDE_TRACES, profile, config and org defaults",
  },
} satisfies Record<string, FlagSpec>;

const excludeFlag = {
  type: "string",
  multiple: true,
  value: "glob",
  description: "Skip matching paths (repeatable; a pattern without / matches any name)",
} satisfies FlagSpec;

const pushFlags = {
  exclude: excludeFlag,
  "include-ignored": {
    type: "boolean",
    description: "Send every file, not only git-tracked and unignored ones",
  },
} satisfies Record<string, FlagSpec>;

export const commands: readonly CommandSpec[] = [
  {
    name: "init",
    summary:
      "Set up providers: install the adapter, store the key, check it works and save a profile (guided in a terminal)",
    usage:
      "beachside init [<provider>] [--profile <name>] [--api-key <key|ref>] [--set k=v]... [--network <policy>] [--store keychain|config] [--default] [--try]",
    flags: initFlagSpecs,
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside init",
      "beachside init e2b --api-key env:E2B_API_KEY --default",
      "beachside init boxd --api-key env:BOXD_API_KEY --set org=org-123 --network internet",
      'printf %s "$KEY" | beachside init daytona --api-key - --set target=us --store keychain',
      "beachside init boxd --profile boxd-work --api-key op://work/boxd/key --set org=org-456",
      "beachside init --module @acme/beachside-adapter --export acmeAdapter --profile acme --api-key env:ACME_KEY",
    ],
    run: initCommand,
  },
  {
    name: "telemetry",
    summary: "Show or change basic CLI usage telemetry (on by default; SDK sends none)",
    usage: "beachside telemetry [status | enable | disable]",
    flags: {},
    passthrough: false,
    remoteExit: false,
    examples: ["beachside telemetry status", "beachside telemetry disable"],
    run: telemetryCommand,
  },
  {
    name: "create",
    summary: "Create a sandbox and print its name",
    usage:
      "beachside create [--name <name>] [--image <oci-ref> | --prepared <id> | --snapshot <name>] [--network <policy>] [--ttl <duration|none>] [--idle <duration> [--wake-on-request]] [--env K=V]... [--setup <name|path>]... [--setup-cmd <shell>]... [--with rex|herdr]...",
    flags: {
      ...createFlags,
      "if-not-exists": {
        type: "boolean",
        description: "Return the named sandbox if it is still alive instead of failing",
      },
      "rm-on-failure": {
        type: "boolean",
        description: "Remove the sandbox if its setup fails, instead of keeping it to look at",
      },
      with: {
        type: "string",
        multiple: true,
        value: "server",
        description:
          "Install and start a server reachable over your tailnet: rex or herdr (repeatable; needs TAILSCALE_AUTH_KEY, implies --network internet)",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside create --name web --network internet",
      "beachside create --name job-42 --if-not-exists --json",
      "beachside create --name ci --env-file .env --env API_TOKEN",
      "beachside create --name job-42 --ttl 1h",
      "beachside create --name hook --ttl none --idle 5m --wake-on-request --startup-cmd '/app/hook &'",
      "beachside create --name job-42 --retry 5m --json",
      "beachside create --name web --with rex",
      "beachside create --name web --setup node --setup-cmd 'npm i -g pnpm'",
      "beachside create --name web --setup ./setup.sh --startup-cmd 'pnpm dev > /tmp/dev.log 2>&1 &'",
      "beachside create --name web --setup node --cache",
      "beachside create --name worker-1 --network internet --board api-backend",
    ],
    run: createCommand,
  },
  {
    name: "ls",
    summary: "List sandboxes in the store with their current state",
    usage: "beachside ls [--offline | --remote]",
    flags: {
      offline: { type: "boolean", description: "Show stored records without asking providers" },
      remote: {
        type: "boolean",
        description: "List the profile's sandboxes from the provider instead of the store",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: ["beachside ls", "beachside ls --json", "beachside ls --remote --provider daytona"],
    run: lsCommand,
  },
  {
    name: "adopt",
    summary: "Add a sandbox from the provider's listing to the store so other commands reach it",
    usage: "beachside adopt <id> [--name <name>]",
    flags: {
      name: {
        type: "string",
        value: "name",
        description: "Store name (default: generated, like sb-1a2b3)",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: ["beachside ls --remote", "beachside adopt 4f1c2a --name worker"],
    run: adoptCommand,
  },
  {
    name: "inspect",
    summary: "Show a sandbox's state, expiry and reference",
    usage: "beachside inspect <sandbox>",
    flags: sandboxTraceFlags,
    passthrough: false,
    remoteExit: false,
    examples: ["beachside inspect web --json"],
    run: inspectCommand,
  },
  {
    name: "preview",
    summary: "Print the URL that reaches a sandbox port and whether a request wakes it",
    usage: "beachside preview <sandbox> <port>",
    flags: sandboxTraceFlags,
    passthrough: false,
    remoteExit: false,
    examples: ["beachside preview hook 8080", "beachside preview web 3000 --json"],
    run: previewCommand,
  },
  {
    name: "suspend",
    summary: "Suspend a sandbox on a provider that supports it; it keeps its state",
    usage: "beachside suspend <sandbox>",
    flags: sandboxTraceFlags,
    passthrough: false,
    remoteExit: false,
    examples: ["beachside suspend web"],
    run: lifecycleCommand("suspend"),
  },
  {
    name: "resume",
    summary: "Resume a suspended sandbox",
    usage: "beachside resume <sandbox>",
    flags: sandboxTraceFlags,
    passthrough: false,
    remoteExit: false,
    examples: ["beachside resume web"],
    run: lifecycleCommand("resume"),
  },
  {
    name: "rm",
    summary: "Destroy sandboxes and remove their records",
    usage: "beachside rm <sandbox>... | --all [--force]",
    flags: {
      all: { type: "boolean", description: "Every sandbox in this store" },
      force: {
        type: "boolean",
        description: "Also destroy sandboxes this CLI did not create, or drop unreachable records",
      },
      ...sandboxTraceFlags,
    },
    passthrough: false,
    remoteExit: false,
    examples: ["beachside rm web", "beachside rm --all"],
    run: rmCommand,
  },
  {
    name: "gc",
    summary:
      "Destroy the provider's sandboxes that carry the given labels, such as a killed job's, and prune stale setup caches",
    usage: "beachside gc --label k=v... [--older-than <duration>] [--dry-run]",
    flags: {
      label: {
        type: "string",
        multiple: true,
        value: "k=v",
        description: "Only sandboxes with this label set at create (repeatable; all must match)",
      },
      "older-than": {
        type: "string",
        value: "duration",
        description:
          "Only sandboxes the provider says were created at least this long ago, e.g. 2h",
      },
      "dry-run": {
        type: "boolean",
        description: "List what would be destroyed and change nothing",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside gc --label run=$GITHUB_RUN_ID",
      "beachside gc --label ci=true --older-than 2h --dry-run",
    ],
    run: gcCommand,
  },
  {
    name: "exec",
    summary: "Run a command in a sandbox; exits with the command's exit code",
    usage: "beachside exec <sandbox> [--cwd <dir>] [--env K=V]... [--stdin] -- <command> [args...]",
    flags: execFlags,
    passthrough: true,
    remoteExit: true,
    examples: [
      "beachside exec web -- ls -la /",
      "beachside exec web --cwd /work --env CI=1 -- npm test",
    ],
    run: execCommand,
  },
  {
    name: "sh",
    summary: "Run a shell script in a sandbox; exits with its exit code",
    usage:
      "beachside sh <sandbox> '<script>' | beachside sh <sandbox> -- '<script>' | beachside sh <sandbox> - < script.sh",
    flags: execFlags,
    passthrough: true,
    remoteExit: true,
    examples: [
      "beachside sh web 'cd /work && make test'",
      "beachside sh web -- '-n is fine here'",
      "beachside sh web - < setup.sh",
    ],
    run: shCommand,
  },
  {
    name: "run",
    summary: "Create a sandbox, run one command, and always destroy it",
    usage:
      "beachside run [create flags] [exec flags] [--keep] [--push <path>] -- <command> [args...]",
    flags: {
      ...createFlags,
      ...execFlags,
      keep: { type: "boolean", description: "Keep the sandbox and print its name on stderr" },
      push: {
        type: "string",
        value: "path",
        description: "Send a local folder to ~/work first and run the command there",
      },
      ...pushFlags,
    },
    passthrough: true,
    remoteExit: true,
    examples: [
      "beachside run -- python3 -c 'print(2 + 2)'",
      "beachside run --network internet -- curl -sI https://example.com",
      "beachside run --push . --timeout 15m --ttl 30m -- sh -c 'npm ci && npm test'",
      "beachside run --push . --setup-cmd 'npm ci' -- npm test",
    ],
    run: runCommand,
  },
  {
    name: "image",
    summary: "Build OCI images for providers that need it, and list, delete or forget the builds",
    usage:
      "beachside image build <oci-ref> [--name <name>] [--refresh] | ls [--remote] | inspect <name> | rm <name> [--force] | forget <name>",
    flags: {
      name: {
        type: "string",
        value: "name",
        description: "Record name for a build (default: from the reference, like python-3-12)",
      },
      refresh: { type: "boolean", description: "Build again even if this reference is recorded" },
      remote: {
        type: "boolean",
        description: "List the images on the provider for this profile, not the local records",
      },
      force: {
        type: "boolean",
        description: "Delete a recorded image this CLI did not verifiably create",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside image build python:3.12 --provider e2b",
      "beachside create --image python:3.12 --provider e2b",
      "beachside image ls",
      "beachside image ls --remote --provider e2b",
      "beachside image rm python-3-12",
      "beachside image forget python-3-12",
    ],
    run: imageCommand,
  },
  {
    name: "snapshot",
    summary: "Capture a sandbox as a snapshot, and list, inspect, delete or forget snapshots",
    usage:
      "beachside snapshot create <sandbox> [--name <name> [--replace]] | ls [--remote] | inspect <name> | rm <name> [--force] | forget <name>",
    flags: {
      name: {
        type: "string",
        value: "name",
        description: "Record name for a capture (default: <sandbox>-snap)",
      },
      replace: {
        type: "boolean",
        description: "Capture --name again; the old snapshot is deleted once the new one exists",
      },
      remote: {
        type: "boolean",
        description: "List the snapshots on the provider for this profile, not the local records",
      },
      force: {
        type: "boolean",
        description: "Delete a recorded snapshot this CLI did not verifiably capture",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside snapshot create web --name deps",
      "beachside create --snapshot deps --name web-2",
      "beachside run --snapshot deps -- npm test",
      "beachside snapshot create web --name deps --replace",
      "beachside snapshot ls",
      "beachside snapshot rm deps",
    ],
    run: snapshotCommand,
  },
  {
    name: "setup",
    summary: "Run setup in an existing sandbox, list named setups, or fork an org setup locally",
    usage:
      "beachside setup <sandbox> [--setup <name|path>]... [--setup-cmd <shell>]... [--force] | setup ls | setup fork <name> [--force] | setup cache ls|rm <setup>|prune [--dry-run]",
    flags: {
      ...setupFlags,
      force: {
        type: "boolean",
        description:
          "Run every step even if already recorded, or overwrite an existing local setup on `setup fork`",
      },
      "dry-run": {
        type: "boolean",
        description: "setup cache rm and prune: list what would be deleted and change nothing",
      },
      ...sandboxTraceFlags,
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside setup ls",
      "beachside setup fork node-tools",
      "beachside setup web",
      "beachside setup web --setup playwright",
      "beachside setup web --setup node --force",
      "beachside setup cache ls",
      "beachside setup cache rm node",
      "beachside setup cache prune --dry-run",
    ],
    run: setupCommand,
  },
  {
    name: "cp",
    summary: "Copy files or directories to or from a sandbox",
    usage: "beachside cp [-r] <src> <dst>   (one side is <sandbox>:/path)",
    flags: {
      "no-clobber": {
        type: "boolean",
        description: "Fail instead of overwriting an existing file",
      },
      recursive: {
        type: "boolean",
        short: "r",
        description: "Copy directories as one tar archive (needs tar in the sandbox)",
      },
      exclude: excludeFlag,
      ...sandboxTraceFlags,
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside cp ./app.py web:/work/app.py",
      "beachside cp web:/work/out.json ./out.json",
      "beachside cp -r ./src web:/work --exclude node_modules",
      "beachside cp -r web:/work/coverage ./coverage",
    ],
    run: cpCommand,
  },
  {
    name: "push",
    summary: "Send a local folder's git-tracked and unignored files into a sandbox",
    usage: "beachside push <sandbox>[:/dir] [path]   (default: . to ~/work in the sandbox)",
    flags: { ...pushFlags, ...sandboxTraceFlags },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside push ci",
      "beachside push ci:/srv/app ./app --exclude '*.log'",
      "beachside exec ci --cwd /srv/app -- npm test",
    ],
    run: pushCommand,
  },
  {
    name: "cat",
    summary: "Print a file from a sandbox",
    usage: "beachside cat <sandbox>:/path",
    flags: sandboxTraceFlags,
    passthrough: false,
    remoteExit: false,
    examples: ["beachside cat web:/etc/os-release"],
    run: catCommand,
  },
  {
    name: "doctor",
    summary:
      "Check config, the provider connection and that the provider accepts the credentials, without creating anything",
    usage: "beachside doctor",
    flags: {},
    passthrough: false,
    remoteExit: false,
    examples: ["beachside doctor --provider e2b"],
    run: doctorCommand,
  },
  {
    name: "adapter",
    summary: "Install, list or remove the adapters the CLI loads, in ~/.config/beachside/adapters",
    usage: "beachside adapter add <provider|package>[@version]... | ls | rm <provider|package>...",
    flags: {},
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside adapter add e2b",
      "beachside adapter add daytona vercel --json",
      "beachside adapter add @acme/beachside-adapter@1.2.0",
      "beachside adapter ls",
      "beachside adapter rm e2b",
    ],
    run: adapterCommand,
  },
  {
    name: "profile",
    summary:
      "List profiles, show where a profile's settings come from, pick the default, fork an org profile or remove one",
    usage:
      "beachside profile ls | show [<name>] | use <name> | fork <name> [--force] | rm <name> [--force]",
    flags: {
      force: {
        type: "boolean",
        description:
          "rm: remove even when stored records use it; fork: overwrite an existing local profile",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside profile ls",
      "beachside profile show e2b --json",
      "beachside profile use boxd",
      "beachside profile fork dev-boxd",
      "beachside profile rm old-daytona",
    ],
    run: profileCommand,
  },
  {
    name: "env",
    summary:
      "List org and local env sets, inspect variables and grants, or fork an org env set locally",
    usage: "beachside env ls | show <name> | fork <name> [--force]",
    flags: {
      force: {
        type: "boolean",
        description: "fork: overwrite an existing local env set",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: ["beachside env ls", "beachside env show staging", "beachside env fork staging"],
    run: envCommand,
  },
  {
    name: "config",
    summary:
      "Pull org config for offline use, or push local profiles, setups and env sets to your org",
    usage:
      "beachside config pull | push [<kind/name>...] [--inline-files] [--drop-local] [--note <text>] [--dry-run]",
    flags: {
      "inline-files": {
        type: "boolean",
        description:
          "push: inline local setup script files (`file:` and `./` steps) into `script:` steps",
      },
      "drop-local": {
        type: "boolean",
        description: "push: remove pushed local shadows from beachside.json after upload",
      },
      note: {
        type: "string",
        value: "text",
        description: "push: version note recorded in org config history",
      },
      "dry-run": {
        type: "boolean",
        description: "push: print what would change without uploading anything",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside config pull",
      "beachside config push --dry-run",
      "beachside config push profile/dev-boxd setup/node-tools --inline-files --drop-local",
    ],
    run: configCommand,
  },
  {
    name: "broker",
    summary:
      "Set up credential brokers for --grant, and manage a broker's integrations, issuer allowlist, grants and canaries",
    usage:
      "beachside broker add <name> (--url <origin> [--issuer-key <ref>] [--admin-key <ref>] | --deployment <.env.deploy>) [--default] | ls | use <name> | rm <name> | status | config show | integration <setup|list|show|create|rotate|enable|disable|delete> ... | issuer <show|allow|deny|set> ... | grant <issue|list|renew|revoke> ... | canary <issue|list|show|revoke> ... | alert <add|list|test|delete> ... [--broker <name>]",
    flags: {
      broker: {
        type: "string",
        value: "name",
        description:
          "The broker to manage: a name in beachside.json, or cloud for your signed-in Beachside Cloud org (default: BEACHSIDE_BROKER, BEACHSIDE_BROKER_URL, defaultBroker, or cloud)",
      },
      url: { type: "string", value: "origin", description: "add: the broker's HTTPS origin" },
      "issuer-key": {
        type: "string",
        value: "key|ref",
        description:
          "add: the issuer key: env:NAME, an op://, bws://, pass:// or keychain:// reference, - for stdin, or the value",
      },
      "admin-key": {
        type: "string",
        value: "key|ref",
        description: "add: the admin key, only needed to manage integrations from this machine",
      },
      deployment: {
        type: "string",
        value: "path",
        description:
          "add: read the URL and key references from the broker's .env.deploy (BEACHSIDE_BROKER_URL, BROKER_ISSUER_KEY, BROKER_ADMIN_KEY)",
      },
      default: { type: "boolean", description: "add: make it the default broker" },
      "no-check": {
        type: "boolean",
        description: "add: save without asking the broker about the keys",
      },
      ttl: {
        type: "string",
        value: "duration",
        description: "grant issue|renew: how long the grant lasts, up to 7d",
      },
      all: { type: "boolean", description: "grant list: every grant, with the admin key" },
    },
    passthrough: false,
    remoteExit: false,
    raw: { local: brokerActions },
    examples: [
      "beachside broker add work --deployment ./credential-broker/.env.deploy",
      "beachside broker add work --url https://broker.example.com --issuer-key env:BROKER_ISSUER_KEY --admin-key op://infra/broker/admin",
      "beachside broker status",
      "beachside broker integration setup",
      "beachside broker issuer allow openrouter",
      "beachside create --name agent --network internet --grant github --grant openrouter --grant-ttl 7d",
      "beachside broker grant list",
      "beachside broker grant renew agent --ttl 7d",
      "beachside broker canary issue openrouter --label 'decoy .env' --env > decoy.env",
      "beachside broker integration --help   # every management command and flag",
    ],
    run: brokerCommand,
  },
  {
    name: "board",
    summary:
      "Agent message boards: your Beachside Cloud org's boards and self-hosted beachbar Workers, side by side",
    usage:
      "beachside board ls | create <name> | use <cloud|name> | join <name> --url --token | leave <name> | show | archive | rm --yes | set | guard | usage | tui [name] | token mint|ls|revoke | mcp [agent] | server add|ls|use|rm | <board command> [--board <name>] [--server <name>]",
    flags: {},
    passthrough: true,
    remoteExit: false,
    raw: { local: [] },
    examples: [
      "beachside board create api-backend",
      "beachside board use api-backend",
      "beachside board task add 'Add a rate limiter. Done when: bun test passes.'",
      "beachside create --name worker-1 --network internet --board api-backend",
      "beachside board tui api-backend",
      "beachside board mcp reviewer --role observer --ttl 8h --json",
      "beachside board join api-backend-riley --url <board url> --token -",
      "beachside board status --board api-backend-riley",
      "beachside board server add local --url http://localhost:8787 --admin-key env:BEACHBAR_ADMIN_KEY",
      "beachside board create test --server local",
      "beachside board help   # every board command",
    ],
    run: boardCommand,
  },
  {
    name: "login",
    summary:
      "Sign in to Beachside Cloud with a code you approve in a browser on any device (optional; no other command needs it)",
    usage: "beachside login [--store keychain|config] [--no-browser]",
    flags: {
      store: {
        type: "string",
        value: "keychain|config",
        description:
          "Where the session goes: beachside.json (mode 0600, the default) or the OS keychain",
      },
      "no-browser": {
        type: "boolean",
        description: "Only print the address and code; never open a browser",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside login",
      "beachside login --store keychain",
      "beachside login --json   # one line with the code, one when it finishes",
    ],
    run: loginCommand,
  },
  {
    name: "logout",
    summary: "Sign out of Beachside Cloud: end the session and remove it from this machine",
    usage: "beachside logout",
    flags: {},
    passthrough: false,
    remoteExit: false,
    examples: ["beachside logout"],
    run: logoutCommand,
  },
  {
    name: "whoami",
    summary: "Show the Beachside Cloud account you are signed in as, the current org and your role",
    usage: "beachside whoami",
    flags: {},
    passthrough: false,
    remoteExit: false,
    examples: ["beachside whoami", "beachside whoami --json"],
    run: whoamiCommand,
  },
  {
    name: "org",
    summary: "List your Beachside Cloud orgs with your role in each, or pick the current one",
    usage: "beachside org ls | use <slug>",
    flags: {},
    passthrough: false,
    remoteExit: false,
    examples: ["beachside org ls", "beachside org use sandcastle"],
    run: orgCommand,
  },
  {
    name: "inbox",
    summary:
      "Manage Cloud inboxes and MCP Events readers, inspect receipts and process leased events",
    usage:
      "beachside inbox <list|inspect|activity|create|update|test|rotate|grant|revoke|connect|disconnect|pause|resume|replay|remove|claim|ack> [name or UUID] [--dry-run | --apply <plan-id>]",
    flags: inboxFlags,
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside inbox list --json",
      "beachside inbox list --storage --json",
      "beachside inbox create alerts --source custom --auth bearer --secret-env SOURCE_SECRET --json",
      "beachside inbox update alerts --source custom --auth bearer --event-name alerts.received --dry-run --json",
      "beachside inbox create build-alerts --source custom --event-name build.failed --field build:integer --secret-stdin --json",
      "beachside inbox inspect build-alerts --json",
      "beachside inbox activity build-alerts --days 7 --json",
      "beachside inbox grant build-alerts --label investigator --webhook --secret-stdin --json",
      "beachside inbox connect build-alerts --label releases --url https://receiver.example.com/events --secret-stdin --json",
      "beachside inbox claim <inbox-uuid> --max-events 10 --json",
      "beachside inbox ack <inbox-uuid> --lease <lease-uuid> --json",
    ],
    run: inboxCommand,
  },
  {
    name: "workflow",
    summary: "Inspect broker connections, preview GitHub Actions trust or add a missing rule",
    usage:
      "beachside workflow inspect <owner/repo> [--broker <name>] | trust <owner/repo> <file.yml> --event <event> --integration <id>... [--github-access <preset>] [--audience <aud>] [--broker <name>] [--apply <plan-id>]",
    flags: {
      broker: {
        type: "string",
        value: "name",
        description: "Use a configured broker or the signed-in org's cloud broker",
      },
      event: {
        type: "string",
        value: "event",
        description: "GitHub Actions event for this default-branch workflow",
      },
      integration: {
        type: "string",
        value: "id",
        multiple: true,
        description: "Allow this exact integration (repeatable)",
      },
      "github-access": {
        type: "string",
        value: "preset",
        description:
          "Required for GitHub connections, read-only or pr-review (includes issues write)",
      },
      audience: {
        type: "string",
        value: "aud",
        description: "First self-hosted trust only, the OIDC audience for this broker",
      },
      apply: {
        type: "string",
        value: "plan-id",
        description: "Create the missing rule if this preview still matches",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside workflow inspect acme/web --json",
      "beachside workflow trust acme/web pr-review.yml --event pull_request_target --integration github-42 --integration reviews-router --github-access pr-review --json",
    ],
    run: workflowCommand,
  },
  {
    name: "token",
    summary:
      "Create, list or revoke your Beachside Cloud org's API tokens (BEACHSIDE_TOKEN for the SDK and CI)",
    usage:
      "beachside token create <name> [--role developer|viewer|inboxes:read|inboxes:manage] [--expires 30|90|365|never] | ls | revoke <id>",
    flags: {
      role: {
        type: "string",
        value: "developer|viewer|inboxes:read|inboxes:manage",
        description: "create: what the token may do (default: developer)",
      },
      expires: {
        type: "string",
        value: "30|90|365|never",
        description: "create: days until the token stops working, or never (default: 90)",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside token create my-worker",
      "beachside token create ci --role viewer --expires 365 --json",
      "beachside token ls",
      "beachside token revoke 0123456789abcdefghjkmnpqrstvwxy",
    ],
    run: tokenCommand,
  },
  {
    name: "archive",
    summary:
      "Archive a sandbox's row in the Beachside Cloud fleet; the sandbox at the provider is untouched",
    usage: "beachside archive <name|sbx_id>",
    flags: {},
    passthrough: false,
    remoteExit: false,
    examples: ["beachside archive web", "beachside archive sbx_0123456789abcdefghij"],
    run: archiveCommand,
  },
  {
    name: "providers",
    summary:
      "List official providers, whether their adapter is installed and their credentials set",
    usage: "beachside providers",
    flags: {},
    passthrough: false,
    remoteExit: false,
    examples: ["beachside providers --json"],
    run: providersCommand,
  },
  {
    name: "skill",
    summary: "Print the agent skill for this CLI, or set it up for your coding agents",
    usage: "beachside skill [show | setup | status | remove] [--agent <name>]... [--project]",
    flags: {
      agent: {
        type: "string",
        multiple: true,
        value: "name",
        description:
          "Only this agent: claude, codex, opencode or pi (repeatable; default: detected agents)",
      },
      project: {
        type: "boolean",
        description: "Use this folder's .agents/skills (and .claude/skills) instead of your home",
      },
      "dry-run": {
        type: "boolean",
        description: "Report what setup or remove would change without changing anything",
      },
      force: {
        type: "boolean",
        description: "Let setup replace a beachside-cli skill that beachside did not install",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside skill",
      "beachside skill setup",
      "beachside skill setup --project --dry-run",
      "beachside skill status --json",
      "beachside skill remove --agent claude",
    ],
    run: skillCommand,
  },
  {
    name: "upgrade",
    summary: "Check for a newer Beachside CLI release or upgrade the installed binary",
    usage: "beachside upgrade [version] [--check]",
    flags: {
      check: {
        type: "boolean",
        description: "Check npm for a newer version without installing anything",
      },
    },
    passthrough: false,
    remoteExit: false,
    examples: [
      "beachside upgrade",
      "beachside upgrade --check",
      "beachside upgrade --check --json",
      "beachside upgrade 0.28.1",
    ],
    run: upgradeCommand,
  },
  {
    name: "completion",
    summary: "Print a shell completion script for zsh, bash or fish",
    usage: "beachside completion <zsh|bash|fish>",
    flags: {},
    passthrough: false,
    remoteExit: false,
    examples: [
      "source <(beachside completion zsh)   # in ~/.zshrc",
      "source <(beachside completion bash)  # in ~/.bashrc",
      "beachside completion fish > ~/.config/fish/completions/beachside.fish",
    ],
    run: completionCommand,
  },
];

export const exitCodes = [
  { code: 0, meaning: "success" },
  { code: 1, meaning: "other failure" },
  { code: 2, meaning: "usage error; fix the command" },
  { code: 3, meaning: "not found" },
  {
    code: 4,
    meaning:
      "unsupported by this provider or profile, adapter missing or broken, npm or a password-manager CLI not installed, or store limit reached",
  },
  {
    code: 5,
    meaning: "authentication or permission failure, or an unreadable password-manager secret",
  },
  { code: 6, meaning: "outcome unknown: an effect may have happened, inspect before retrying" },
  { code: 7, meaning: "retryable: rate limit, capacity, timeout or unavailable before any effect" },
  { code: 8, meaning: "partial: some steps were confirmed; read error.known" },
  {
    code: 9,
    meaning:
      "setup failed: a setup or startup step exited nonzero or timed out; error.known.sandbox names the sandbox if it was kept",
  },
  { code: 125, meaning: "exec/run: the CLI or provider failed; details in the error" },
  {
    code: 130,
    meaning:
      "interrupted by SIGINT (129 for SIGHUP, 143 for SIGTERM); an interrupted run still destroys its sandbox",
  },
];

function schema() {
  return {
    version: 1,
    cliVersion: manifest.version,
    globalFlags,
    commands: commands.map(({ run: _run, ...spec }) => spec),
    exitCodes,
    output: {
      json: "With --json, stdout holds exactly one document: {ok:true,data,update?} or {ok:false,error:{code,message,retryable,outcome,hint?,known?,details?}}. When a newer CLI version is cached, `update` carries {current,latest,command}",
      exec: "exec, sh and run exit with the remote command's exit code; their JSON data is {exitCode,stdout,stderr,truncated}, and run adds sandbox {name,id,kept}. Without --json, output streams as it arrives where the provider supports it",
    },
  };
}

function flagLines(flags: Readonly<Record<string, FlagSpec>>): string[] {
  return Object.entries(flags).map(([name, spec]) => {
    const label = `${spec.short ? `-${spec.short}, ` : ""}--${name}${spec.value ? ` <${spec.value}>` : ""}`;

    return `  ${label.padEnd(26)} ${spec.description}`;
  });
}

function topHelp(): string {
  return [
    "beachside: create and manage sandboxes on any Beachside provider",
    "",
    "Usage: beachside <command> [flags]",
    "",
    "Commands:",
    ...commands.map((command) => `  ${command.name.padEnd(10)} ${command.summary}`),
    "  schema     Print a machine-readable description of every command (`schema config`: beachside.json)",
    "",
    "Global flags:",
    ...flagLines(globalFlags),
    "",
    "Quick start:",
    "  beachside init                                # guided: pick providers, paste keys, check",
    "  beachside create --name web",
    "  beachside exec web -- uname -a",
    "  beachside rm web",
    "  beachside run -- python3 -c 'print(2 + 2)'   # create, run, destroy",
    "",
    "Run `beachside <command> --help` for details, `beachside schema` for JSON.",
  ].join("\n");
}

function commandHelp(command: CommandSpec): string {
  return [
    command.summary,
    "",
    `Usage: ${command.usage}`,
    ...(Object.keys(command.flags).length ? ["", "Flags:", ...flagLines(command.flags)] : []),
    "",
    "Examples:",
    ...command.examples.map((example) => `  ${example}`),
  ].join("\n");
}

const shortFlags = new Map([
  ["-h", "help"],
  ["-V", "version"],
]);

/**
 * Arguments for a raw command: the global flags other than --profile and --provider, and
 * `--broker`, are read here (`--name value` or `--name=value`), and everything else stays in
 * order for the command to parse itself.
 */
function rawArguments(args: readonly string[], local: readonly string[]) {
  const values: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  // --profile and --provider stay with the command: `integration create --provider http` needs its own.
  const { profile: _profile, provider: _provider, ...shared } = globalFlags;
  const own = { ...shared, broker: { type: "string" } } as const;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;

    const [flag, inline] = arg.startsWith("--")
      ? arg.slice(2).split(/=(.*)/s, 2)
      : [undefined, undefined];

    const name = shortFlags.get(arg) ?? flag;

    const spec =
      name === undefined ? undefined : Object.entries(own).find(([key]) => key === name)?.[1];

    const passesOn = name === "help" && positionals.length > 0 && !local.includes(positionals[0]!);

    if (!spec || !name || passesOn) {
      positionals.push(arg);
      continue;
    }

    if (spec.type === "boolean") {
      if (inline !== undefined) throw usage(`--${name} takes no value`);
      values[name] = true;
      continue;
    }

    const value = inline ?? args[++index];

    if (value === undefined) throw usage(`--${name} needs a value`);
    values[name] = value;
  }

  return { values, positionals };
}

/** One node:util parseArgs option; optional keys stay absent rather than undefined. */
type ParseOption = { type: "string" | "boolean"; multiple?: boolean; short?: string };

function parseOption(spec: FlagSpec): ParseOption {
  const option: ParseOption = { type: spec.type };

  if (spec.multiple) option.multiple = true;

  if (spec.short) option.short = spec.short;

  return option;
}

/** The command is the first argument that is neither a flag nor a global flag's value. */
function commandIndex(head: readonly string[]): number {
  for (let index = 0; index < head.length; index++) {
    const arg = head[index]!;

    if (!arg.startsWith("-")) return index;

    const spec = Object.entries(globalFlags).find(([flag]) => flag === arg.slice(2))?.[1];

    if (spec?.type === "string" && !arg.includes("=")) index++;
  }

  return -1;
}

export type Io = {
  /** Optional delivery seam for offline CLI tests. */
  telemetryDelivery?: Delivery;
  /** Spawn detached 6h background update refreshes when the cache is stale (enabled in `main.ts`). */
  allowBackgroundUpdateCheck?: boolean;
  env: Env;
  cwd: string;
  streams: Streams;
  /** Whether stderr is a terminal; terminal tab status (OSC 7501) is only written to one. */
  stderrTerminal?: boolean;
  /** Whether stdin is a terminal; with stderr one too, `init` may ask questions. */
  stdinTerminal?: boolean;
  signal: AbortSignal;
  /** The CLI's own stdin, read as it arrives. */
  stdin: () => AsyncIterable<Uint8Array>;
};

/** The shell scripts from `beachside completion` call `beachside __complete -- <words>`. */
async function completeWords(words: readonly string[], io: Io): Promise<number> {
  const flagValue = (name: string) => {
    const index = words.indexOf(`--${name}`);

    return index === -1 ? undefined : words[index + 1];
  };

  const session = new Session({
    env: io.env,
    cwd: io.cwd,
    out: new Output(false, io.streams),
    signal: io.signal,
    stdin: io.stdin,
    flags: { json: false, config: flagValue("config"), stateDir: flagValue("state-dir") },
  });

  try {
    io.streams.stdout(formatCompletion(await complete(words, commands, globalFlags, session)));
  } catch {
    io.streams.stdout(":0\n");
  }

  return 0;
}

/** Commands that create, change or wait on sandboxes report tab status; quick reads stay quiet. */
const statusCommands = new Set([
  "create",
  "adopt",
  "suspend",
  "resume",
  "rm",
  "gc",
  "exec",
  "sh",
  "run",
  "cp",
  "push",
  "upgrade",
]);

const statusSubcommands = new Set(["image build", "image rm", "snapshot create", "snapshot rm"]);

/** A short label for the tab, such as "beachside exec web" or "beachside image build". */
function statusTitle(name: string, flags: Flags): string | undefined {
  const [first, second] = flags.positionals;

  if (statusSubcommands.has(`${name} ${first}`))
    return ["beachside", name, first, second].filter(Boolean).join(" ");

  if (!statusCommands.has(name)) return undefined;

  const target = name === "create" ? flags.string("name") : first;

  return ["beachside", name, target].filter(Boolean).join(" ");
}

/** Commands that notify when they finish after a long run. */
const notifyCommands = new Set(["run", "exec", "sh"]);

/** Seconds before a finished command notifies; `BEACHSIDE_NOTIFY_AFTER` overrides, `off` stops it. */
function notifyAfter(name: string, env: Io["env"]): number | undefined {
  if (!notifyCommands.has(name)) return undefined;
  const setting = env.BEACHSIDE_NOTIFY_AFTER?.trim().toLowerCase();

  if (setting === "off") return undefined;
  const seconds = setting ? Number(setting) : 30;

  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 30_000;
}

function exitMessage(code: number): string {
  return code === 0 ? "done" : `exit code ${code}`;
}

/** Utility commands that skip update notices and background checks. */
const skipUpdateCheckCommands = new Set(["upgrade", "completion", "skill", "telemetry"]);

/** Run one CLI invocation and return its exit code. */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  if (argv[0] === "__complete") return completeWords(argv.slice(argv[1] === "--" ? 2 : 1), io);

  if (argv[0] === "__update-check") return runBackgroundUpdateCheck(io.env);

  const separator = argv.indexOf("--");
  const head = separator === -1 ? argv : argv.slice(0, separator);
  const rest = separator === -1 ? null : argv.slice(separator + 1);
  const nameIndex = commandIndex(head);
  const name = nameIndex === -1 ? undefined : head[nameIndex];
  const jsonFromEnv = io.env.BEACHSIDE_JSON === "1" || io.env.BEACHSIDE_JSON === "true";

  // Status lines quote progress messages, which may carry an adapter's error text.
  const status = programStatus(io.env, io.stderrTerminal === true, (text) =>
    io.streams.stderr(redact(text)),
  );

  const out = new Output(jsonFromEnv || head.includes("--json"), io.streams, status);
  const command = commands.find((candidate) => candidate.name === name);

  try {
    if (!name && (head.includes("--version") || head.includes("-V"))) {
      out.success({ version: manifest.version }, manifest.version);

      return 0;
    }

    if (!name) {
      out.streams.stdout(`${topHelp()}\n`);

      return head.includes("--help") || head.includes("-h") ? 0 : 2;
    }

    if (name === "schema") {
      // Flags such as --json or --help leave the schema as it is; a string flag takes its value.
      const valued = new Set(
        Object.entries(globalFlags).flatMap(([flag, spec]) =>
          spec.type === "string" ? [flag] : [],
        ),
      );

      const topics = head.slice(nameIndex + 1).filter((arg, index, args) => {
        const previous = args[index - 1];

        return (
          !arg.startsWith("-") && !(previous?.startsWith("--") && valued.has(previous.slice(2)))
        );
      });

      if (topics.length > 1) throw usage(`schema takes at most one topic, got ${topics.join(" ")}`);
      const topic = topics[0];

      if (topic !== undefined && topic !== "config")
        throw usage(
          `Unknown schema ${topic}`,
          "`beachside schema` describes the commands; `beachside schema config` describes beachside.json",
        );

      out.streams.stdout(
        `${JSON.stringify(topic === "config" ? configJsonSchema() : schema(), null, 2)}\n`,
      );

      return 0;
    }

    if (name === "help") {
      const topic = commands.find((candidate) => candidate.name === head[1]);
      out.streams.stdout(`${topic ? commandHelp(topic) : topHelp()}\n`);

      return 0;
    }

    if (!command) {
      const close = commands.find((candidate) => candidate.name.startsWith(name.slice(0, 2)));

      throw usage(
        `Unknown command ${name}`,
        close ? `did you mean \`beachside ${close.name}\`?` : "run `beachside --help`",
      );
    }

    if (rest && !command.passthrough)
      throw usage(`${command.name} does not take a command after --`);
    const options = { ...globalFlags, ...command.flags };
    let parsed: Pick<ReturnType<typeof parseArgs>, "values" | "positionals">;

    try {
      parsed = command.raw
        ? rawArguments(
            head.filter((_, index) => index !== nameIndex),
            command.raw.local,
          )
        : parseArgs({
            args: head.filter((_, index) => index !== nameIndex),
            options: Object.fromEntries(
              Object.entries(options).map(([flag, spec]) => [flag, parseOption(spec)]),
            ),
            allowPositionals: true,
            strict: true,
          });
    } catch (cause) {
      const known = Object.keys(options).map((flag) => `--${flag}`);

      throw usage(
        cause instanceof Error ? cause.message.split("\n")[0]! : String(cause),
        `${command.name} accepts: ${known.join(" ")}`,
      );
    }

    const flags = new Flags(parsed.values, parsed.positionals, rest);

    if (flags.bool("help")) {
      out.streams.stdout(`${commandHelp(command)}\n`);

      return 0;
    }

    const context: Context = {
      env: io.env,
      cwd: io.cwd,
      out,
      signal: io.signal,
      stdin: io.stdin,
      stdinTerminal: io.stdinTerminal === true,
      terminal: io.stdinTerminal === true && io.stderrTerminal === true,
      // `init`, `login`, `broker add`, and `fork` write the file, so a --config path that doesn't exist yet is fine.
      createsConfig:
        command.name === "init" ||
        command.name === "login" ||
        (command.name === "broker" && parsed.positionals[0] === "add") ||
        ((command.name === "profile" || command.name === "setup" || command.name === "env") &&
          parsed.positionals[0] === "fork"),
      flags: {
        json: out.json,
        profile: flags.string("profile"),
        provider: flags.string("provider"),
        config: flags.string("config"),
        stateDir: flags.string("state-dir"),
        offline: flags.bool("offline"),
      },
    };

    const session = new Session(context);
    const title = statusTitle(command.name, flags);

    const updateState = skipUpdateCheckCommands.has(command.name)
      ? { notice: null, stale: false, checkedAt: null, latest: null }
      : await readCachedUpdate(io.env);

    if (updateState.notice) out.update = updateState.notice;

    const notifyMs = title ? notifyAfter(command.name, io.env) : undefined;
    const started = Date.now();

    /** Report the final state, and notify when a long command finishes. */
    const finish = (state: "done" | "error", message: string) => {
      if (!title) return;
      status.report(state, message);

      if (notifyMs !== undefined && Date.now() - started >= notifyMs)
        status.notify(state === "done" ? "beachside: done" : "beachside: failed", message);
    };

    let telemetryCode = 1;
    let telemetryError: string | undefined;

    try {
      if (title) status.report("working", title);
      const code = await command.run(session, flags);
      telemetryCode = code;

      finish(code === 0 ? "done" : "error", `${title}: ${exitMessage(code)}`);

      return code;
    } catch (cause) {
      telemetryError = describeError(cause).code;
      finish("error", `${title}: ${describeError(cause).message}`);
      throw cause;
    } finally {
      await session.close();

      try {
        const actions = {
          image: ["build", "ls", "inspect", "rm", "forget"],
          snapshot: ["create", "ls", "inspect", "rm", "forget"],
          adapter: ["add", "ls", "rm"],
          skill: ["show", "setup", "status", "remove"],
          broker: [...brokerActions, ...managedGroups],
          org: orgActions,
          inbox: inboxActions,
          workflow: ["inspect", "trust"],
          token: tokenActions,
          config: configActions,
          env: envActions,
        } satisfies Record<string, readonly string[]>;

        const first = flags.positionals[0];
        const allowedActions = Object.entries(actions).find(([name]) => name === command.name)?.[1];

        const action =
          command.name === "init"
            ? interactive(session, flags)
              ? "guided"
              : "flags"
            : first && allowedActions?.some((name) => name === first)
              ? first
              : command.name === "setup" &&
                  first === "cache" &&
                  ["ls", "rm", "prune"].includes(flags.positionals[1] ?? "")
                ? `cache ${flags.positionals[1]}`
                : undefined;

        const event = eventProperties({
          command: command.name,
          action,
          providers: [...session.usedProviders],
          code: telemetryCode,
          error: telemetryError,
          remote: command.remoteExit,
          interrupted: io.signal.aborted,
          duration: Date.now() - started,
          env: io.env,
          terminal: io.stderrTerminal === true,
        });

        if (event)
          await record(
            io.env,
            io.stderrTerminal === true,
            io.streams.stderr,
            event,
            io.telemetryDelivery,
          );
      } catch {
        /* Analytics cannot affect the command result. */
      }

      if (!out.json && out.trace && (!command.remoteExit || io.stderrTerminal === true))
        io.streams.stderr(redact(`trace: ${out.trace.traceUrl ?? out.trace.traceId}\n`));

      if (!out.json && io.stderrTerminal === true && updateState.notice)
        io.streams.stderr(`${formatUpdateNotice(updateState.notice)}\n`);

      if (io.allowBackgroundUpdateCheck && updateState.stale)
        maybeSpawnUpdateCheck(io.env, io.cwd, updateState.stale, flags.bool("offline"));
    }
  } catch (cause) {
    const report = describeError(cause);
    out.failure(report);

    return command?.remoteExit ? commandExitCode() : managementExitCode(report);
  }
}
