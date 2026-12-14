import { EnvName, parseEnvFile } from "./env-file";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, join, posix, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  AdapterSandbox,
  Image,
  NonzeroExitError,
  ResourceReference,
  BeachsideError,
  SetupFailedError,
  assertResourceScope,
  type CreateInput,
  type ExecInput,
  type ExecOutput,
  type ProcessExit,
  type ProcessHandle,
  type BeachsideClient,
  type SandboxHandle,
  type SandboxInfo,
  type Secret,
  type SandboxList,
  type SandboxListEntry,
  type SetupStep,
  type SetupStepOptions,
} from "beachside";
import {
  CloudSandboxId,
  RecordRef,
  formatTraceStatus,
  hasUserOtelEnv,
  markSandboxUntracked,
  sandboxUsage,
  trackSandboxHandle,
  trackedSandboxInfo,
  withOperationContext,
  type OperationSummarySetupCache,
} from "beachside/reporting";
import { z } from "zod";
import { valueAvailable, type Env, type LoadedConfig } from "./config";
import {
  acquireGrant,
  grantRequest,
  revokeRecordedGrant,
  type AcquiredGrant,
  type GrantRequest,
} from "./broker";
import {
  CliError,
  describeError,
  usage,
  type BatchDetails,
  type BatchItem,
  type ExecSummary,
  type Output,
} from "./output";
import {
  catalog,
  hasSetupRequest,
  resolveSetupRequest,
  setupFailed,
  setupLines,
  setupProgress,
  setupRequest,
  type CliSetup,
  type SetupPin,
  type SetupRecord,
  type SetupRequest,
} from "./setups";
import { resolveEnvSets } from "./env-sets";
import { updateConfig } from "./profiles";
import {
  cacheRows,
  cacheTable,
  captureCache,
  checkSetupCacheSecrets,
  deleteCaches,
  forgetCache,
  pruneLines,
  hitLine,
  lookupCache,
  planCache,
  shortDuration,
  type CacheFlags,
  type CacheLookup,
  type CachePlan,
} from "./cache";
import { resolveEnvReferences } from "./config";
import {
  addonLines,
  hasHerdr,
  hcMachines,
  parseAddons,
  refreshHostKeys,
  removedAddonNotes,
  sandboxShell,
  setupShell,
  setupAddons,
  tailnetKey,
  teardownAddons,
  type AddonName,
  type AddonRecord,
} from "./addons";
import { imageEnvironment } from "./images";
import {
  adapterSetup,
  credentialsRejected,
  missingSettings,
  officialLocation,
  providers,
  resolveAdapterModule,
  statusMark,
  type ResolvedProfile,
} from "./providers";
import { registerRexHost, unregisterRexHost } from "./rex-local";
import type { Session } from "./session";
import { restoreSnapshot, snapshotSource } from "./snapshots";
import { CloudStateStore } from "./cloud-store";
import { FRESH_MS, type CachedSandbox } from "./record-cache";
import {
  checkName,
  generatedName,
  listAll,
  RecordName,
  type SandboxConfigRecord,
  SandboxRecord,
  type SnapshotRecord,
  type StateStore,
  type Versioned,
} from "./store";
import {
  defaultPushDir,
  download,
  archiveEstimate,
  Excludes,
  fileChunks,
  localTree,
  saveLocalFile,
  shellQuote,
  upload,
  uploadFile,
  type LocalTree,
} from "./transfer";
import { meter } from "./program-status";
import {
  boardLines,
  boardRequest,
  mintBoardToken,
  revokeBoardToken,
  revokeNote,
  revokeRecordedBoardToken,
  type AcquiredBoardToken,
  type BoardRequest,
} from "./board";
import { parseDuration, parsePairs, parseSize } from "./units";
import {
  isExplicitTrace,
  resolveTraceStatus,
  shouldTrace,
  traceFlag,
  withCliTrace,
  withSandboxTrace,
} from "./trace";

/** Parsed command-line values for one command. */
export class Flags {
  constructor(
    private readonly values: Readonly<
      Record<string, string | boolean | (string | boolean)[] | undefined>
    >,
    readonly positionals: readonly string[],
    /** Everything after `--`. */
    readonly rest: readonly string[] | null,
  ) {}

  string(name: string): string | undefined {
    return z.string().optional().parse(this.values[name]);
  }

  strings(name: string): string[] {
    return z.array(z.string()).optional().parse(this.values[name]) ?? [];
  }

  bool(name: string): boolean {
    return z.boolean().optional().parse(this.values[name]) ?? false;
  }

  /** Whether the flag was given at all. */
  has(name: string): boolean {
    return this.values[name] !== undefined;
  }
}

type CreateRequest = {
  name?: string;
  ifNotExists: boolean;
  image?: string;
  prepared?: string;
  network?: string;
  labels: Record<string, string>;
  /** Sandbox-wide environment; values never reach the store, output or messages. */
  env: Record<string, string>;
  /** Env-set values the provider brokers: the sandbox gets a placeholder, never the value. */
  brokered?: Record<string, Secret>;
  /** Build --image now when the provider needs a build and none is recorded. */
  build: boolean;
  /** `--ttl`: this sandbox's lifetime in seconds, replacing the profile's. */
  lifetimeSeconds?: number;
  /** `--ttl none`: the sandbox never expires on its own. */
  noExpiry?: true;
  /** `--idle`: sleep after this many idle seconds. */
  idleSeconds?: number;
  /** `--wake-on-request`: a preview request must wake the sleeping sandbox. */
  wakeOnRequest?: true;
  /** `--snapshot`: restore this recorded snapshot instead of creating from an image. */
  snapshot?: string;
  /** `--retry`: keep retrying a create the provider refused before any effect, for this long. */
  retrySeconds?: number;
  /** `--with`: servers to install once the sandbox exists. */
  addons: AddonName[];
  /** `--setup`, `--setup-cmd`, `--startup`, `--startup-cmd`; profile defaults are added later. */
  setup: SetupRequest;
  /** `--no-default-setup`: skip the profile's default setups. */
  noDefaultSetup: boolean;
  /** `--quiet-setup`: print step headers and failures only. */
  quietSetup: boolean;
  /** `--setup-timeout`: overall limit for setup and startup. */
  setupTimeoutSeconds?: number;
  /** `--rm-on-failure`: remove the sandbox when its setup fails instead of keeping it. */
  rmOnFailure: boolean;
  /** `--cache`, `--no-cache`, `--refresh-cache`. */
  cache: CacheFlags;
  /** `--grant`, `--grant-ttl`, `--broker`: a credential-broker grant in the sandbox env. */
  grant: GrantRequest | null;
  /** `--board` and its options: a beachbar token in the sandbox env. */
  board: BoardRequest | null;
  /** `--env-set`: named env sets attached on the command line (in flag order). */
  envSets: string[];
  /** Resolved named setup pins for `SandboxRecord.config.setups`. */
  setupPins?: SetupPin[];
  /** Resolved named env-set pins for `SandboxRecord.config.envSets`. */
  envSetPins?: NonNullable<SandboxConfigRecord["envSets"]>;
  /** Keys in `request.env` that came from an env-set `ref` (deferred during clean cache builds). */
  secretEnvKeys?: Set<string>;
  /** `--trace` / `--no-trace`: explicit override for hosted tracing on this sandbox. */
  trace?: boolean;
};

/** Create flags a restore cannot honor: the snapshot fixes the image. */
const notWithSnapshot = ["image", "prepared", "build"] as const;

function createRequest(flags: Flags, env: Record<string, string> = {}): CreateRequest {
  if (flags.string("image") && flags.string("prepared"))
    throw usage("Pass either --image or --prepared, not both");

  if (flags.bool("build") && !flags.string("image")) throw usage("--build needs --image");
  const ttl = flags.string("ttl");
  const retry = flags.string("retry");
  const snapshot = flags.string("snapshot");
  const setupTimeout = flags.string("setup-timeout");
  const addons = parseAddons(flags.strings("with"));
  const network = flags.string("network") ?? (addons.length ? "internet" : undefined);
  const labels = parsePairs(flags.strings("label"), "label");

  if (addons.length && snapshot)
    throw usage(
      "--snapshot cannot be combined with --with",
      "a restored sandbox can carry the original's tailnet login; create it without --snapshot",
    );

  if (addons.length && network !== "internet")
    throw usage(
      `--with ${addons.join(",")} needs --network internet`,
      "the sandbox downloads the server and reaches Tailscale's control servers",
    );

  const grant = grantRequest(flags);
  const noExpiry = ttl === "none";
  const lifetimeSeconds = ttl === undefined || noExpiry ? undefined : parseDuration(ttl, "ttl");
  const idle = flags.string("idle");
  const board = boardRequest(flags, lifetimeSeconds);

  if (board && (flags.bool("cache") || flags.bool("refresh-cache")))
    throw usage(
      "--board cannot be combined with --cache or --refresh-cache",
      "a cache snapshot would keep the board token; build the cache without --board",
    );

  if (board && network === "blocked")
    throw usage(
      "--board needs a network that reaches the board",
      "pass --network internet, or a provider allowlist that includes the board's Worker",
    );

  if (grant && network === "blocked")
    throw usage(
      "--grant needs a network that reaches the credential broker",
      "pass --network internet, or a provider allowlist that includes the broker",
    );

  const envSets = flags
    .strings("env-set")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);

  if (snapshot) {
    const conflicting = notWithSnapshot.find((name) => flags.has(name));

    if (conflicting)
      throw usage(
        `--snapshot cannot be combined with --${conflicting}`,
        "a restore starts from the snapshot's image",
      );

    if (noExpiry || idle !== undefined || flags.bool("wake-on-request"))
      throw usage("--snapshot cannot be combined with --ttl none, --idle or --wake-on-request");
  }

  return {
    build: flags.bool("build"),
    name: flags.string("name"),
    ifNotExists: flags.bool("if-not-exists"),
    image: flags.string("image"),
    prepared: flags.string("prepared"),
    network,
    labels,
    env,
    lifetimeSeconds,
    ...(noExpiry && { noExpiry: true as const }),
    ...(idle !== undefined && { idleSeconds: parseDuration(idle, "idle") }),
    ...(flags.bool("wake-on-request") && { wakeOnRequest: true as const }),
    snapshot,
    retrySeconds: retry === undefined ? undefined : parseDuration(retry, "retry"),
    addons,
    setup: setupRequest({
      setups: flags.strings("setup"),
      commands: flags.strings("setup-cmd"),
      startups: flags.strings("startup"),
      startupCommands: flags.strings("startup-cmd"),
      defaults: [],
    }),
    noDefaultSetup: flags.bool("no-default-setup"),
    quietSetup: flags.bool("quiet-setup"),
    setupTimeoutSeconds:
      setupTimeout === undefined ? undefined : parseDuration(setupTimeout, "setup-timeout"),
    rmOnFailure: flags.bool("rm-on-failure"),
    cache: {
      force: flags.bool("cache"),
      skip: flags.bool("no-cache"),
      refresh: flags.bool("refresh-cache"),
    },
    grant,
    board,
    envSets,
    trace: traceFlag(flags),
  };
}

/**
 * Resolve setups and env sets before anything exists:
 * - Setups: profile defaults, then `--setup` and `--setup-cmd`.
 * - Env precedence (lowest to highest, later wins):
 *   `setup.env` -> profile `envSets` -> `--env-set` -> `--env-file` -> `--env`.
 * - Broker grants: profile `envSets`, `--env-set` flags, and `--grant` flags merge into one call.
 */
async function prepareSetup(
  session: Session,
  request: CreateRequest,
  explicitNetwork: string | undefined,
): Promise<CliSetup | null> {
  const loaded = await session.config();
  const org = await session.orgConfig();
  const { cwd, env } = session.ctx;
  const known = await catalog(loaded, cwd, env, org);
  const profile = request.snapshot ? null : await session.profile();
  const cliEnv = request.env;

  const resolvedEnvSets = await resolveEnvSets(
    session,
    profile?.envSets ?? [],
    request.envSets,
    request.grant,
  );

  if (resolvedEnvSets.grant && request.network === "blocked")
    throw usage(
      "broker grants need a network that reaches the credential broker",
      "pass --network internet, or a provider allowlist that includes the broker",
    );

  request.grant = resolvedEnvSets.grant;
  request.envSetPins = resolvedEnvSets.pins;

  // An --env value of the same name replaces a brokered one, as it does any env-set value.
  const brokered = Object.entries(resolvedEnvSets.brokered).filter(([key]) => !(key in cliEnv));

  if (brokered.length) request.brokered = Object.fromEntries(brokered);

  if (request.brokered && request.snapshot)
    throw usage(
      `a snapshot restore cannot carry brokered secrets (${Object.keys(request.brokered).join(", ")})`,
      "create without --snapshot, or make those env-set values plain refs without hosts",
    );

  const secretKeys = new Set<string>();

  for (const key of Object.keys(resolvedEnvSets.secretEnv))
    if (!(key in cliEnv)) secretKeys.add(key);

  if (secretKeys.size > 0) request.secretEnvKeys = secretKeys;

  if (!request.noDefaultSetup && !request.snapshot && profile) {
    const defaults = profile.setup ?? [];

    // Profile defaults first, then the project's; each setup runs once.
    request.setup.defaults = [...new Set([...defaults, ...known.projectDefaults])];
  }

  if (!hasSetupRequest(request.setup)) {
    request.env = { ...resolvedEnvSets.allEnv, ...cliEnv };

    return null;
  }

  const resolved = await resolveSetupRequest(request.setup, known, cwd, env, (key, message) =>
    session.noteOnce(key, message),
  );

  request.setupPins = resolved.pins;

  if (resolved.network) {
    if (explicitNetwork !== undefined && explicitNetwork !== resolved.network.value)
      throw usage(
        `Setup ${resolved.network.from} needs --network ${resolved.network.value}, not ${explicitNetwork}`,
        `drop --network or pass --network ${resolved.network.value}`,
      );

    request.network = resolved.network.value;
  }

  checkSetupCacheSecrets(resolved, request.cache);

  const setupEnv: Record<string, string> = {};

  for (const [key, value] of Object.entries(resolved.env))
    setupEnv[key] = await session.secret(
      String(resolveEnvReferences(value, env, `setup env ${key}`)),
      `setup env ${key}`,
    );

  request.env = { ...setupEnv, ...resolvedEnvSets.allEnv, ...cliEnv };

  return resolved;
}

/**
 * `--env-file` lines, then `--env` flags (later wins). `--env NAME` copies NAME from this
 * process so a secret stays out of shell history. Values may be secrets: messages name at
 * most a file and line, never a value.
 */
async function envFlags(session: Session, flags: Flags): Promise<Record<string, string>> {
  const env: Record<string, string> = {};

  for (const file of flags.strings("env-file")) {
    const path = resolve(session.ctx.cwd, file);
    let text: string;

    try {
      text = await readFile(path, "utf8");
    } catch {
      throw usage(`--env-file ${file} could not be read`);
    }

    Object.assign(env, parseEnvFile(text, `--env-file ${file}`));
  }

  for (const entry of flags.strings("env")) {
    const split = entry.indexOf("=");
    const name = split < 0 ? entry : entry.slice(0, split);

    if (!EnvName.test(name))
      throw usage("--env expects NAME=VALUE or NAME, with NAME like [A-Za-z_][A-Za-z0-9_]*");

    if (split >= 0) env[name] = entry.slice(split + 1);
    else {
      const inherited = session.ctx.env[name];

      if (inherited === undefined) throw usage(`--env ${name} is not set in this environment`);
      env[name] = inherited;
    }
  }

  return env;
}

/** The create input; `--image` is resolved after connecting, because it depends on the provider. */
function createInput(request: CreateRequest): CreateInput {
  return {
    environment: request.prepared ? Image.prepared(request.prepared) : undefined,
    network: request.network,
    labels: Object.keys(request.labels).length ? request.labels : undefined,
    env:
      Object.keys(request.env).length || request.brokered
        ? { ...request.env, ...request.brokered }
        : undefined,
    lifecycle: createLifecycle(request),
  };
}

/** The SDK `lifecycle` for `--ttl`, `--idle` and `--wake-on-request`, or undefined when none is set. */
function createLifecycle(
  request: CreateRequest,
): { lifetimeSeconds?: number | null; idleSeconds?: number; wakeOnRequest?: true } | undefined {
  const lifecycle = {
    ...(request.lifetimeSeconds !== undefined && { lifetimeSeconds: request.lifetimeSeconds }),
    ...(request.noExpiry && { lifetimeSeconds: null }),
    ...(request.idleSeconds !== undefined && { idleSeconds: request.idleSeconds }),
    ...(request.wakeOnRequest && { wakeOnRequest: true as const }),
  };

  return Object.keys(lifecycle).length ? lifecycle : undefined;
}

type Created = {
  client: BeachsideClient<true>;
  box: SandboxHandle<true>;
  record: SandboxRecord;
  ref?: string;
  existing: boolean;
  /** Set when the sandbox exists but its store record could not be written. */
  unrecorded?: Error;
};

async function claimName(
  store: StateStore,
  record: Omit<SandboxRecord, "name">,
  requested?: string,
  ifNotExists = false,
): Promise<Versioned> {
  for (let attempt = 0; ; attempt++) {
    const name = requested ? checkName(requested) : generatedName();
    const full: SandboxRecord = { ...record, name };

    try {
      return await store.create("sandbox", name, full);
    } catch (cause) {
      if (!(cause instanceof CliError) || cause.code !== "CONFLICT" || attempt >= 8) throw cause;

      if (requested)
        throw new CliError(
          "CONFLICT",
          cause.message,
          ifNotExists
            ? "its record is not a confirmed sandbox (still creating, or outcome unknown); check `beachside inspect`, or drop it with `beachside rm --force`"
            : "pass --if-not-exists to reuse it, or choose another --name",
        );
    }
  }
}

async function liveCount(store: StateStore): Promise<number> {
  return (await listAll(store, "sandbox")).length;
}

/**
 * The OCI image a profile's `config.environment` names. It follows the same build rule as
 * `--image`; passed through raw, an adapter that must build it would start an unrecorded build on
 * every create.
 */
const ProfileImage = z.looseObject({
  environment: z.looseObject({ kind: z.literal("oci"), value: z.string().min(1) }),
});

function profileImage(profile: ResolvedProfile): string | undefined {
  const parsed = ProfileImage.safeParse(profile.config);

  return parsed.success ? parsed.data.environment.value : undefined;
}

/** Shared by create and run: claim the name, create, then record the reference. */
/** A restore runs on the profile that captured the snapshot; a different explicit one is a mistake. */
async function restoreProfile(session: Session, source: SnapshotRecord): Promise<ResolvedProfile> {
  const { profile, provider } = session.ctx.flags;

  if (profile !== undefined || provider !== undefined) {
    const loaded = await session.config();
    const chosen = await session.profile();
    const localHasSource = Boolean(loaded.value.profiles?.[source.profile]);

    if (chosen.provider !== source.provider || (localHasSource && chosen.name !== source.profile))
      throw usage(
        `Snapshot ${source.name} belongs to profile ${source.profile}, not ${chosen.name}`,
        "drop --profile/--provider; a restore uses the snapshot's profile",
      );

    return chosen;
  }

  return session.profileNamed(source.profile, source.provider);
}

/** First wait between `--retry` attempts, doubled each time up to the cap. */
const RETRY_FIRST_MS = 1000;

const RETRY_CAP_MS = 30_000;

/**
 * Create, and with `--retry` try again while the provider refuses with a retryable error (rate
 * limit, capacity, timeout, unavailable) before any effect. An uncertain outcome is never retried,
 * since the first sandbox may exist.
 */
async function createSandbox(
  session: Session,
  request: CreateRequest,
  options?: { reopenUnrecorded?: boolean },
): Promise<Created> {
  if (request.retrySeconds === undefined) return createOnce(session, request, options);
  const deadline = Date.now() + request.retrySeconds * 1000;
  const { out, signal } = session.ctx;

  for (let attempt = 0; ; attempt++) {
    try {
      return await createOnce(session, request, options);
    } catch (cause) {
      const report = describeError(cause);
      const ceiling = Math.min(RETRY_CAP_MS, RETRY_FIRST_MS * 2 ** attempt);
      // Half fixed, half random, so parallel jobs that were refused together spread out.
      const wait = Math.round(ceiling / 2 + Math.random() * (ceiling / 2));

      if (!report.retryable || signal.aborted || Date.now() + wait > deadline) throw cause;
      out.note(`create refused (${report.code}: ${report.message}); retrying in ${seconds(wait)}`);

      try {
        await sleep(wait, undefined, { signal });
      } catch {
        // Interrupted while waiting: nothing was created, so report the last refusal.
        throw cause;
      }
    }
  }
}

const RequestedUsage = z.looseObject({
  resources: z.object({ vcpus: z.number(), memoryMiB: z.number() }).partial().optional(),
  region: z.string().optional(),
});

/** The size and region the profile and create request ask for. */
function requestedUsage(box: SandboxHandle<true>, profile: ResolvedProfile, region?: string) {
  const requested = RequestedUsage.safeParse(profile.config).data;

  return sandboxUsage({
    requested: requested?.resources,
    reference: box.reference,
    region: region ?? requested?.region,
  });
}

/** The size the provider reports, read best-effort and bounded; null when it cannot be read. */
async function observedSize(session: Session, box: SandboxHandle<true>) {
  const info = await box
    .inspect({ signal: AbortSignal.any([session.ctx.signal, AbortSignal.timeout(5000)]) })
    .catch(() => null);

  return sandboxUsage({ observed: info?.resources }).resources ?? null;
}

/** Sandboxes that exist at the provider, running or suspended. */
function isLive(status: SandboxRecord["status"]): boolean {
  return status === "created" || status === "suspended";
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

async function createOnce(
  session: Session,
  request: CreateRequest,
  options?: { reopenUnrecorded?: boolean },
): Promise<Created> {
  const store = await session.store();
  const cloudBacked = store instanceof CloudStateStore;
  const source = request.snapshot ? await snapshotSource(session, request.snapshot) : null;
  const profile = source ? await restoreProfile(session, source) : await session.profile();
  const image = request.image ?? (source || request.prepared ? undefined : profileImage(profile));

  if (request.name && request.ifNotExists) {
    const current = await store.get("sandbox", checkName(request.name));

    if (current && isLive(current.record.status) && current.record.reference) {
      const client = await session.connect(
        await session.profileNamed(current.record.profile, current.record.provider),
      );

      try {
        const box = await session.reopen(current.record, client, { ref: current.ref });

        session.noteTraceSandboxId(current.record.cloudId);

        return { client, box, ...current, existing: true };
      } catch (cause) {
        if (!(cause instanceof BeachsideError) || cause.code !== "NOT_FOUND") throw cause;
        await store.remove("sandbox", current.record.name, current.version);
      }
    }
  }

  const limit = await session.limit();

  if (limit !== null && (await liveCount(store)) >= limit)
    throw new CliError(
      "LIMIT_REACHED",
      `The store already holds ${limit} sandboxes (limits.maxSandboxes)`,
      "remove some with `beachside rm`, or raise limits.maxSandboxes in beachside.json",
    );

  const profilePin =
    profile.source === "org" && profile.version !== undefined
      ? ({ name: profile.name, source: "org", version: profile.version } as const)
      : profile.source === "config"
        ? ({ name: profile.name, source: "local" } as const)
        : undefined;

  const envSetPins = request.envSetPins ?? [];
  const setupPins = request.setupPins?.length ? request.setupPins : undefined;
  let configPin: SandboxConfigRecord | undefined;

  if (profilePin || setupPins || envSetPins.length) {
    configPin = {};

    if (profilePin) configPin.profile = profilePin;

    if (setupPins) configPin.setups = setupPins;

    if (envSetPins.length) configPin.envSets = envSetPins;
  }

  const recordImage = source ? `snapshot:${source.name}` : (image ?? request.prepared);
  const recordSecrets = secretRecords(request);

  let claimed: Versioned | undefined;
  let sandboxName: string;

  if (cloudBacked) {
    sandboxName = request.name ? checkName(request.name) : generatedName();

    if (request.name) {
      const existing = await store.get("sandbox", sandboxName);

      if (existing)
        throw new CliError(
          "CONFLICT",
          `Name ${sandboxName} is already in use`,
          request.ifNotExists
            ? "its record is not a confirmed sandbox (still creating, or outcome unknown); check `beachside inspect`, or drop it with `beachside rm --force`"
            : "pass --if-not-exists to reuse it, or choose another --name",
        );
    }
  } else {
    claimed = await claimName(
      store,
      {
        format: 1,
        kind: "sandbox",
        status: "creating",
        profile: profile.name,
        provider: profile.provider,
        createdAt: new Date().toISOString(),
        labels: request.labels,
        image: recordImage,
        reference: null,
        ...(configPin && { config: configPin }),
        ...(recordSecrets.length && { secrets: recordSecrets }),
      },
      request.name,
      request.ifNotExists,
    );
    sandboxName = claimed.record.name;
    session.noteTraceSandboxId(claimed.record.cloudId);
  }

  const traceOnCreate = await shouldTrace(session, request.trace, profile);

  const explicitCreateTrace = traceOnCreate
    ? await isExplicitTrace(session, request.trace, profile)
    : false;

  let client: BeachsideClient<true>;
  const input = createInput(request);

  try {
    client = await session.connect(
      profile,
      !traceOnCreate && request.trace !== false ? { autoGuestTrace: false } : undefined,
    );

    if (image)
      input.environment = await imageEnvironment(session, client, profile, image, request.build);

    if (input.environment) {
      const plan = await client.sandboxes.checkCreate(input);

      if (plan.status === "unsupported" || plan.status === "unavailable")
        throw new CliError(
          "UNSUPPORTED",
          `${profile.provider} cannot create this sandbox: ${plan.reason}`,
          image ? "use --prepared with a provider image instead" : undefined,
        );
    }
  } catch (cause) {
    if (claimed) await store.remove("sandbox", claimed.record.name, claimed.version);
    throw cause;
  }

  // The grant's variables join the sandbox env, so every later command in any process has them.
  let grant: AcquiredGrant | undefined;

  if (request.grant) {
    const taken = Object.keys(input.env ?? {});

    try {
      // Refuse before asking the broker, so a provider without sandbox-wide env mints nothing.
      if (!(await client.capabilities()).createEnv)
        throw new CliError(
          "UNSUPPORTED",
          `--grant needs sandbox-wide env, which ${profile.provider} does not support`,
          "use a provider that does, or pass the grant's variables to each command with --env",
        );

      grant = await acquireGrant(session, request.grant, `beachside ${sandboxName}`);
      const clash = Object.keys(grant.grant.env).find((name) => taken.includes(name));

      if (clash) {
        await grant.grant.revoke(AbortSignal.timeout(15_000)).catch(() => undefined);
        throw usage(
          `--env ${clash} would replace the variable --grant sets`,
          "drop the --env value or name the grant's variables with id=BASE_URL_ENV,API_KEY_ENV",
        );
      }
    } catch (cause) {
      if (claimed) await store.remove("sandbox", claimed.record.name, claimed.version);
      throw cause;
    }

    input.env = { ...input.env, ...grant.grant.env };

    if (claimed) claimed.record.grant = grant.record;
  }

  // The board token joins the sandbox env the same way; it is minted only once nothing else refused.
  let board: AcquiredBoardToken | undefined;

  if (request.board) {
    const taken = Object.keys(input.env ?? {});
    const clash = taken.find((name) => name === "BEACHBAR_URL" || name === "BEACHBAR_TOKEN");

    const giveBack = async () => {
      if (grant) await grant.grant.revoke(AbortSignal.timeout(15_000)).catch(() => undefined);
    };

    try {
      if (clash)
        throw usage(
          `--env ${clash} would replace the variable --board sets`,
          "drop the --env value; --board sets BEACHBAR_URL and BEACHBAR_TOKEN",
        );

      if (!(await client.capabilities()).createEnv)
        throw new CliError(
          "UNSUPPORTED",
          `--board needs sandbox-wide env, which ${profile.provider} does not support`,
          "use a provider that does, or mint a token with `beachside board token mint <agent>` and pass it with --env",
        );

      board = await mintBoardToken(session, request.board, sandboxName);
    } catch (cause) {
      await giveBack();

      if (claimed) await store.remove("sandbox", claimed.record.name, claimed.version);
      throw cause;
    }

    input.env = { ...input.env, ...board.env };

    if (claimed) claimed.record.board = board.record;
  }

  const customOtel = !explicitCreateTrace && hasUserOtelEnv(input.env);

  if (customOtel && claimed) {
    claimed.record.customOtel = true;
  }

  if (request.trace === false) input.trace = false;
  else if (explicitCreateTrace) input.trace = true;

  if (cloudBacked) {
    input.name = sandboxName;
    input.cloud = {
      fields: {
        profile: profile.name,
        ...(configPin && { config: configPin }),
        ...(recordImage && { image: recordImage }),
        ...(recordSecrets.length && { secrets: recordSecrets }),
        ...(grant && { grant: grant.record }),
        ...(board && { board: board.record }),
        ...(customOtel && { customOtel: true }),
      },
    };
  }

  let box: SandboxHandle<true>;

  const runCreate = () =>
    withOperationContext(
      { ...(claimed?.record.cloudId && { sandboxId: claimed.record.cloudId }) },
      () =>
        source
          ? restoreSnapshot(session, client, source, input)
          : client.sandboxes.create(input, { signal: session.ctx.signal }),
    );

  try {
    box = traceOnCreate
      ? await withCliTrace(
          session,
          "beachside.cli.create",
          {
            ...(claimed?.record.cloudId && { sandboxId: claimed.record.cloudId }),
            explicit: explicitCreateTrace,
          },
          runCreate,
        )
      : await runCreate();
  } catch (cause) {
    if (
      cloudBacked &&
      cause instanceof BeachsideError &&
      cause.code === "CLOUD_WRITE_FAILED" &&
      cause.effect === "applied"
    ) {
      const failedRecord: SandboxRecord = {
        format: 1,
        kind: "sandbox",
        name: sandboxName,
        status: "created",
        profile: profile.name,
        provider: profile.provider,
        createdAt: new Date().toISOString(),
        labels: request.labels,
        ...(recordImage && { image: recordImage }),
        reference: cause.reference?.sandboxReference ?? null,
        ...(configPin && { config: configPin }),
        ...(recordSecrets.length && { secrets: recordSecrets }),
        ...(grant && { grant: grant.record }),
        ...(board && { board: board.record }),
        ...(customOtel && { customOtel: true }),
      };

      if (options?.reopenUnrecorded && failedRecord.reference) {
        try {
          const leakedBox = await client.sandboxes.get(failedRecord.reference, { cloud: false });

          return {
            client,
            box: leakedBox,
            record: failedRecord,
            existing: false,
            unrecorded: cause,
          };
        } catch {
          // Could not reopen the leaked sandbox; fall through to report the unrecorded error.
        }
      }

      throw unrecordedError({ record: failedRecord, unrecorded: cause });
    }

    const report = describeError(cause);

    if (report.outcome === "rejected") {
      if (claimed) await store.remove("sandbox", claimed.record.name, claimed.version);

      if (grant)
        await grant.grant
          .revoke(AbortSignal.timeout(15_000))
          .catch(() =>
            session.ctx.out.note(
              `could not revoke the grant made for ${sandboxName} (${grant!.record.id}); it expires ${grant!.record.expiresAt}`,
            ),
          );

      if (board)
        await revokeBoardToken(session, board.record).catch((cause) =>
          session.ctx.out.note(revokeNote(sandboxName, board!.record, cause)),
        );

      if (
        cloudBacked &&
        cause instanceof BeachsideError &&
        cause.code === "CONFLICT" &&
        request.name
      )
        throw new CliError(
          "CONFLICT",
          cause.message,
          request.ifNotExists
            ? "its record is not a confirmed sandbox (still creating, or outcome unknown); check `beachside inspect`, or drop it with `beachside rm --force`"
            : "pass --if-not-exists to reuse it, or choose another --name",
        );

      // Adapters without a default image reject an argument-free create in SDK terms, but so
      // does any other bad input (an E2B lifetime over its cap), so the message stays the
      // provider's and only the hint suggests an image.
      if (report.code === "INVALID_ARGUMENT" && request.lifetimeSeconds !== undefined)
        throw new CliError(
          "INVALID_ARGUMENT",
          `${profile.provider} rejected this sandbox: ${report.message}`,
          !input.environment && !source
            ? "if the provider caps sandbox lifetimes, pass a shorter --ttl; if it needs an image, pass --prepared <id> or --image <oci-ref>"
            : "if the provider caps sandbox lifetimes, pass a shorter --ttl",
        );

      if (report.code === "INVALID_ARGUMENT" && !input.environment && !source)
        throw new CliError(
          "INVALID_ARGUMENT",
          `${profile.provider} rejected this sandbox: ${report.message}`,
          "if the provider needs an image, pass --prepared <id> (a provider template or snapshot) or --image <oci-ref>",
        );
      throw cause;
    }

    const reference = report.known?.reference ?? null;
    const recovery = report.known?.recovery;
    let kept = `the store keeps ${sandboxName} so it can be inspected or removed`;

    if (claimed) {
      try {
        await store.update(
          "sandbox",
          claimed.record.name,
          { ...claimed.record, status: "unknown", reference, recovery },
          claimed.version,
        );
      } catch (storeCause) {
        kept = `the store could not record it (${describeError(storeCause).message}); keep the reference below`;
      }
    }

    throw new CliError(
      report.outcome === "partial" ? "PARTIAL" : "OUTCOME_UNKNOWN",
      report.message,
      request.addons.length ? `${withNeedsInternet(request.addons)}; ${kept}` : kept,
      { sandbox: sandboxName, reference, recovery },
      report.outcome,
    );
  }

  if (cloudBacked) {
    const tracked = trackedSandboxInfo(box);

    const trackedRecord = tracked?.record
      ? SandboxRecord.safeParse(tracked.record).data
      : undefined;

    const cloudId = tracked ? CloudSandboxId.safeParse(tracked.id).data : undefined;

    const record: SandboxRecord = {
      format: 1,
      kind: "sandbox",
      name: trackedRecord?.name ?? sandboxName,
      ...(cloudId && { cloudId }),
      status: "created",
      profile: profile.name,
      provider: profile.provider,
      createdAt: trackedRecord?.createdAt ?? new Date().toISOString(),
      labels: request.labels,
      ...(recordImage && { image: recordImage }),
      reference: box.reference,
      ...(configPin && { config: configPin }),
      ...(recordSecrets.length && { secrets: recordSecrets }),
      ...(grant && { grant: grant.record }),
      ...(board && { board: board.record }),
      ...(customOtel && { customOtel: true }),
      ...(trackedRecord?.resources && { resources: trackedRecord.resources }),
      ...(trackedRecord?.region && { region: trackedRecord.region }),
    };

    if (!record.resources && !record.region) {
      Object.assign(record, requestedUsage(box, profile, input.region));
    }

    session.noteTraceSandboxId(record.cloudId);

    if (!box.reference)
      session.ctx.out.note(
        `warning: ${profile.provider} returned no reopenable reference; later commands cannot reach ${record.name}`,
      );

    if (tracked?.version) {
      await store.cache?.put(
        {
          record,
          version: tracked.version,
          ...(tracked.ref !== record.name && { ref: tracked.ref }),
        },
        tracked.ref,
      );
    }

    return {
      client,
      box,
      record,
      ...(tracked && tracked.ref !== record.name && { ref: tracked.ref }),
      existing: false,
    };
  }

  // Read in the background: the record is written with the requested size first, never held up.
  const observing = observedSize(session, box);

  let record: SandboxRecord = {
    ...claimed!.record,
    ...requestedUsage(box, profile, input.region),
    status: "created",
    reference: box.reference,
  };

  if (!box.reference)
    session.ctx.out.note(
      `warning: ${profile.provider} returned no reopenable reference; later commands cannot reach ${record.name}`,
    );

  let version: string;

  try {
    ({ version } = await store.update("sandbox", record.name, record, claimed!.version));
  } catch (cause) {
    const unrecorded = cause instanceof Error ? cause : new Error(String(cause));

    return { client, box, record, existing: false, unrecorded };
  }

  const resources = await observing;

  if (resources && !isDeepStrictEqual(resources, record.resources)) {
    const sized = { ...record, resources };

    record = await store.update("sandbox", record.name, sized, version).then(
      () => sized,
      () => record,
    );
  }

  return { client, box, record, existing: false };
}

/** `--with` always asks for internet access, so a provider's other network advice cannot apply. */
function withNeedsInternet(addons: readonly string[]): string {
  return `if the provider could not give internet access, --with ${addons.join(",")} needs a plan or tier that allows it; no other network policy can run --with`;
}

/** The sandbox exists but the store does not know it: report it, never hide it. */
function unrecordedError(created: Pick<Created, "record" | "unrecorded">): CliError {
  return new CliError(
    "STORE_WRITE_FAILED",
    `Created ${created.record.name} but could not record it in the store: ${created.unrecorded?.message}`,
    created.record.board
      ? `save the reference below to a file and use \`beachside rm @<file>\` to destroy it, then revoke its board token with \`beachside board token revoke ${created.record.board.tokenId} --board ${created.record.board.board}\``
      : "save the reference below to a file and use `beachside rm @<file>` to destroy it",
    {
      sandbox: created.record.name,
      reference: created.record.reference,
      ...(created.record.board && { boardToken: created.record.board.tokenId }),
    },
    "partial",
  );
}

function sandboxSummary(record: SandboxRecord) {
  return {
    name: record.name,
    id: record.reference?.nativeId ?? null,
    provider: record.provider,
    profile: record.profile,
    status: record.status,
    createdAt: record.createdAt,
    labels: record.labels,
    image: record.image ?? null,
    adopted: record.adopted ?? false,
    addons: record.addons ?? [],
    setup: record.setup ?? null,
    grant: record.grant ?? null,
    board: record.board ?? null,
  };
}

/** A store entry, or a reference read from `@file.json` that has no store record. */
export type Target = Versioned & { fromFile?: true; cached?: true };

/**
 * A store name, a native id held in the store, or `@file.json` with a saved reference.
 *
 * `cached` is for commands that never change the record (exec, sh, inspect, cp, push, cat): a
 * local copy of a Beachside Cloud record younger than `FRESH_MS` finds the sandbox without asking
 * cloud. Run the provider work through `onSandbox`.
 */
export async function findTarget(
  session: Session,
  target: string,
  options: { cached?: boolean } = {},
): Promise<Target> {
  const store = await session.store();

  const copy =
    options.cached && !target.startsWith("@") && store instanceof CloudStateStore
      ? await store.cache?.find(target)
      : null;

  // An older copy is never used, not even while Beachside Cloud is unreachable.
  if (
    copy &&
    isLive(copy.record.status) &&
    copy.record.reference &&
    Date.now() - copy.cachedAt < FRESH_MS
  )
    return cachedTarget(copy);

  try {
    return await lookUp(session, store, target);
  } catch (cause) {
    // Beachside Cloud no longer has it, so no copy may find it again.
    if (cause instanceof CliError && cause.code === "NOT_FOUND" && store instanceof CloudStateStore)
      await store.cache?.forget(target);

    throw cause;
  }
}

function cachedTarget({ cachedAt: _cachedAt, ...entry }: CachedSandbox): Target {
  return { ...entry, cached: true };
}

/**
 * Reopen the target's sandbox and run `action` on it. When a cached record names a sandbox the
 * provider no longer has, such as one a teammate removed, the copy is dropped and the error says so.
 */
export async function onSandbox<T>(
  session: Session,
  target: Target,
  action: (box: SandboxHandle<true>) => Promise<T>,
  traceSpan?: string,
  trace?: boolean,
  explicitOnly?: boolean,
  connectOptions?: { autoGuestTrace?: boolean },
): Promise<T> {
  const effectiveConnectOptions =
    connectOptions ?? (traceSpan ? { autoGuestTrace: false } : undefined);

  const run = async () => {
    let box: SandboxHandle<true> | undefined;

    try {
      box = await session.reopen(target.record, undefined, {
        ...effectiveConnectOptions,
        ...(target.ref && { ref: target.ref }),
      });

      return await action(box);
    } catch (cause) {
      if (!target.cached || !providerNotFound(cause) || (box && !(await gone(session, box))))
        throw cause;

      const store = await session.store();

      if (store instanceof CloudStateStore)
        await store.cache?.drop(target.ref ?? target.record.name);

      throw new CliError(
        "NOT_FOUND",
        `${target.record.provider} no longer has sandbox ${target.record.name}; dropped the copy of its record this machine kept`,
        "run the command again to look it up in Beachside Cloud, or list sandboxes with `beachside ls`",
        { sandbox: target.record.name },
      );
    }
  };

  return traceSpan
    ? withSandboxTrace(session, traceSpan, target.record, run, {
        flag: trace,
        ...(explicitOnly && { explicitOnly: true }),
      })
    : run();
}

function providerNotFound(cause: unknown): boolean {
  return cause instanceof BeachsideError && cause.code === "NOT_FOUND";
}

/** Whether the sandbox itself is gone, rather than, say, a file in it. */
async function gone(session: Session, box: SandboxHandle<true>): Promise<boolean> {
  try {
    return (await box.inspect({ signal: session.ctx.signal })).state === "destroyed";
  } catch (cause) {
    return providerNotFound(cause);
  }
}

async function lookUp(session: Session, store: StateStore, target: string): Promise<Target> {
  if (target.startsWith("@")) {
    const path = resolve(session.ctx.cwd, target.slice(1));
    const parsed = ResourceReference.safeParse(JSON.parse(await readFile(path, "utf8")));

    if (!parsed.success || parsed.data.kind !== "sandbox")
      throw usage(`${path} does not hold a sandbox reference`);
    const profile = await session.profile();

    return {
      record: {
        format: 1,
        kind: "sandbox",
        name: "from-file",
        status: "created",
        profile: profile.name,
        provider: parsed.data.provider,
        createdAt: new Date().toISOString(),
        labels: {},
        reference: { ...parsed.data, kind: "sandbox" },
      },
      version: "",
      fromFile: true,
    };
  }

  const storeRef = store instanceof CloudStateStore ? RecordRef : RecordName;

  if (storeRef.safeParse(target).success) {
    const entry = await store.get("sandbox", target);

    if (entry) return entry;
  }

  const matched = (await listAll(store, "sandbox")).filter(
    (entry) => entry.record.reference?.nativeId === target || entry.record.name === target,
  );

  // The same native id (or SDK-chosen name) can match multiple sandboxes; never guess between them.
  if (matched.length > 1)
    throw new CliError(
      "CONFLICT",
      `${target} names more than one stored sandbox: ${matched.map((entry) => entry.ref ?? entry.record.name).join(", ")}`,
      "use the store ref or native id instead",
    );

  if (matched[0]) return matched[0];

  throw new CliError(
    "NOT_FOUND",
    `No sandbox named ${target} in the store`,
    "list known sandboxes with `beachside ls`",
  );
}

/** A create's setup cache: the plan, what the lookup found, and the image it replaced on a hit. */
type Caching = {
  plan: CachePlan;
  lookup: CacheLookup;
  client: BeachsideClient<true>;
  profile: ResolvedProfile;
  /** The create's own image, restored when a hit turns out to be gone. */
  original: { image?: string; prepared?: string };
  startedAt: number;
  /** What the sandbox record shows, once known. */
  outcome?: NonNullable<SetupRecord["cache"]>;
  /**
   * When building a cache without `cache.secrets: "allow"`, env-set `ref` values and broker grants
   * are withheld from the scratch build sandbox and injected on post-capture restore before startup.
   */
  deferred?: { fullEnv: Record<string, string>; grant: GrantRequest | null };
  /**
   * When building a cache with tracing enabled, trace env is withheld from the scratch build
   * sandbox so the shared snapshot never keeps an ingest token, and minted on post-capture restore.
   */
  deferredTrace?: boolean;
  /** Caller's original `--trace` / `--no-trace` flag before `deferredTrace` cleared `request.trace`. */
  originalTrace?: boolean;
};

/**
 * Decide whether this create uses a setup cache, before anything exists. On a hit the create
 * restores the cache snapshot instead of starting from its image.
 */
async function prepareCaching(
  session: Session,
  request: CreateRequest,
  setup: CliSetup | null,
): Promise<Caching | null> {
  const wanted =
    request.cache.force ||
    request.cache.refresh ||
    request.cache.skip ||
    setup?.cache !== undefined;

  if (!wanted) return null;

  // A cache snapshot would keep the board's token and hand it to later sandboxes.
  if (request.board) {
    if (setup?.cache !== undefined)
      session.ctx.out.note("setup cache skipped: a sandbox with --board is never cached");

    return null;
  }

  const profile = await session.profile();
  const client = await session.connect(profile);
  const image = request.image ?? request.prepared ?? profileImage(profile) ?? null;

  const inputs: Parameters<typeof planCache>[5] = {
    image,
    env: request.env,
    labels: request.labels,
  };

  if (request.lifetimeSeconds !== undefined) inputs.lifetimeSeconds = request.lifetimeSeconds;

  if (request.noExpiry || request.idleSeconds !== undefined || request.wakeOnRequest)
    inputs.idle = true;

  if (request.snapshot !== undefined) inputs.snapshot = request.snapshot;

  const plan = await planCache(session, client, profile, setup, request.cache, inputs);

  if (!plan) return null;

  // A cached sandbox is a restore, and a restore cannot apply brokered secrets. Refuse before
  // the lookup claims a cache build.
  if (request.brokered)
    throw usage(
      `setup ${plan.setup} uses a cache, which cannot carry brokered secrets (${Object.keys(request.brokered).join(", ")})`,
      "pass --no-cache, or make those env-set values plain refs without hosts",
    );

  if (request.grant && !(await client.capabilities()).createEnv)
    throw new CliError(
      "UNSUPPORTED",
      `broker grants need sandbox-wide env, which ${profile.provider} does not support`,
      "use a provider that does, or pass the grant's variables to each command with --env",
    );

  const original: Caching["original"] = {};

  if (request.image) original.image = request.image;

  if (request.prepared) original.prepared = request.prepared;

  const caching: Caching = {
    plan,
    client,
    profile,
    original,
    startedAt: Date.now(),
    lookup: await lookupCache(session, client, profile, plan, request.name ?? "sandbox"),
  };

  const traceEnabled = await shouldTrace(session, request.trace, profile);

  useLookup(session, request, caching, traceEnabled);

  return caching;
}

/** Point the create at a hit's snapshot, or say why it builds or skips. */
function useLookup(
  session: Session,
  request: CreateRequest,
  caching: Caching,
  traceEnabled: boolean,
): void {
  const { lookup, plan } = caching;

  if (lookup.kind === "hit") {
    request.snapshot = lookup.entry.record.name;
    delete request.image;
    delete request.prepared;
    request.build = false;
    caching.outcome = { status: "hit", key: plan.key, snapshot: lookup.entry.record.name };

    return;
  }

  if (lookup.kind === "uncached") {
    session.ctx.out.note(`setup ${plan.setup}: running without the cache (${lookup.reason})`);
    caching.outcome = { status: "skipped", key: plan.key };

    return;
  }

  const hasSecretsOrGrants = Boolean(
    request.grant || (request.secretEnvKeys && request.secretEnvKeys.size > 0),
  );

  if (hasSecretsOrGrants) {
    if (plan.secretsAllowed) {
      session.ctx.out.note(
        `warning: setup ${plan.setup} has cache.secrets = "allow"; secrets and grants will be present during the cache build (ensure setup steps do not persist them into the shared snapshot)`,
      );
    } else {
      for (const endpoint of request.grant?.endpoints ?? [])
        for (const name of [endpoint.baseURLEnv, endpoint.apiKeyEnv])
          if (Object.hasOwn(request.env, name))
            throw usage(
              `env variable ${name} would replace the variable broker grant sets`,
              `drop ${name} so the grant can supply it`,
            );

      caching.deferred = { fullEnv: { ...request.env }, grant: request.grant };

      const cleanEnv: Record<string, string> = {};

      for (const [key, value] of Object.entries(request.env))
        if (!request.secretEnvKeys?.has(key)) cleanEnv[key] = value;

      request.env = cleanEnv;
      request.grant = null;
    }
  }

  if (traceEnabled) {
    caching.originalTrace = request.trace;
    caching.deferredTrace = true;
    request.trace = false;
  }

  session.ctx.out.note(
    `setup ${plan.setup}: ${lookup.previous ? "rebuilding" : "building"} the cache${caching.deferred || caching.deferredTrace ? " in a clean scratch sandbox (secrets, grants and trace tokens will be injected on restore)" : ""}`,
  );
}

function setupCacheStatus(caching: Caching | null): OperationSummarySetupCache {
  if (!caching || caching.lookup.kind === "uncached") return "none";

  return caching.lookup.kind === "hit" ? "hit" : "miss";
}

/**
 * Create, restoring the cache on a hit. A cache whose snapshot the provider no longer has is a
 * miss: the record is forgotten and the cache rebuilt, never the restore retried blindly.
 */
async function createCached(
  session: Session,
  request: CreateRequest,
  caching: Caching | null,
  options?: { reopenUnrecorded?: boolean },
): Promise<Created> {
  try {
    return await withOperationContext({ setupCache: setupCacheStatus(caching) }, () =>
      createSandbox(session, request, options),
    );
  } catch (cause) {
    if (caching?.lookup.kind !== "hit" || describeError(cause).code !== "NOT_FOUND") throw cause;

    session.ctx.out.note(
      `setup ${caching.plan.setup}: the cache snapshot is gone from ${caching.profile.provider}; rebuilding it`,
    );
    await forgetCache(session, caching.plan.name);
    delete request.snapshot;
    Object.assign(request, caching.original);
    delete caching.outcome;
    caching.lookup = await lookupCache(
      session,
      caching.client,
      caching.profile,
      caching.plan,
      request.name ?? "sandbox",
    );
    useLookup(
      session,
      request,
      caching,
      await shouldTrace(session, request.trace, caching.profile),
    );

    return withOperationContext({ setupCache: setupCacheStatus(caching) }, () =>
      createSandbox(session, request, options),
    );
  }
}

export async function createCommand(session: Session, flags: Flags): Promise<number> {
  const request = createRequest(flags, await envFlags(session, flags));
  // Capture the caller's trace flag before prepareCaching/createCached may defer it on a cache build.
  const createTraceFlag = request.trace;
  const setup = await prepareSetup(session, request, flags.string("network"));
  const key = request.addons.length ? tailnetKey(session.ctx.env) : undefined;
  const caching = await prepareCaching(session, request, setup);

  const runCreateAndSetup = async () => {
    const created = await createCached(session, request, caching);

    if (created.unrecorded) throw unrecordedError(created);

    if (created.existing) {
      requireSetup(created.record, setup);
      requireAddons(created.record, request.addons);
      requireBoard(created.record, request.board?.board ?? null);
    } else if (setup || key) {
      await withSandboxTrace(
        session,
        "beachside.cli.setup",
        created.record,
        async () => {
          const failure = await setUp(session, created, setup, request, undefined, caching);

          if (failure) throw failure;

          if (key) await installAddons(session, created, request.addons, key, request.quietSetup);
        },
        { flag: createTraceFlag },
      );
    } else {
      const failure = await setUp(session, created, setup, request, undefined, caching);

      if (failure) throw failure;
    }

    return created;
  };

  let created: Created;

  if (setup || key) {
    const createProfile = caching?.profile ?? (await session.profile().catch(() => undefined));

    if (await shouldTrace(session, createTraceFlag, createProfile)) {
      const explicit = await isExplicitTrace(session, createTraceFlag, createProfile);

      created = await withCliTrace(session, "beachside.cli.create", { explicit }, () =>
        runCreateAndSetup(),
      );
    } else {
      created = await runCreateAndSetup();
    }
  } else {
    created = await runCreateAndSetup();
  }

  session.ctx.out.success(
    {
      ...sandboxSummary(created.record),
      existing: created.existing,
      reference: created.record.reference,
    },
    [
      created.record.name,
      ...setupLines(created.record.setup),
      ...addonLines(created.record.addons ?? []),
    ].join("\n"),
  );

  return 0;
}

/** `--if-not-exists --board` found the sandbox: it must carry a token for that board. */
function requireBoard(record: SandboxRecord, board: string | null): void {
  if (board === null || record.board?.board === board) return;

  throw new CliError(
    "CONFLICT",
    record.board
      ? `${record.name} exists with a token for board ${record.board.board}, not ${board}`
      : `${record.name} exists without a board token`,
    `remove it with \`beachside rm ${record.name}\` and create it again with --board ${board}`,
  );
}

/** `--if-not-exists` found the sandbox: its recorded setup must match and be ready. */
function requireSetup(record: SandboxRecord, setup: CliSetup | null): void {
  if (!setup?.digest) return;

  if (record.setup?.digest === setup.digest && record.setup.state === "ready") return;

  throw new CliError(
    "CONFLICT",
    record.setup?.digest === setup.digest
      ? `${record.name} exists but its setup is ${record.setup.state}`
      : `${record.name} exists with a different setup (${record.setup?.sources.join(", ") || "none"})`,
    `run the missing steps with \`beachside setup ${record.name}\`, or remove it with \`beachside rm ${record.name}\``,
  );
}

/** Save the sandbox record as it stands; setup and add-ons call this after every step. */
async function saveRecord(
  session: Session,
  record: SandboxRecord,
  ref = record.name,
): Promise<void> {
  const store = await session.store();
  const current = await store.get("sandbox", ref);

  if (current && sameSandbox(current.record, record))
    await store.update("sandbox", ref, record, current.version);
}

type SetupRun = {
  setup: CliSetup | null;
  quiet: boolean;
  timeoutSeconds?: number;
  /** A restored sandbox: its recorded startup runs when no startup is asked for. */
  restored: boolean;
  /** Re-run steps already recorded (`beachside setup --force`). */
  force?: boolean;
  /** Default working directory, such as the folder `run --push` sent. */
  cwd?: string;
  /** Env for every step, for setups added to a sandbox that was created without it. */
  env?: Record<string, string>;
  /** Override per-step command tracing (`true` to force on, `false` to disable). */
  trace?: boolean;
  /**
   * Runs between setup and startup, such as capturing a setup cache; it may hand back the box
   * startup should run in instead.
   */
  beforeStartup?: (box: SandboxHandle<true>) => Promise<SandboxHandle<true> | void>;
};

/**
 * Run setup on a recorded sandbox, saving each step's outcome in its record as it goes, so an
 * interrupted setup still shows. Returns the setup failure for the caller to report; the
 * sandbox stays.
 */
async function runSetupSteps(
  session: Session,
  box: SandboxHandle<true>,
  record: SandboxRecord,
  run: SetupRun,
  ref = record.name,
): Promise<SetupFailedError | null> {
  const { out, signal } = session.ctx;
  const progress = setupProgress(out, run.quiet);
  const steps = withCwd(run.setup?.setup ?? [], run.cwd);
  const startup = withCwd(run.setup?.startup ?? [], run.cwd);

  const entry: SetupRecord = {
    digest: run.setup?.digest ?? null,
    sources: run.setup?.sources ?? [],
    state: "running",
    steps: [],
  };

  if (run.setup) entry.request = run.setup.request;

  record.setup = entry;

  if (steps.length || startup.length) await saveRecord(session, record, ref);

  try {
    const options: Parameters<typeof box.runSetup>[0] = {
      setup: steps,
      startup,
      recordedStartup: run.restored ? "run" : "skip",
      force: run.force ?? false,
      onSetupOutput: progress.onSetupOutput,
      onSetupStep: async (event) => {
        await progress.onSetupStep?.(event);

        // Steps of a parallel group are recorded as their group.
        if (event.type === "note" || event.step.group) return;

        const step = { phase: event.phase, name: event.step.name };

        if (event.type === "start") entry.steps.push({ ...step, status: "running" });
        else {
          const last = entry.steps.at(-1);

          const done =
            event.type === "done"
              ? { ...step, status: "ran" as const, exitCode: 0, seconds: event.seconds }
              : { ...step, status: "skipped" as const };

          if (last?.status === "running" && last.name === step.name)
            entry.steps[entry.steps.length - 1] = done;
          else entry.steps.push(done);
        }

        await saveRecord(session, record, ref);
      },
    };

    if (run.timeoutSeconds) options.setupTimeoutSeconds = run.timeoutSeconds;

    if (run.env && Object.keys(run.env).length) options.env = run.env;

    if (run.trace !== undefined) options.trace = run.trace;

    if (!run.beforeStartup) await box.runSetup(options, { signal });
    else {
      await box.runSetup({ ...options, runStartup: false }, { signal });
      box = (await run.beforeStartup(box)) ?? box;

      if (startup.length) await box.runSetup({ ...options, setup: [], force: false }, { signal });
    }
  } catch (cause) {
    entry.state = "failed";

    const last = entry.steps.at(-1);

    if (last?.status === "running")
      entry.steps[entry.steps.length - 1] = {
        ...last,
        status: "failed",
        exitCode: cause instanceof SetupFailedError ? cause.exitCode : null,
      };
    await saveRecord(session, record, ref).catch(() => undefined);

    if (cause instanceof SetupFailedError) return cause;

    throw cause;
  }

  // Nothing asked for and nothing recorded to run: leave no setup entry behind.
  if (!entry.steps.length && !run.setup) {
    delete record.setup;
    await saveRecord(session, record, ref);

    return null;
  }

  entry.state = "ready";
  await saveRecord(session, record, ref);

  return null;
}

/** Give steps without their own working directory a default one. */
function withCwd(steps: readonly SetupStep[], cwd: string | undefined): SetupStep[] {
  if (!cwd) return [...steps];

  return steps.map((step) => {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Steps are a shell line, an argv array or the object form.
    if (typeof step === "string" || Array.isArray(step)) return { run: step, cwd };

    // SAFETY: Neither a string nor an array, so this is the object form.
    const object = step as SetupStepOptions;

    return object.cwd === undefined ? { ...object, cwd } : object;
  });
}

/**
 * The create's setup step: run what was asked for (and, on a restore, the recorded startup).
 * On failure the sandbox is kept with its record marked failed, or removed with
 * `--rm-on-failure`; either way the error says what to do next.
 */
async function setUp(
  session: Session,
  created: Created,
  setup: CliSetup | null,
  request: CreateRequest,
  cwd?: string,
  caching?: Caching | null,
): Promise<CliError | null> {
  const restored = request.snapshot !== undefined;

  if (!setup && !restored) return null;

  const run: SetupRun = { setup, quiet: request.quietSetup, restored };

  if (request.setupTimeoutSeconds) run.timeoutSeconds = request.setupTimeoutSeconds;

  if (cwd) run.cwd = cwd;

  if (!caching?.deferredTrace) {
    if (request.trace === false) {
      run.trace = false;
    } else if (request.trace === true) {
      const setupProfile =
        caching?.profile ??
        (await session
          .profileNamed(created.record.profile, created.record.provider)
          .catch(() => undefined));

      if (
        (await shouldTrace(session, request.trace, setupProfile)) &&
        (await isExplicitTrace(session, request.trace, setupProfile))
      ) {
        run.trace = true;
      }
    }
  }

  let cacheTouch: Promise<void> | undefined;

  if (caching?.lookup.kind === "hit") {
    session.ctx.out.note(
      hitLine(caching.plan, caching.lookup.entry.record, (Date.now() - caching.startedAt) / 1000),
    );
    const store = await session.store();

    if (store instanceof CloudStateStore)
      cacheTouch = store.touchCacheUse(caching.lookup.entry.record.name);
  }

  if (caching?.lookup.kind === "build")
    run.beforeStartup = cacheCapture(session, created, request, caching);

  const failure = await runSetupSteps(session, created.box, created.record, run);

  if (cacheTouch) await cacheTouch;

  if (caching?.outcome && created.record.setup) {
    created.record.setup.cache = caching.outcome;
    await saveRecord(session, created.record);
  }

  if (!failure) return null;

  const name = created.record.name;

  if (!request.rmOnFailure) return setupFailed(`${name}: ${failure.message}`, name, true);

  try {
    await created.box.destroy();
    const store = await session.store();

    if (store instanceof CloudStateStore && created.record.cloudId) {
      await store.cache?.drop(created.ref ?? name);
    } else {
      await store.remove("sandbox", name);
    }

    await revokeRecordedGrant(session, created.record);
    await revokeRecordedBoardToken(session, created.record);
  } catch (cause) {
    return new CliError(
      "CLEANUP_FAILED",
      `${name}: ${failure.message}; removing it also failed: ${describeError(cause).message}`,
      `remove it with \`beachside rm ${name}\``,
      { sandbox: name },
      "partial",
    );
  }

  return setupFailed(`${name}: ${failure.message}`, name, false);
}

/** `beachside setup cache ls|rm <setup>|prune`: the setup caches in the store. */
async function setupCacheCommand(session: Session, flags: Flags): Promise<number> {
  const [, action, ...args] = flags.positionals;
  const store = await session.store();
  const { out } = session.ctx;
  const rows = await cacheRows(store, (message) => out.note(message));
  const dryRun = flags.bool("dry-run");

  if (action === "ls") {
    if (args.length) throw usage("setup cache ls takes no arguments");

    if (dryRun) throw usage("--dry-run only applies to `setup cache rm` and `setup cache prune`");
    out.success({ caches: rows.map(({ row }) => row) }, cacheTable(rows.map(({ row }) => row)));

    return 0;
  }

  let chosen: typeof rows;

  if (action === "rm") {
    if (args.length !== 1)
      throw usage("Expected one setup or cache name", "e.g. beachside setup cache rm node");
    const wanted = args[0]!;

    chosen = rows.filter(
      ({ row }) =>
        row.name === wanted || row.key.startsWith(wanted) || row.setup.split(", ").includes(wanted),
    );

    if (!chosen.length)
      throw new CliError(
        "NOT_FOUND",
        `No setup cache for ${wanted}`,
        "list them with `beachside setup cache ls`",
      );
  } else if (action === "prune") {
    if (args.length) throw usage("setup cache prune takes no arguments");
    chosen = rows.filter(({ row }) => row.stale);
  } else
    throw usage(
      action ? `Unknown setup cache command ${action}` : "Expected a setup cache command",
      "use one of: ls, rm <setup>, prune",
    );

  const items = await deleteCaches(
    session,
    chosen.map(({ entry }) => entry),
    dryRun,
  );

  const failed = items.filter((item) => item.result === "failed");

  if (failed.length)
    throw new CliError(
      "PARTIAL",
      `Removed ${items.length - failed.length} of ${items.length} caches; ${failed.length} failed`,
      "see error.details; run it again once the cause is fixed",
      undefined,
      "partial",
      {
        removed: items.filter((item) => ["deleted", "gone"].includes(item.result)),
        skipped: items.filter((item) => item.result === "skipped"),
        failed: failed.map((item) => ({ ...item, code: "FAILED" })),
      },
    );

  out.success(
    { caches: items },
    items.length ? pruneLines(items).join("\n") : "no setup caches to remove",
  );

  return 0;
}

/** `beachside setup ls`: the layered named setups (`org` -> `local` -> `project`). */
async function setupLs(session: Session): Promise<number> {
  const loaded = await session.config();
  const org = await session.orgConfig();
  const profile = await session.profile().catch(() => null);
  const known = await catalog(loaded, session.ctx.cwd, session.ctx.env, org);

  const defaults = new Set([...(profile?.setup ?? []), ...known.projectDefaults]);

  if (known.ignoredProjectFile)
    session.ctx.out.note(
      `${known.ignoredProjectFile} is not read; set "projectSetups": true in beachside.json or BEACHSIDE_PROJECT_SETUPS=1`,
    );

  if (known.orgUnavailable) session.ctx.out.note(`org setups unavailable: ${known.orgUnavailable}`);

  const setups = [...known.entries].map(([name, entry]) => ({
    name,
    source: entry.source,
    ...(entry.version !== undefined && { version: entry.version }),
    ...(entry.shadows && { overrides: entry.shadows.source }),
    origin: entry.origin,
    default: defaults.has(name),
    extends: entry.config.extends ?? [],
    setupSteps: entry.config.setup?.length ?? 0,
    startupSteps: entry.config.startup?.length ?? 0,
    network: entry.config.network ?? null,
    env: Object.keys(entry.config.env ?? {}),
    cache: entry.config.cache ?? false,
  }));

  const labelSource = (entry: (typeof setups)[number]) => {
    if (entry.source === "org")
      return entry.version !== undefined ? `org v${entry.version}` : "org";

    if (entry.source === "project")
      return entry.overrides ? `project (overrides ${entry.overrides})` : "project";

    return entry.overrides ? `local (overrides ${entry.overrides})` : "local";
  };

  const lines = setups.map((entry) =>
    [
      entry.name.padEnd(20),
      labelSource(entry).padEnd(22),
      `${entry.setupSteps} setup, ${entry.startupSteps} startup`,
      entry.extends.length ? `extends ${entry.extends.join(", ")}` : "",
      entry.network ? `network ${entry.network}` : "",
      entry.cache === false ? "" : "cached",
      entry.default ? "default" : "",
    ]
      .filter(Boolean)
      .join("  "),
  );

  session.ctx.out.success(
    { setups },
    setups.length ? lines.join("\n") : "No named setups; add them under setups in beachside.json",
  );

  return 0;
}

/** `beachside setup fork <name>`: copy an org setup into local `beachside.json` for local edits. */
async function setupFork(session: Session, flags: Flags): Promise<number> {
  const [, name, ...extra] = flags.positionals;

  if (!name || extra.length) throw usage("setup fork takes one org setup name");
  const loaded = await session.config();
  const org = await session.orgConfig();

  if (org.status === "unavailable")
    throw new CliError("UNAVAILABLE", `Cannot load org setups: ${org.reason}`);

  if (org.status !== "loaded")
    throw new CliError(
      "UNAUTHENTICATED",
      "Not signed in to Beachside Cloud with an active org",
      "run `beachside login` and `beachside org use <slug>`",
    );

  const entry = org.bundle.setups[name];

  if (!entry)
    throw new CliError(
      "NOT_FOUND",
      `Org setup ${name} does not exist`,
      Object.keys(org.bundle.setups).length
        ? `org setups: ${Object.keys(org.bundle.setups).join(", ")}`
        : "no org setups are defined yet",
    );

  if (loaded.value.setups?.[name] && !flags.bool("force"))
    throw usage(
      `Local setup ${name} already exists in ${loaded.path}`,
      "pass --force to overwrite it with the org version",
    );

  await updateConfig(loaded.path, (raw) => {
    const existing = z.record(z.string(), z.json()).parse(raw.setups ?? {});

    return { ...raw, setups: { ...existing, [name]: entry.body } };
  });

  session.ctx.out.success(
    { forked: name, kind: "setup", version: entry.version, config: loaded.path },
    `forked org setup ${name} (v${entry.version}) into ${loaded.path}`,
  );

  return 0;
}

/**
 * `beachside setup <sandbox>`: run setup in an existing sandbox. With no flags it replays what
 * the sandbox recorded; flags add to that, so steps it already has are skipped unless `--force`.
 * A failure keeps the sandbox.
 */
export async function setupCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals[0] === "cache") return setupCacheCommand(session, flags);

  if (flags.positionals[0] === "fork") return setupFork(session, flags);

  if (flags.bool("dry-run")) throw usage("--dry-run only applies to `beachside setup cache prune`");
  const target = onePositional(flags, "sandbox");

  if (target === "ls") return setupLs(session);

  const { record, ref } = await findTarget(session, target);
  const recorded = record.setup?.request;

  const asked = setupRequest({
    setups: flags.strings("setup"),
    commands: flags.strings("setup-cmd"),
    startups: flags.strings("startup"),
    startupCommands: flags.strings("startup-cmd"),
    defaults: [],
  });

  if (!hasSetupRequest(asked) && !recorded)
    throw usage(
      record.setup
        ? `${record.name} has no setup request to replay`
        : `${record.name} has no recorded setup`,
      `pass the setup to run, e.g. \`beachside setup ${record.name} --setup <name|path>\``,
    );

  const request = {
    setups: [...(recorded?.setups ?? []), ...asked.setups],
    commands: [...(recorded?.commands ?? []), ...asked.commands],
    startups: [...(recorded?.startups ?? []), ...asked.startups],
    startupCommands: [...(recorded?.startupCommands ?? []), ...asked.startupCommands],
    defaults: flags.bool("no-default-setup") ? [] : (recorded?.defaults ?? []),
  };

  const loaded = await session.config();
  const org = await session.orgConfig();
  const { cwd, env } = session.ctx;

  const resolved = await resolveSetupRequest(
    request,
    await catalog(loaded, cwd, env, org),
    cwd,
    env,
    (key, message) => session.noteOnce(key, message),
  );

  const setupEnv: Record<string, string> = {};

  for (const [key, value] of Object.entries(resolved.env))
    setupEnv[key] = await session.secret(
      String(resolveEnvReferences(value, env, `setup env ${key}`)),
      `setup env ${key}`,
    );

  const trace = traceFlag(flags);
  const timeout = flags.string("setup-timeout");

  const profile = await session
    .profileNamed(record.profile, record.provider)
    .catch(() => undefined);

  const traceOnSetup = await shouldTrace(session, trace, profile);

  const explicitSetup = traceOnSetup ? await isExplicitTrace(session, trace, profile) : false;

  const run: SetupRun = {
    setup: resolved,
    quiet: flags.bool("quiet-setup"),
    restored: false,
    force: flags.bool("force"),
    env: setupEnv,
    ...(trace === false ? { trace: false } : explicitSetup ? { trace: true } : {}),
  };

  if (timeout !== undefined) run.timeoutSeconds = parseDuration(timeout, "setup-timeout");

  const connectOpts = !traceOnSetup && trace !== false ? { autoGuestTrace: false } : undefined;

  const failure = await withSandboxTrace(
    session,
    "beachside.cli.setup",
    record,
    async () => {
      const box = await session.reopen(record, undefined, connectOpts);

      return runSetupSteps(session, box, record, run, ref);
    },
    { flag: trace },
  );

  if (failure) throw setupFailed(`${record.name}: ${failure.message}`, record.name, true);

  session.ctx.out.success(
    { sandbox: record.name, setup: record.setup ?? null },
    [record.name, ...setupLines(record.setup)].join("\n"),
  );

  return 0;
}

/**
 * The capture step of a cache build, between setup and startup. A failed capture never fails
 * the create: the sandbox is set up, only the cache is missing. When the capture stopped the
 * source, startup continues in a restore of the new snapshot, which also proves it restores.
 */
function cacheCapture(
  session: Session,
  created: Created,
  request: CreateRequest,
  caching: Caching,
): (box: SandboxHandle<true>) => Promise<SandboxHandle<true> | void> {
  const setupStarted = Date.now();
  const { out } = session.ctx;
  const { plan } = caching;

  return async (box) => {
    if (caching.lookup.kind !== "build") return;
    const buildSeconds = (Date.now() - setupStarted) / 1000;
    let captured: Awaited<ReturnType<typeof captureCache>>;

    try {
      captured = await captureCache(
        session,
        created.client,
        box,
        plan,
        caching.lookup,
        created.record.name,
        buildSeconds,
      );
    } catch (cause) {
      caching.outcome = { status: "skipped", key: plan.key };
      const reason = describeError(cause).message;

      if (caching.deferred) {
        const store = await session.store();

        const destroyed = await box.destroy().then(
          () => true,
          () => false,
        );

        if (destroyed) {
          if (store instanceof CloudStateStore && created.record.cloudId) {
            await store.cache?.drop(created.ref ?? created.record.name).catch(() => undefined);
          } else {
            await store.remove("sandbox", created.record.name).catch(() => undefined);
          }
        }

        throw new CliError(
          "UNAVAILABLE",
          `setup ${plan.setup}: cache capture failed while secrets/grants were deferred (${reason})`,
          "retry the create, or pass --no-cache to run without setup caching",
        );
      }

      // A capture can stop its source and fail before restarting it; startup would then fail too.
      const state = await box
        .inspect()
        .then((info) => info.state)
        .catch(() => "unknown");

      if (state !== "running")
        throw new CliError(
          "OUTCOME_UNKNOWN",
          `setup ${plan.setup}: the cache capture failed and left ${created.record.name} ${state} (${reason})`,
          `\`beachside snapshot inspect ${plan.name}\` checks the capture again and restarts the sandbox; or \`beachside rm ${created.record.name}\``,
        );
      out.note(
        `setup ${plan.setup}: the sandbox is set up but the cache was not saved (${reason})`,
      );

      return;
    }

    caching.outcome = { status: "built", key: plan.key, snapshot: captured.record.name };
    out.note(
      `setup ${plan.setup}: cache saved as ${captured.record.name} in ${shortDuration(captured.seconds)} (setup took ${shortDuration(buildSeconds)})`,
    );

    const mustRestore =
      Boolean(caching.deferred) ||
      Boolean(caching.deferredTrace) ||
      captured.result.source.state !== "running";

    if (!mustRestore) return;

    if (caching.deferred || caching.deferredTrace)
      out.note(
        `setup ${plan.setup}: restoring sandbox from new cache with full env, grants and trace settings`,
      );
    else
      out.note(
        `setup ${plan.setup}: the capture stopped the sandbox; continuing from the new cache`,
      );

    const restoreRequest: CreateRequest = caching.deferred
      ? { ...request, env: { ...caching.deferred.fullEnv }, grant: caching.deferred.grant }
      : request;

    const restoreInput = createInput(restoreRequest);
    let acquired: AcquiredGrant | undefined;

    const cleanupDeferredScratch = async () => {
      const store = await session.store();

      const destroyed = await box.destroy().then(
        () => true,
        () => false,
      );

      if (destroyed) {
        if (store instanceof CloudStateStore && created.record.cloudId) {
          await store.cache?.drop(created.ref ?? created.record.name).catch(() => undefined);
        } else {
          await store.remove("sandbox", created.record.name).catch(() => undefined);
        }
      }
    };

    if (caching.deferred?.grant) {
      const taken = Object.keys(restoreInput.env ?? {});

      try {
        acquired = await acquireGrant(
          session,
          caching.deferred.grant,
          `beachside ${created.record.name}`,
        );
      } catch (cause) {
        await cleanupDeferredScratch();
        throw cause;
      }

      const clash = Object.keys(acquired.grant.env).find((name) => taken.includes(name));

      if (clash) {
        await acquired.grant.revoke(AbortSignal.timeout(15_000)).catch(() => undefined);
        await cleanupDeferredScratch();

        throw usage(
          `env variable ${clash} would replace the variable broker grant sets`,
          `drop ${clash} so the grant can supply it`,
        );
      }

      restoreInput.env = { ...restoreInput.env, ...acquired.grant.env };
    }

    const restoreTraceFlag = caching.deferredTrace ? caching.originalTrace : restoreRequest.trace;

    const traceOnRestore =
      caching.deferredTrace || (await shouldTrace(session, restoreTraceFlag, caching.profile));

    const explicitRestoreTrace = traceOnRestore
      ? await isExplicitTrace(session, restoreTraceFlag, caching.profile)
      : false;

    if (!explicitRestoreTrace && hasUserOtelEnv(restoreInput.env)) {
      created.record.customOtel = true;
    }

    if (restoreTraceFlag === false) restoreInput.trace = false;
    else if (explicitRestoreTrace) restoreInput.trace = true;

    const store = await session.store();
    const cloudBacked = store instanceof CloudStateStore;

    if (cloudBacked) restoreInput.cloud = false;

    let fresh: SandboxHandle<true>;

    const runRestore = () =>
      withOperationContext(
        { ...(created.record.cloudId && { sandboxId: created.record.cloudId }) },
        () => restoreSnapshot(session, created.client, captured.record, restoreInput),
      );

    try {
      fresh = traceOnRestore
        ? await withCliTrace(
            session,
            "beachside.cli.create",
            {
              ...(created.record.cloudId && { sandboxId: created.record.cloudId }),
              explicit: explicitRestoreTrace,
            },
            runRestore,
          )
        : await runRestore();
    } catch (cause) {
      if (acquired) await acquired.grant.revoke(AbortSignal.timeout(15_000)).catch(() => undefined);

      if (caching.deferred) await cleanupDeferredScratch();
      throw cause;
    }

    if (cloudBacked) markSandboxUntracked(box);

    await box.destroy().catch((cause: unknown) => {
      out.note(`could not remove the scratch sandbox (${describeError(cause).message})`);
    });

    const previous = { ...created.record };

    created.box = fresh;
    created.record.reference = fresh.reference;
    created.record.image = `snapshot:${captured.record.name}`;

    if (acquired) created.record.grant = acquired.record;

    const current = await store.get("sandbox", created.record.name);

    if (current && sameSandbox(current.record, previous)) {
      const updated = await store.update(
        "sandbox",
        created.record.name,
        created.record,
        current.version,
      );

      if (cloudBacked && created.record.cloudId) {
        trackSandboxHandle(fresh, {
          id: created.record.cloudId,
          ref: current.ref ?? created.record.name,
          name: created.record.name,
          record: created.record,
          version: updated.version,
        });
      }
    }

    return fresh;
  };
}

/** `--if-not-exists` found the sandbox: it must already have every requested add-on ready. */
function requireAddons(record: SandboxRecord, names: AddonName[]): void {
  const missing = names.filter(
    (name) => !record.addons?.some((addon) => addon.name === name && addon.state === "ready"),
  );

  if (missing.length)
    throw new CliError(
      "CONFLICT",
      `${record.name} exists but has no ready ${missing.join(", ")}`,
      `remove it with \`beachside rm ${record.name}\` and create it again, or pick another --name`,
    );
}

/** After a sandbox with a ready herdr add-on goes: how to forget it in this computer's herdr-core. */
export async function noteForgetHerdr(
  session: Session,
  sandbox: string,
  addons: AddonRecord[],
): Promise<void> {
  if (!hasHerdr(addons)) return;

  for (const note of removedAddonNotes(sandbox, addons, await hcMachines(session.ctx.env)))
    session.ctx.out.note(note);
}

/** Run `--with` setup, saving each add-on's state as it goes. */
async function installAddons(
  session: Session,
  created: Created,
  names: AddonName[],
  key: string,
  quiet: boolean,
): Promise<void> {
  const { out, signal } = session.ctx;

  const store = await session.store();

  const save = async (addons: AddonRecord[]) => {
    created.record.addons = addons;
    const current = await store.get("sandbox", created.record.name);

    if (current)
      await store.update("sandbox", created.record.name, created.record, current.version);
  };

  const result = await setupAddons(
    setupShell(created.box, setupProgress(out, quiet)),
    created.record.name,
    names,
    key,
    signal,
    out,
    save,
  );

  for (const addon of result.addons) {
    if (addon.name === "rex" && addon.state === "ready" && addon.connect) {
      // A later add-on failure skips create's success output; keep Rex reachable.
      if (result.failure) out.note(`rex: ${addon.connect}`);
      await registerRexHost(addon.hostname, addon.connect, session.ctx.env, signal, out);
    }
  }

  if (result.failure) throw result.failure;
}

async function stateOf(
  session: Session,
  record: SandboxRecord,
  client: BeachsideClient<true> | null,
) {
  if (!record.reference || !client)
    return { state: isLive(record.status) ? "unreachable" : record.status, observed: false };

  try {
    const box = await session.reopen(record, client);

    const { state } = await box.inspect({ signal: session.ctx.signal });

    return { state, observed: true };
  } catch (cause) {
    if (cause instanceof BeachsideError && cause.code === "NOT_FOUND")
      return { state: "gone", observed: false };

    if (cause instanceof BeachsideError && cause.code === "UNSUPPORTED")
      return { state: "unknown", observed: false };

    return { state: "unreachable", observed: false };
  }
}

/** Pages fetched by `ls --remote` and `adopt` before they stop and report an incomplete listing. */
const REMOTE_PAGES = 20;

type RemoteListing = {
  items: SandboxListEntry[];
  coverage: SandboxList["coverage"];
  /** False when the provider had more pages than this CLI reads. */
  complete: boolean;
};

/** Page through the provider's sandbox listing, stopping early once `until` matches an item. */
export async function remoteSandboxes(
  client: BeachsideClient<true>,
  until?: (item: SandboxListEntry) => boolean,
): Promise<RemoteListing> {
  const items: SandboxListEntry[] = [];
  let cursor: string | undefined;
  let coverage: SandboxList["coverage"] = "provider-scope";

  for (let page = 0; page < REMOTE_PAGES; page++) {
    const result = await client.sandboxes.list({ cursor, limit: 100 });
    coverage = result.coverage;
    items.push(...result.items);
    cursor = result.nextCursor;

    if (!cursor || (until && result.items.some(until))) return { items, coverage, complete: true };
  }

  return { items, coverage, complete: false };
}

export const coverageNote = {
  "provider-scope": "every sandbox this profile's account and scope can see",
  managed: "only sandboxes created through Beachside in this profile's scope",
} satisfies Record<SandboxList["coverage"], string>;

/** Listed labels as `k=v,k2=v2`; `-` when there are none or the provider records none. */
function formatLabels(labels: Record<string, string> | null): string {
  const pairs = Object.entries(labels ?? {}).map(([key, value]) => `${key}=${value}`);

  return pairs.length ? pairs.join(",") : "-";
}

export function renderTable(rows: string[][]): string {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));

  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column]!))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

/** `ls --remote`: the provider's own listing for the selected profile, matched to store names. */
async function remoteLs(session: Session): Promise<number> {
  const { out } = session.ctx;
  const profile = await session.profile();
  const entries = await listAll(await session.store(), "sandbox", (warning) => out.note(warning));
  const client = await session.connect(profile);
  const listing = await remoteSandboxes(client);

  const nameOf = (item: SandboxListEntry) =>
    entries.find(({ record }) => storesSandbox(record, profile, client, item))?.record.name ?? null;

  const rows = listing.items.map((item) => ({
    id: item.id,
    state: item.state,
    name: nameOf(item),
    reopenable: item.reference !== null,
    ownership: item.reference?.ownership ?? null,
    labels: item.labels,
    createdAt: item.createdAt,
    reference: item.reference,
  }));

  out.note(`${profile.provider} lists ${coverageNote[listing.coverage]}`);

  if (!listing.complete)
    out.note(`warning: showing the first ${rows.length} sandboxes; the provider has more`);

  out.success(
    {
      provider: profile.provider,
      profile: profile.name,
      coverage: listing.coverage,
      complete: listing.complete,
      sandboxes: rows,
    },
    rows.length
      ? renderTable([
          ["ID", "STATE", "NAME", "OWNERSHIP", "CREATED", "LABELS"],
          ...rows.map((row) => [
            row.id,
            row.state,
            row.name ?? "-",
            row.ownership ?? "not reopenable",
            row.createdAt ?? "-",
            formatLabels(row.labels),
          ]),
        ])
      : "",
  );

  return 0;
}

/** Record a provider-listed sandbox in the store so other commands can reach it by name. */
export async function adoptCommand(session: Session, flags: Flags): Promise<number> {
  const id = onePositional(flags, "sandbox id");
  const requested = flags.string("name");
  const store = await session.store();
  const profile = await session.profile();

  const client = await session.connect(profile);
  const listing = await remoteSandboxes(client, (item) => item.id === id);
  const listed = listing.items.find((item) => item.id === id);

  // Native ids repeat across accounts and projects; only the same scoped resource is a duplicate.
  const known =
    listed &&
    (await listAll(store, "sandbox")).find(({ record }) =>
      storesSandbox(record, profile, client, listed),
    );

  if (known)
    throw new CliError(
      "CONFLICT",
      `${id} is already in the store as ${known.record.name}`,
      `use \`beachside inspect ${known.record.name}\``,
    );

  if (!listed)
    throw new CliError(
      "NOT_FOUND",
      `${profile.provider} does not list a sandbox ${id} for profile ${profile.name}`,
      listing.complete
        ? "list what it does show with `beachside ls --remote`"
        : "the listing was cut short; check the provider's own tools",
    );

  if (!listed.reference)
    throw new CliError(
      "UNSUPPORTED",
      `${profile.provider} lists ${id} without a reopenable reference`,
      "this provider cannot verify that sandbox's identity, so the CLI cannot reach it",
    );

  // Reopen first so a destroyed or unreachable sandbox never gets a record.
  const box = await client.sandboxes.get(listed.reference, {
    signal: session.ctx.signal,
    cloud: false,
  });

  const record: Omit<SandboxRecord, "name"> = {
    format: 1,
    kind: "sandbox",
    status: "created",
    profile: profile.name,
    provider: profile.provider,
    createdAt: new Date().toISOString(),
    labels: {},
    reference: box.reference ?? listed.reference,
    adopted: true,
  };

  let claimed: Versioned;

  try {
    claimed = await claimName(store, record, requested);
  } catch (cause) {
    if (cause instanceof CliError && cause.code === "CONFLICT")
      throw new CliError("CONFLICT", cause.message, "choose another --name");
    throw cause;
  }

  session.ctx.out.success(
    { ...sandboxSummary(claimed.record), id: box.id, reference: claimed.record.reference },
    claimed.record.name,
  );

  return 0;
}

export async function lsCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.bool("remote") && flags.bool("offline"))
    throw usage("Pass either --remote or --offline, not both");

  if (flags.bool("remote")) return remoteLs(session);

  const store = await session.store();
  const entries = await listAll(store, "sandbox", (warning) => session.ctx.out.note(warning));

  // `ls` always asks Beachside Cloud; the copies kept for exec and friends follow its answer.
  if (store instanceof CloudStateStore)
    await store.cache?.retain(entries.map((entry) => entry.ref ?? entry.record.name));

  const offline = flags.bool("offline");
  const clients = new Map<string, BeachsideClient<true> | null>();

  if (!offline) {
    const profileKeys = new Map<string, { profile: string; provider: string }>();

    for (const { record } of entries)
      profileKeys.set(`${record.profile}\0${record.provider}`, {
        profile: record.profile,
        provider: record.provider,
      });

    for (const [key, entry] of profileKeys) {
      try {
        clients.set(
          key,
          await session.connect(await session.profileNamed(entry.profile, entry.provider)),
        );
      } catch {
        clients.set(key, null);
      }
    }
  }

  const results = await Promise.all(
    entries.map(async (entry) => {
      const { state, observed } = offline
        ? { state: null, observed: false }
        : await stateOf(
            session,
            entry.record,
            clients.get(`${entry.record.profile}\0${entry.record.provider}`) ?? null,
          );

      return {
        ref: entry.ref ?? entry.record.name,
        observed,
        row: { ...sandboxSummary(entry.record), state },
      };
    }),
  );

  const rows = results.map(({ row }) => row);

  if (store instanceof CloudStateStore && !offline) {
    const observedRefs = results.flatMap(({ ref, observed }) => (observed ? [ref] : []));

    if (observedRefs.length) await store.markSeen(observedRefs);
  }

  const table = [
    ["NAME", "STATE", "PROVIDER", "PROFILE", "ID", "CREATED"],
    ...rows.map((row) => [
      row.name,
      row.state ?? row.status,
      row.provider,
      row.profile,
      row.id ?? "-",
      row.createdAt,
    ]),
  ];

  const widths = table[0]!.map((_, column) => Math.max(...table.map((row) => row[column]!.length)));

  session.ctx.out.success(
    { sandboxes: rows },
    rows.length
      ? table
          .map((row) =>
            row
              .map((cell, column) => cell.padEnd(widths[column]!))
              .join("  ")
              .trimEnd(),
          )
          .join("\n")
      : "",
  );

  return 0;
}

function onePositional(flags: Flags, what: string): string {
  if (flags.positionals.length !== 1) throw usage(`Expected exactly one ${what}`);

  return flags.positionals[0]!;
}

/** Read a running herdr sandbox's host keys again; save and report any that changed. */
async function refreshRecordedHostKeys(
  session: Session,
  record: SandboxRecord,
  box: SandboxHandle<true>,
  ref = record.name,
): Promise<void> {
  const result = await refreshHostKeys(sandboxShell(box), record.addons ?? [], session.ctx.signal);

  for (const note of result.notes) session.ctx.out.note(note);

  if (!result.changed) return;

  record.addons = result.addons;
  await saveRecord(session, record, ref);
}

export async function inspectCommand(session: Session, flags: Flags): Promise<number> {
  const target = await recoverCreate(
    session,
    await session.store(),
    await findTarget(session, onePositional(flags, "sandbox"), { cached: true }),
  );

  const { record, ref } = target;

  const { box, info } = await onSandbox(
    session,
    target,
    async (box) => {
      const info = await box.inspect({ signal: session.ctx.signal });

      // Host keys can change after create, so a running sandbox's are read again, never assumed.
      if (info.state === "running" && hasHerdr(record.addons ?? []))
        await refreshRecordedHostKeys(session, record, box, ref);

      return { box, info };
    },
    "beachside.cli.inspect",
    traceFlag(flags),
    true,
  );

  const lines = [
    `name      ${record.name}`,
    `id        ${box.id}`,
    `provider  ${record.provider} (profile ${record.profile})`,
    `state     ${info.state}${info.nativeState ? ` (${info.nativeState})` : ""}`,
    `expires   ${info.expires.status === "known" ? `${info.expires.at} (${info.expires.action})` : info.expires.status}`,
    `idle      ${idleLine(info.idleStop)}`,
    `observed  ${info.observedAt}`,
    ...setupLines(record.setup),
    ...addonLines(record.addons ?? []),
    ...secretLines(record),
    ...grantLines(record),
    ...boardLines(record),
  ];

  session.ctx.out.success(
    {
      ...sandboxSummary(record),
      info: { ...info, reference: undefined },
      reference: record.reference,
    },
    lines.join("\n"),
  );

  return 0;
}

/** How a sandbox sleeps when idle, in words, for `inspect`. */
function idleLine(idle: SandboxInfo["idleStop"]): string {
  if (idle.status !== "known") return "unknown";

  if (!idle.value) return "never sleeps";
  const { seconds, action, wakesOnRequest } = idle.value;

  const wake =
    wakesOnRequest === undefined
      ? ""
      : wakesOnRequest
        ? "; requests wake it"
        : "; requests do not wake it";

  return `${action === "stop" ? "stops" : "sleeps"} after ${seconds}s idle${wake}`;
}

/** `beachside preview <sandbox> <port>`: the URL that reaches a port, and whether it wakes the sandbox. */
export async function previewCommand(session: Session, flags: Flags): Promise<number> {
  const [name, rawPort, ...extra] = flags.positionals;

  if (!name || !rawPort || extra.length) throw usage("Expected a sandbox and a port");
  const port = Number(rawPort);

  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw usage("The port must be a whole number from 1 to 65535");

  const target = await recoverCreate(
    session,
    await session.store(),
    await findTarget(session, name, { cached: true }),
  );

  const { preview, info } = await onSandbox(
    session,
    target,
    async (box) => ({
      preview: await box.preview(port, { signal: session.ctx.signal }),
      // The URL is the answer; idle details are a best-effort extra.
      info: await box
        .inspect({ signal: session.ctx.signal })
        .catch(() => ({ idleStop: { status: "unknown" as const, reason: "inspect failed" } })),
    }),
    "beachside.cli.preview",
    traceFlag(flags),
    true,
  );

  const lines = [preview.url];

  if (preview.access === "protected")
    lines.push(
      `send headers ${Object.keys(preview.headers).join(", ")} (values in --json; keep them private)`,
    );

  lines.push(`idle: ${idleLine(info.idleStop)}`);
  session.ctx.out.success({ ...preview, idleStop: info.idleStop }, lines.join("\n"));

  return 0;
}

/**
 * `beachside suspend` and `beachside resume`: the provider's native suspension. The record says
 * `suspended` while it sleeps, so Beachside Cloud counts only the time it ran.
 */
export function lifecycleCommand(action: "suspend" | "resume") {
  return async (session: Session, flags: Flags): Promise<number> => {
    // Never a cached copy: the stored status decides whether the mutation may run.
    const target = await findTarget(session, onePositional(flags, "sandbox"));

    if (target.fromFile)
      throw usage(
        `${action === "suspend" ? "Suspend" : "Resume"} a sandbox from the store, not a reference file`,
      );
    const { record, ref = record.name } = target;
    const status = action === "suspend" ? "suspended" : "created";
    const past = action === "suspend" ? "Suspended" : "Resumed";

    if (record.status !== (action === "suspend" ? "created" : "suspended") || !record.reference)
      throw new CliError(
        "CONFLICT",
        `Sandbox ${record.name} is ${record.status}, so it cannot be ${past.toLowerCase()}`,
        action === "suspend" ? undefined : "only a suspended sandbox resumes",
      );

    const reached = (state: string) =>
      action === "suspend" ? state === "suspended" || state === "stopped" : state === "running";

    const store = await session.store();
    const cloudBacked = store instanceof CloudStateStore;
    let reconciled = false;

    let state: string;
    let reference: SandboxRecord["reference"];
    let tracked: ReturnType<typeof trackedSandboxInfo>;

    try {
      ({ state, reference, tracked } = await onSandbox(
        session,
        target,
        async (box) => {
          const { signal } = session.ctx;

          try {
            const result =
              action === "suspend" ? await box.suspend({ signal }) : await box.resume({ signal });

            return {
              state: result.observation.state,
              reference: box.reference,
              tracked: trackedSandboxInfo(box),
            };
          } catch (cause) {
            // Already there, as after a run whose record could not be saved: record it now.
            if (!(cause instanceof BeachsideError) || cause.code !== "CONFLICT") throw cause;
            const observed = await box.inspect({ signal });

            if (!reached(observed.state)) throw cause;

            reconciled = true;

            return {
              state: observed.state,
              reference: box.reference,
              tracked: trackedSandboxInfo(box),
            };
          }
        },
        `beachside.cli.${action}`,
        traceFlag(flags),
      ));
    } catch (cause) {
      if (
        cloudBacked &&
        cause instanceof BeachsideError &&
        cause.code === "CLOUD_WRITE_FAILED" &&
        cause.effect === "applied"
      ) {
        const observedState = action === "suspend" ? "suspended" : "running";

        throw new CliError(
          "STORE_WRITE_FAILED",
          `${past} ${record.name}, but could not record it: ${describeError(cause).message}`,
          `${record.provider} reports ${record.name} as ${observedState} while its record still says ${record.status}; run \`beachside ${action} ${record.name}\` again once the store is reachable to record it`,
          { sandbox: record.name, reference: record.reference },
          "partial",
        );
      }

      throw cause;
    }

    let updated: SandboxRecord = { ...record, status, reference: reference ?? record.reference };
    let gone = false;

    if (cloudBacked && !reconciled && record.cloudId) {
      if (tracked?.version) {
        await store.cache?.put(
          { record: updated, version: tracked.version, ...(ref !== updated.name && { ref }) },
          ref,
        );
      }
    } else {
      try {
        const current = await store.get("sandbox", ref);

        gone = !current || !sameSandbox(current.record, record);

        if (current && !gone) {
          updated = { ...current.record, status, reference: reference ?? current.record.reference };
          await store.update("sandbox", ref, updated, current.version);
        }
      } catch (cause) {
        throw new CliError(
          "STORE_WRITE_FAILED",
          `${past} ${record.name}, but could not record it: ${describeError(cause).message}`,
          `${record.provider} reports ${record.name} as ${state} while its record still says ${record.status}; run \`beachside ${action} ${record.name}\` again once the store is reachable to record it`,
          { sandbox: record.name, reference: updated.reference },
          "partial",
        );
      }
    }

    if (gone)
      throw new CliError(
        "CONFLICT",
        `${past} ${record.name}, but its record was removed or replaced meanwhile, so nothing was recorded`,
        undefined,
        { sandbox: record.name, reference: updated.reference },
        "partial",
      );

    session.ctx.out.success(sandboxSummary(updated), `${past} ${record.name}`);

    return 0;
  };
}

/** Env-set secrets for the record: names and how each is delivered, never values. */
function secretRecords(request: CreateRequest): NonNullable<SandboxRecord["secrets"]> {
  return [
    ...[...(request.secretEnvKeys ?? [])].map((env) => ({ env, delivery: "plain" as const })),
    ...Object.entries(request.brokered ?? {}).map(([env, value]) => ({
      env,
      delivery: "provider" as const,
      hosts: [...new Set(value.rules.map((rule) => rule.host))],
    })),
  ];
}

/** How each env-set secret reaches the sandbox: plain in env, or brokered by the provider. */
function secretLines(record: SandboxRecord): string[] {
  return (record.secrets ?? []).map(
    (item, index) =>
      `${index ? "          " : "secrets   "}${item.env} ${
        item.delivery === "provider"
          ? `brokered by ${record.provider} for ${item.hosts?.join(", ")}`
          : "plain (value in the sandbox env)"
      }`,
  );
}

/** The recorded grant: what it reaches, its variables and when it lapses. Never the token. */
function grantLines(record: SandboxRecord): string[] {
  const grant = record.grant;

  if (!grant) return [];
  const expired = Date.parse(grant.expiresAt) <= Date.now();

  return [
    `grant     ${grant.integrations.join(", ")} brokered by Beachside via ${grant.broker ?? grant.url}, ${expired ? "expired" : "expires"} ${grant.expiresAt}`,
    `          env ${grant.env.join(" ")}`,
    expired
      ? "          an expired grant cannot be renewed; recreate the sandbox for a new one"
      : `          renew with \`beachside broker grant renew ${record.name} --ttl 7d\``,
  ];
}

type RemoveResult =
  | { kind: "removed"; item: BatchItem & { retainedResources: string[] } }
  | { kind: "skipped"; item: BatchItem };

/** Why a record may not be destroyed without --force, or null when it may. */
function refusal(record: SandboxRecord): CliError | null {
  if (!record.reference)
    return new CliError(
      "UNSUPPORTED",
      `${record.name} has no reopenable reference (status ${record.status}); it cannot be destroyed from here`,
      "check the provider for it, then `beachside rm --force` to drop the record",
      { sandbox: record.name },
    );

  if (record.adopted)
    return new CliError(
      "FORBIDDEN",
      `${record.name} was adopted from a provider listing, not created by this CLI`,
      "pass --force to destroy it anyway",
      { sandbox: record.name },
    );

  if (record.reference.ownership !== "verified-created")
    return new CliError(
      "FORBIDDEN",
      `${record.name} was not created by this CLI (ownership ${record.reference.ownership})`,
      "pass --force to destroy it anyway",
      { sandbox: record.name },
    );

  return null;
}

/** Whether a stored record is this listed sandbox: same provider, verified scope and identity. */
export function storesSandbox(
  record: SandboxRecord,
  profile: ResolvedProfile,
  client: BeachsideClient<true>,
  item: SandboxListEntry,
): boolean {
  const stored = record.reference;

  if (!stored || record.provider !== profile.provider || stored.nativeId !== item.id) return false;

  if (
    item.reference?.generation !== undefined &&
    stored.generation !== undefined &&
    stored.generation !== item.reference.generation
  )
    return false;

  try {
    assertResourceScope(stored, {
      provider: client.provider,
      scope: item.reference?.scope ?? client.scope,
    });

    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "CONFLICT") return false;
    throw error;
  }
}

/** Whether two records describe the same sandbox, so a replacement under the name is left alone. */
function sameSandbox(a: SandboxRecord, b: SandboxRecord): boolean {
  if (a.id && b.id && a.id !== b.id) return false;

  if (a.cloudId && b.cloudId && a.cloudId !== b.cloudId) return false;

  if (a.createdAt !== b.createdAt || a.provider !== b.provider || a.profile !== b.profile)
    return false;

  return !a.reference || !b.reference || a.reference.nativeId === b.reference.nativeId;
}

/**
 * Drop a record after its provider effect is confirmed. A concurrent edit of the same sandbox
 * must not report failure, but a replacement created under the name since must keep its record.
 */
export async function forget(store: StateStore, target: Target): Promise<void> {
  if (target.fromFile) return;
  const key = target.ref ?? target.record.name;

  for (let attempt = 0; ; attempt++) {
    const current = await store.get("sandbox", key);

    if (!current || !sameSandbox(current.record, target.record)) return;

    try {
      await store.remove("sandbox", key, current.version);

      return;
    } catch (cause) {
      if (!(cause instanceof CliError) || cause.code !== "CONFLICT" || attempt === 2) throw cause;
    }
  }
}

/**
 * An uncertain create saved the SDK's operation reference: observe the original operation
 * (never resubmitting it) and record the sandbox when the provider confirms one.
 */
async function recoverCreate(session: Session, store: StateStore, target: Target): Promise<Target> {
  const { record } = target;

  if (target.fromFile || record.status !== "unknown" || record.reference || !record.recovery)
    return target;

  if (record.recovery.kind !== "create") return target;

  const client = await session.connect(await session.profileNamed(record.profile, record.provider));
  let value: unknown;

  try {
    value = await (await client.recover(record.recovery)).observe();
  } catch (cause) {
    if (cause instanceof BeachsideError && cause.effect !== "none") return target;
    throw cause;
  }

  if (!(value instanceof AdapterSandbox)) return target;

  const { recovery: _recovery, ...rest } = record;
  const recovered: SandboxRecord = { ...rest, status: "created", reference: value.reference };

  const { version } = await store.update(
    "sandbox",
    target.ref ?? record.name,
    recovered,
    target.version,
  );

  session.ctx.out.note(`${record.name}: recovered the uncertain create as ${value.id}`);

  return { ...target, record: recovered, version };
}

async function removeOne(
  session: Session,
  store: StateStore,
  found: Target,
  force: boolean,
  all: boolean,
  trace?: boolean,
): Promise<RemoveResult> {
  // --force must still drop a record whose recovery cannot run (for example a removed profile).
  const target = await recoverCreate(session, store, found).catch((cause: unknown) => {
    if (force) return found;
    throw cause;
  });

  const { record } = target;
  const refused = refusal(record);

  const removed = async (
    item: Extract<RemoveResult, { kind: "removed" }>["item"],
  ): Promise<RemoveResult> => {
    await noteForgetHerdr(session, record.name, record.addons ?? []);
    await revokeRecordedGrant(session, record);
    await revokeRecordedBoardToken(session, record);

    for (const addon of record.addons ?? []) {
      if (addon.name === "rex" && addon.connect)
        await unregisterRexHost(
          addon.hostname,
          addon.connect,
          session.ctx.env,
          session.ctx.signal,
          session.ctx.out,
        );
    }

    return { kind: "removed", item };
  };

  if (refused && !force) {
    // --all only touches what this CLI owns; a named sandbox that cannot be removed is an error.
    if (all)
      return {
        kind: "skipped",
        item: { name: record.name, result: "skipped", reason: refused.message },
      };
    throw refused;
  }

  if (!record.reference) {
    await forget(store, target);

    return removed({ name: record.name, result: "forgotten", retainedResources: [] });
  }

  const destroyWithClient = async () => {
    let box: SandboxHandle<true>;

    try {
      box = await session.reopen(record, undefined, { ref: target.ref, autoGuestTrace: false });
    } catch (cause) {
      if (!(cause instanceof BeachsideError) || cause.code !== "NOT_FOUND") throw cause;

      return { kind: "gone" as const };
    }

    if (record.addons?.length)
      await teardownAddons(sandboxShell(box), record.addons, session.ctx.signal);

    const destroyed = await box.destroy({ signal: session.ctx.signal });

    return { kind: "destroyed" as const, destroyed };
  };

  let outcome: Awaited<ReturnType<typeof destroyWithClient>>;

  try {
    outcome = await withSandboxTrace(session, "beachside.cli.rm", record, destroyWithClient, {
      flag: trace,
    });
  } catch (cause) {
    if (
      store instanceof CloudStateStore &&
      cause instanceof BeachsideError &&
      cause.code === "CLOUD_WRITE_FAILED" &&
      cause.effect === "applied"
    ) {
      const report = describeError(cause);
      throw new CliError(
        report.code,
        `Destroyed ${record.name} at ${record.provider}, but could not remove its record from Beachside Cloud: ${report.message}`,
        `once Beachside Cloud is reachable, run \`beachside rm --force ${record.name}\` or \`beachside archive ${record.name}\``,
        undefined,
        "partial",
        undefined,
        report.retryable,
      );
    }

    throw cause;
  }

  if (outcome.kind === "gone") {
    try {
      await forget(store, target);
    } catch (forgetCause) {
      if (store instanceof CloudStateStore) {
        const report = describeError(forgetCause);
        throw new CliError(
          report.code,
          `${record.name} is already gone at ${record.provider}, but its record could not be removed from Beachside Cloud: ${report.message}`,
          `once Beachside Cloud is reachable, run \`beachside rm --force ${record.name}\` or \`beachside archive ${record.name}\``,
          undefined,
          "partial",
          undefined,
          report.retryable,
        );
      }

      throw forgetCause;
    }

    return removed({ name: record.name, result: "gone", retainedResources: [] });
  }

  const { destroyed } = outcome;

  if (store instanceof CloudStateStore && record.cloudId) {
    await store.cache?.drop(target.ref ?? record.name);
  } else {
    try {
      await forget(store, target);
    } catch (forgetCause) {
      if (store instanceof CloudStateStore) {
        const report = describeError(forgetCause);
        throw new CliError(
          report.code,
          `Destroyed ${record.name} at ${record.provider}, but could not remove its record from Beachside Cloud: ${report.message}`,
          `once Beachside Cloud is reachable, run \`beachside rm --force ${record.name}\` or \`beachside archive ${record.name}\``,
          undefined,
          "partial",
          undefined,
          report.retryable,
        );
      }

      throw forgetCause;
    }
  }

  return removed({
    name: record.name,
    result: "destroyed",
    retainedResources: destroyed.retainedResources,
  });
}

export async function rmCommand(session: Session, flags: Flags): Promise<number> {
  const store = await session.store();
  const all = flags.bool("all");
  const force = flags.bool("force");
  const { out } = session.ctx;

  if (all === Boolean(flags.positionals.length))
    throw usage("Name sandboxes to remove, or pass --all");

  const targets: { name: string; find: () => Promise<Target> }[] = all
    ? (await listAll(store, "sandbox", (warning) => out.note(warning))).map((entry) => ({
        name: entry.record.name,
        find: async () => entry,
      }))
    : flags.positionals.map((target) => ({
        name: target,
        find: () => findTarget(session, target),
      }));

  const details: BatchDetails & { removed: (BatchItem & { retainedResources: string[] })[] } = {
    removed: [],
    skipped: [],
    failed: [],
  };

  let lastCause: unknown;

  // Keep going after a failure so every confirmed effect is reported.
  for (const target of targets) {
    try {
      const result = await removeOne(
        session,
        store,
        await target.find(),
        force,
        all,
        traceFlag(flags),
      );

      if (result.kind === "skipped") {
        details.skipped.push(result.item);
        continue;
      }

      details.removed.push(result.item);

      if (result.item.result === "gone") out.note(`${result.item.name}: already gone`);

      if (result.item.retainedResources.length)
        out.note(`${result.item.name}: retained ${result.item.retainedResources.join(", ")}`);
    } catch (cause) {
      const report = describeError(cause);
      lastCause = cause;
      details.failed.push({
        name: target.name,
        result: "failed",
        code: report.code,
        reason: report.message,
      });
    }
  }

  if (details.failed.length === 1 && targets.length === 1) throw lastCause;

  if (details.failed.length)
    throw new CliError(
      "PARTIAL",
      `Removed ${details.removed.length} of ${targets.length} sandboxes; ${details.failed.length} failed`,
      "see error.details; retry the failed names once the cause is fixed",
      undefined,
      "partial",
      details,
    );

  for (const item of details.skipped) out.note(`skipped ${item.name}: ${item.reason}`);

  out.success(
    { removed: details.removed, skipped: details.skipped },
    details.removed.map((entry) => entry.name).join("\n"),
  );

  return 0;
}

/**
 * A command for exec, sh and run. Input is read lazily: streaming providers receive it as it
 * arrives, so it has no size limit and can stay open (a tunnel or a REPL); the buffered path reads
 * it whole, up to the SDK's finite stdin limit.
 */
type CliExecInput = Omit<ExecInput, "stdin"> & { stdin?: () => AsyncIterable<Uint8Array> };

/** The SDK's limit for finite exec stdin, which the buffered path must fit. */
const finiteStdinBytes = 1_048_576;

async function execInput(
  session: Session,
  flags: Flags,
  command: ExecInput["command"],
): Promise<CliExecInput> {
  if (flags.bool("stdin") && flags.string("stdin-file"))
    throw usage("Pass either --stdin or --stdin-file");
  const stdinFile = flags.string("stdin-file");
  const stdinPath = stdinFile ? resolve(session.ctx.cwd, stdinFile) : undefined;

  // A missing --stdin-file fails before anything is created or run.
  if (stdinPath && !(await stat(stdinPath)).isFile()) throw usage(`${stdinFile} is not a file`);

  const stdin = flags.bool("stdin")
    ? session.ctx.stdin
    : stdinPath
      ? () => createReadStream(stdinPath)
      : undefined;

  const timeout = flags.string("timeout");
  const maxOutput = flags.string("max-output");
  const env = await envFlags(session, flags);

  return {
    command,
    cwd: flags.string("cwd"),
    env: Object.keys(env).length ? env : undefined,
    stdin,
    deadlineSeconds: timeout ? parseDuration(timeout, "timeout") : undefined,
    maxOutputBytes: maxOutput ? parseSize(maxOutput, "max-output") : undefined,
  };
}

function argvCommand(flags: Flags): ExecInput["command"] {
  if (!flags.rest?.length)
    throw usage("Give the command after --, e.g. beachside exec web -- ls -la");

  return { kind: "argv", argv: [...flags.rest] };
}

/** The default `--timeout`, matching the SDK's exec deadline. */
const defaultTimeoutSeconds = 300;

/** A command whose output was already written live; only its exit code remains. */
type Streamed = { streamed: true; exitCode: number };

type Executed = ExecOutput | Streamed;

async function execute(
  session: Session,
  box: SandboxHandle<true>,
  input: CliExecInput,
  flags: Flags,
): Promise<Executed> {
  // JSON keeps its one envelope, so only human output streams.
  if (!session.ctx.out.json && !flags.bool("no-stream")) {
    const streamed = await streamExec(session, box, input);

    if (streamed) return streamed;
  }

  const stdin = input.stdin ? await bufferedStdin(input.stdin) : undefined;

  try {
    return await box.exec({ ...input, stdin }, { signal: session.ctx.signal });
  } catch (cause) {
    if (
      stdin &&
      !(stdin instanceof Uint8Array) &&
      cause instanceof BeachsideError &&
      cause.code === "UNSUPPORTED" &&
      cause.effect === "none"
    )
      throw stdinCapacity();

    if (!(cause instanceof NonzeroExitError)) throw cause;

    return cause.result;
  }
}

/**
 * The command's input for the buffered exec path: bytes when it fits the SDK's finite limit, or
 * else a stream (what was read, then the rest), which the SDK sends incrementally where the
 * adapter takes process stdin.
 */
async function bufferedStdin(
  source: () => AsyncIterable<Uint8Array>,
): Promise<Uint8Array | AsyncIterable<Uint8Array>> {
  const iterator = source()[Symbol.asyncIterator]();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
    chunks.push(next.value);
    total += next.value.byteLength;

    if (total > finiteStdinBytes)
      return (async function* () {
        yield* chunks;

        for (let rest = await iterator.next(); !rest.done; rest = await iterator.next())
          yield rest.value;
      })();
  }

  return new Uint8Array(Buffer.concat(chunks));
}

/** The error for input over 1 MiB on a provider without incremental stdin. */
function stdinCapacity(): CliError {
  return new CliError(
    "CAPACITY",
    "Input over 1 MiB needs a provider that streams stdin (Daytona, E2B or Vercel)",
    "copy the input in and redirect it instead, e.g. beachside cp input.sql box:/tmp/input.sql && beachside sh box 'psql < /tmp/input.sql'",
  );
}

/** Reading the command's input failed locally, so the input is incomplete whatever the process does. */
class InputReadError extends Error {}

/** Send `source` to the process as it arrives, in writes the SDK accepts, then close stdin. */
async function feedStdin(
  running: StreamHandle,
  source: () => AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): Promise<void> {
  const iterator = source()[Symbol.asyncIterator]();

  for (;;) {
    let next: IteratorResult<Uint8Array>;

    try {
      next = await iterator.next();
    } catch (cause) {
      throw new InputReadError(cause instanceof Error ? cause.message : String(cause));
    }

    if (next.done) break;
    signal.throwIfAborted();

    for (let at = 0; at < next.value.byteLength; at += processWriteBytes)
      await running.write(next.value.subarray(at, at + processWriteBytes), { signal });
  }

  await running.closeStdin({ signal });
}

/**
 * Decide whether a failed input delivery fails the command. A process that already exited simply
 * stopped reading; otherwise the input is incomplete, so the process is stopped and the error
 * returned rather than letting it finish on truncated input.
 */
async function inputFailure(
  running: StreamHandle,
  cause: unknown,
  signal: AbortSignal,
): Promise<Error | undefined> {
  if (!(cause instanceof InputReadError)) {
    const state = await running
      .status({ signal })
      .then((status) => status.state)
      .catch(() => "unknown");

    if (state === "exited") return undefined;
  }

  await running.terminate({ signal: AbortSignal.timeout(30_000) }).catch(() => undefined);

  return cause instanceof Error ? cause : new Error(String(cause));
}

/** The largest single process write the SDK accepts. */
const processWriteBytes = 65_536;

/**
 * Write the command's output as it arrives where the provider streams bytes. Returns null when it
 * cannot (rejected before anything was sent), so the caller runs the buffered exec instead.
 * Streaming processes take no native deadline, so the CLI owns --timeout and terminates on it.
 */
async function streamExec(
  session: Session,
  box: SandboxHandle<true>,
  input: CliExecInput,
): Promise<Streamed | null> {
  const { out, signal } = session.ctx;
  const seconds = input.deadlineSeconds ?? defaultTimeoutSeconds;

  // Bytes keep the command's own encoding; text-only transports (Boat) still stream.
  const running =
    (await startStream(box, input, signal, "bytes")) ??
    (await startStream(box, input, signal, "text"));

  if (!running) return null;

  const deadline = AbortSignal.timeout(seconds * 1000);
  const stop = AbortSignal.any([signal, deadline]);

  const pumped = (async () => {
    for await (const chunk of running.output({ signal: stop })) {
      out.streams[chunk.stream]("bytes" in chunk ? chunk.bytes : chunk.text);
      await out.streams.ready?.(chunk.stream);
    }
  })().then(
    () => undefined,
    (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  );

  // Input flows while output streams, and the command may exit before its input ends.
  const feeding = new AbortController();
  let exited = false;
  let failing: Promise<Error | undefined> | undefined;

  if (input.stdin)
    void feedStdin(running, input.stdin, AbortSignal.any([stop, feeding.signal])).catch(
      (cause: unknown) => {
        if (exited || stop.aborted) return;
        failing = inputFailure(running, cause, stop);
      },
    );

  try {
    const exit = await running.wait({ signal: stop }).finally(() => {
      exited = true;
      feeding.abort();
    });

    await drained(running, pumped, exit, out);
    const failed = await failing;

    if (failed)
      throw new CliError(
        "STDIN_FAILED",
        `Sending stdin failed: ${failed.message}; the command was stopped`,
        "the command did not receive all of its input; fix the cause and run it again",
        undefined,
        "unknown",
      );

    return { streamed: true, exitCode: exit.exitCode };
  } catch (cause) {
    if (!stop.aborted) throw cause;

    const stopped = await running
      .terminate({ signal: AbortSignal.timeout(30_000) })
      .then(() => "termination was requested")
      .catch(() => "termination was not acknowledged, so it may still be running");

    if (signal.aborted) {
      out.note(`beachside: interrupted; ${stopped}`);
      throw cause;
    }

    throw new CliError(
      "TIMEOUT",
      `The command ran past --timeout ${seconds}s; ${stopped}`,
      "raise --timeout for longer commands",
      undefined,
      "unknown",
    );
  } finally {
    // The command's own outcome is already decided; a refused detach must not replace it.
    await running.detach().catch(() => undefined);
  }
}

type StreamHandle = ProcessHandle<"bytes"> | ProcessHandle<"text">;

/** Start a streaming process, or return null when the provider rejects it before dispatch. */
async function startStream(
  box: SandboxHandle<true>,
  input: CliExecInput,
  signal: AbortSignal,
  format: "bytes" | "text",
): Promise<StreamHandle | null> {
  const request = {
    command: input.command,
    cwd: input.cwd,
    env: input.env,
    ...(input.trace !== undefined && { trace: input.trace }),
    stdin: input.stdin ? ("pipe" as const) : ("closed" as const),
  };

  try {
    return format === "bytes"
      ? await box.processes.start<"bytes">(
          { ...request, output: { mode: "stream", format: "bytes" } },
          { signal },
        )
      : await box.processes.start<"text">(
          { ...request, output: { mode: "stream", format: "text" } },
          { signal },
        );
  } catch (cause) {
    if (cause instanceof BeachsideError && cause.code === "UNSUPPORTED" && cause.effect === "none")
      return null;
    throw cause;
  }
}

/** Let output that arrived before the exit finish printing, without waiting forever on it. */
async function drained(
  running: StreamHandle,
  pumped: Promise<Error | undefined>,
  exit: ProcessExit,
  out: Output,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), 5_000);
  });

  const failure = await Promise.race([pumped, late]);
  clearTimeout(timer);

  if (failure === "late" || failure || !(await running.wait()).outputComplete)
    out.note(
      `beachside: the command exited ${exit.exitCode} but its output may be incomplete${
        failure instanceof Error ? `: ${failure.message}` : ""
      }`,
    );
}

function execSummary(result: ExecOutput): ExecSummary {
  return {
    exitCode: result.exitCode,
    stdout: result.stdoutText({ full: true }),
    stderr: result.stderrText({ full: true }),
    truncated: result.truncated,
  };
}

/** Human mode prints the command's own output; JSON mode carries it in the one envelope. */
function printStreams(out: Output, result: Executed): void {
  if (out.json || "streamed" in result) return;

  if (result.stdout.byteLength) out.streams.stdout(result.stdout);

  if (result.stderr.byteLength) out.streams.stderr(result.stderr);

  if (result.truncated)
    out.note("beachside: output was truncated; raise --max-output to capture more");
}

type RunSandbox = { name: string; id: string | null; kept: boolean };

/** Print a finished command and return its exit code; a missing exit status is never success. */
function finishExec(out: Output, result: Executed, sandbox?: RunSandbox): number {
  printStreams(out, result);

  if ("streamed" in result) return result.exitCode;

  if (result.exitCode === null)
    throw new CliError(
      "OUTCOME_UNKNOWN",
      "The command ran but the provider reported no exit status",
      "the captured output is in error.known.exec",
      { exec: execSummary(result) },
    );

  if (out.json) out.success({ ...execSummary(result), sandbox }, "");

  return result.exitCode;
}

export async function execCommand(session: Session, flags: Flags): Promise<number> {
  const trace = traceFlag(flags);
  const target = await findTarget(session, onePositional(flags, "sandbox"), { cached: true });
  const input = await execInput(session, flags, argvCommand(flags));

  if (trace === false) {
    input.trace = false;

    return finishExec(
      session.ctx.out,
      await onSandbox(session, target, (box) => execute(session, box, input, flags)),
    );
  }

  const profile = await session
    .profileNamed(target.record.profile, target.record.provider)
    .catch(() => undefined);

  if (await shouldTrace(session, trace, profile)) {
    const explicit = await isExplicitTrace(session, trace, profile);

    if (explicit) input.trace = true;

    const executed = await withCliTrace(
      session,
      "beachside.cli.exec",
      {
        ...(target.record.cloudId && { sandboxId: target.record.cloudId }),
        explicit,
      },
      () => onSandbox(session, target, (box) => execute(session, box, input, flags)),
    );

    return finishExec(session.ctx.out, executed);
  }

  return finishExec(
    session.ctx.out,
    await onSandbox(
      session,
      target,
      (box) => execute(session, box, input, flags),
      undefined,
      undefined,
      undefined,
      { autoGuestTrace: false },
    ),
  );
}

type ShScript = { target: string; script: string };

function shScript(flags: Flags): ShScript {
  const [target, inline] = flags.positionals;

  if (flags.rest && flags.positionals.length === 1 && flags.rest.length === 1)
    return { target: target!, script: flags.rest[0]! };

  if (!flags.rest && flags.positionals.length === 2) return { target: target!, script: inline! };

  throw usage(
    "Usage: beachside sh <sandbox> '<script>' (or put the script after --, as one argument, or pass - to read it from stdin)",
  );
}

/** The most `sh <sandbox> -` reads from stdin as the script. */
const MAX_STDIN_SCRIPT_BYTES = 1024 * 1024;

/** `sh <sandbox> -`: the script is this process's stdin, read whole before anything runs. */
async function stdinScript(session: Session, flags: Flags): Promise<string> {
  if (flags.bool("stdin") || flags.string("stdin-file"))
    throw usage(
      "sh <sandbox> - reads the script from stdin, so it cannot also pass --stdin or --stdin-file",
    );

  const chunks: Uint8Array[] = [];
  let size = 0;

  for await (const chunk of session.ctx.stdin()) {
    size += chunk.byteLength;

    if (size > MAX_STDIN_SCRIPT_BYTES)
      throw usage(
        "The script on stdin is over 1 MiB",
        "copy it into the sandbox with `beachside cp` and run it",
      );
    chunks.push(chunk);
  }

  const script = Buffer.concat(chunks).toString("utf8");

  if (!script.trim()) throw usage("sh <sandbox> - got an empty script on stdin");

  return script;
}

export async function shCommand(session: Session, flags: Flags): Promise<number> {
  const trace = traceFlag(flags);
  const parsed = shScript(flags);
  const target = parsed.target;
  const script = parsed.script === "-" ? await stdinScript(session, flags) : parsed.script;
  const found = await findTarget(session, target, { cached: true });
  const input = await execInput(session, flags, { kind: "shell", script });

  if (trace === false) {
    input.trace = false;

    return finishExec(
      session.ctx.out,
      await onSandbox(session, found, (box) => execute(session, box, input, flags)),
    );
  }

  const profile = await session
    .profileNamed(found.record.profile, found.record.provider)
    .catch(() => undefined);

  if (await shouldTrace(session, trace, profile)) {
    const explicit = await isExplicitTrace(session, trace, profile);

    if (explicit) input.trace = true;

    const executed = await withCliTrace(
      session,
      "beachside.cli.sh",
      {
        ...(found.record.cloudId && { sandboxId: found.record.cloudId }),
        explicit,
      },
      () => onSandbox(session, found, (box) => execute(session, box, input, flags)),
    );

    return finishExec(session.ctx.out, executed);
  }

  return finishExec(
    session.ctx.out,
    await onSandbox(
      session,
      found,
      (box) => execute(session, box, input, flags),
      undefined,
      undefined,
      undefined,
      { autoGuestTrace: false },
    ),
  );
}

export async function runCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals.length)
    throw usage("run takes no positional arguments; put the command after --");
  const command = argvCommand(flags);
  // run's --env and --env-file apply to its one command, which works on every provider.
  const request = createRequest(flags);
  const setup = await prepareSetup(session, request, flags.string("network"));
  const input = await execInput(session, flags, command);
  const keep = flags.bool("keep");
  const pushPath = flags.string("push");

  if (!pushPath && (flags.strings("exclude").length || flags.bool("include-ignored")))
    throw usage("--exclude and --include-ignored need --push");
  // Local files are read before anything is created, so a bad path costs nothing.
  const tree = pushPath ? await pushTree(session, flags, pushPath) : undefined;

  request.ifNotExists = false;
  // Capture the caller's trace flag before prepareCaching/createCached may defer it on a cache build.
  const runTraceFlag = request.trace;

  const caching = await prepareCaching(session, request, setup);
  const runProfile = caching?.profile ?? (await session.profile().catch(() => undefined));
  const traceRun = await shouldTrace(session, runTraceFlag, runProfile);

  const explicitRunTrace = traceRun
    ? await isExplicitTrace(session, runTraceFlag, runProfile)
    : false;

  const store = await session.store();
  const { out, signal } = session.ctx;
  let created!: Created;
  let result: Executed | undefined;
  let failure: unknown;
  let destroyFailure: unknown;

  const runBody = async () => {
    created = await createCached(session, request, caching, { reopenUnrecorded: !keep });

    // An unrecorded sandbox still runs nothing and is still destroyed below.
    if (created.unrecorded) failure = unrecordedError(created);
    else
      try {
        if (tree)
          out.status.report("working", `beachside run: pushing files to ${created.record.name}`);

        const pushed = tree
          ? await upload(
              created.box,
              created.record.name,
              tree,
              defaultPushDir,
              null,
              signal,
              meter(
                out.status,
                `beachside run: pushing files to ${created.record.name}`,
                archiveEstimate(tree),
              ),
            )
          : undefined;

        if (pushed) out.note(`pushed ${pushed.files} file(s) to ${pushed.path}`);

        // Setup runs after the push, in the pushed folder, so `npm ci` finds the lockfile.
        const setupFailure = await setUp(
          session,
          created,
          setup,
          // run always removes its sandbox below unless --keep, so setup never removes it here.
          { ...request, rmOnFailure: false },
          pushed?.path,
          caching,
        );

        if (setupFailure)
          throw keep ? setupFailure : setupFailed(setupFailure.message, created.record.name, false);

        const execInputWithTrace: CliExecInput =
          runTraceFlag === false
            ? { ...input, trace: false }
            : explicitRunTrace
              ? { ...input, trace: true }
              : input;

        out.status.report("working", `beachside run: running in ${created.record.name}`);
        // The command runs in the pushed folder unless --cwd says otherwise.
        result = await execute(
          session,
          created.box,
          pushed && !execInputWithTrace.cwd
            ? { ...execInputWithTrace, cwd: pushed.path }
            : execInputWithTrace,
          flags,
        );
      } catch (cause) {
        failure = cause;
      }

    if (!keep) {
      out.status.report("working", `beachside run: destroying ${created.record.name}`);

      try {
        // A fresh signal: cleanup must still run after an interrupt aborted the command.
        await created.box.destroy();
      } catch (cause) {
        destroyFailure = cause;
        throw cause;
      }
    }

    if (failure) throw failure;
  };

  try {
    if (traceRun) {
      await withCliTrace(session, "beachside.cli.run", { explicit: explicitRunTrace }, runBody);
    } else {
      await runBody();
    }
  } catch (cause) {
    // Only swallow the sentinels rethrown from `runBody` so cleanup and reporting keep their exact order.
    if (cause !== failure && cause !== destroyFailure) throw cause;
  }

  const sandbox = (kept: boolean): RunSandbox => ({
    name: created.record.name,
    id: created.record.reference?.nativeId ?? null,
    kept,
  });

  if (keep) {
    out.note(`kept sandbox ${created.record.name}`);

    if (failure) throw failure;

    return finishExec(out, result!, sandbox(true));
  }

  try {
    if (destroyFailure) throw destroyFailure;

    if (store instanceof CloudStateStore && created.record.cloudId) {
      await store.cache?.drop(created.ref ?? created.record.name);
    } else if (store instanceof CloudStateStore && created.unrecorded) {
      await store.remove("sandbox", created.record.name).catch(() => undefined);
      await store.cache?.drop(created.ref ?? created.record.name).catch(() => undefined);
    } else {
      await store.remove("sandbox", created.record.name);
    }

    await revokeRecordedGrant(session, created.record);
    await revokeRecordedBoardToken(session, created.record);
  } catch (cause) {
    const report = describeError(cause);

    if (result) printStreams(out, result);

    // One document: the command's result travels inside the cleanup error.
    throw new CliError(
      "CLEANUP_FAILED",
      `Cleanup of ${created.record.name} failed: ${report.message}${
        failure ? `; the command also failed: ${describeError(failure).message}` : ""
      }`,
      `remove it with \`beachside rm ${created.record.name}\``,
      {
        sandbox: created.record.name,
        reference: created.record.reference,
        exec: result && !("streamed" in result) ? execSummary(result) : undefined,
      },
      "partial",
    );
  }

  if (failure && signal.aborted)
    // The interrupt only stopped local waiting; cleanup is confirmed, so say so instead of
    // passing on the SDK's "outcome unknown" wait error.
    throw new CliError(
      "INTERRUPTED",
      `Interrupted; sandbox ${created.record.name} was destroyed`,
      "the command may have partly run before the sandbox was destroyed",
      { sandbox: created.record.name, reference: created.record.reference },
      "partial",
    );

  if (failure) {
    if (failure instanceof CliError && failure.code === "STORE_WRITE_FAILED")
      throw new CliError(
        "STORE_WRITE_FAILED",
        `${failure.message}; the sandbox was destroyed, so nothing was run`,
      );
    throw failure;
  }

  return finishExec(out, result!, sandbox(false));
}

const RemotePath = /^([a-z0-9][a-z0-9-]{0,62}):(\/.*)$/;

function remote(spec: string): { target: string; path: string } | null {
  const match = RemotePath.exec(spec);

  return match ? { target: match[1]!, path: match[2]! } : null;
}

/** A sandbox path for a directory copy, normalized; the root itself cannot be copied. */
function remotePath(path: string): string {
  const normalized = posix.normalize(path).replace(/(.)\/+$/, "$1");

  if (normalized === "/") throw usage("Copy a directory below /, not / itself");

  return normalized;
}

export async function cpCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals.length !== 2)
    throw usage("Usage: beachside cp [-r] <src> <dst> (one side is <sandbox>:/path)");
  const recursive = flags.bool("recursive");
  const noClobber = flags.bool("no-clobber");
  const excludes = new Excludes(flags.strings("exclude"));

  if (flags.strings("exclude").length && !recursive) throw usage("--exclude needs -r");
  const [source, destination] = [flags.positionals[0]!, flags.positionals[1]!];
  const from = remote(source);
  const to = remote(destination);
  const { out, signal } = session.ctx;

  if (Boolean(from) === Boolean(to)) throw usage("Exactly one side of cp must be <sandbox>:/path");

  if (to) {
    const local = resolve(session.ctx.cwd, source);

    if ((await stat(local)).isDirectory()) {
      if (!recursive) throw usage(`${source} is a directory; pass -r to copy it`);

      if (noClobber)
        throw usage("--no-clobber is not available when copying a directory into a sandbox");
      const tree = await localTree(local, excludes, false, (text) => out.note(text));
      const target = await findTarget(session, to.target, { cached: true });
      const { record } = target;
      const dest = shellQuote(remotePath(to.path));

      const result = await onSandbox(
        session,
        target,
        (box) =>
          upload(
            box,
            record.name,
            tree,
            dest,
            basename(local),
            signal,
            meter(out.status, `beachside cp: copying to ${record.name}`, archiveEstimate(tree)),
          ),
        "beachside.cli.cp",
        traceFlag(flags),
      );

      out.success({ sandbox: record.name, ...result }, "");

      return 0;
    }

    const { size } = await stat(local);
    const target = await findTarget(session, to.target, { cached: true });
    const { record } = target;

    const bytes = await onSandbox(
      session,
      target,
      (box) =>
        uploadFile(
          box,
          record.name,
          local,
          size,
          to.path,
          !noClobber,
          signal,
          meter(out.status, `beachside cp: copying to ${record.name}`, size),
        ),
      "beachside.cli.cp",
      traceFlag(flags),
    );

    out.success({ sandbox: record.name, path: to.path, bytes }, "");

    return 0;
  }

  if (recursive) {
    const path = remotePath(from!.path);
    let local = resolve(session.ctx.cwd, destination);

    if ((await stat(local).catch(() => null))?.isDirectory())
      local = join(local, posix.basename(path));
    const target = await findTarget(session, from!.target, { cached: true });
    const { record } = target;

    const result = await onSandbox(
      session,
      target,
      (box) => download(box, record.name, path, local, excludes, noClobber, signal),
      "beachside.cli.cp",
      traceFlag(flags),
    );

    if (result.skipped.length)
      out.note(
        `beachside: skipped ${result.skipped.length} special file(s) such as devices or fifos`,
      );
    out.success(
      {
        sandbox: record.name,
        path: result.path,
        files: result.files,
        directories: result.directories,
        symlinks: result.symlinks,
        bytes: result.bytes,
      },
      "",
    );

    return 0;
  }

  const target = await findTarget(session, from!.target, { cached: true });
  const { record } = target;
  let local = resolve(session.ctx.cwd, destination);

  try {
    if ((await stat(local)).isDirectory()) local = join(local, basename(from!.path));
  } catch {
    // A missing destination is the file to create.
  }

  // Check before transferring anything; the exclusive create below still guards a race.
  if (noClobber && (await stat(local).catch(() => null)))
    throw new CliError("CONFLICT", `${local} already exists`, "drop --no-clobber to overwrite it");

  const bytes = await onSandbox(
    session,
    target,
    (box) => saveLocalFile(fileChunks(box, record.name, from!.path, signal), local, noClobber),
    "beachside.cli.cp",
    traceFlag(flags),
  );

  out.success({ sandbox: record.name, path: local, bytes }, "");

  return 0;
}

/** The local tree for `push` and `run --push`, read before anything is created. */
async function pushTree(session: Session, flags: Flags, path: string): Promise<LocalTree> {
  const local = resolve(session.ctx.cwd, path);

  if (!(await stat(local)).isDirectory()) throw usage(`${path} is not a directory`);

  return localTree(
    local,
    new Excludes(flags.strings("exclude")),
    !flags.bool("include-ignored"),
    (text) => session.ctx.out.note(text),
  );
}

export async function pushCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals.length < 1 || flags.positionals.length > 2)
    throw usage("Usage: beachside push <sandbox>[:/dir] [path]");
  const [target, path = "."] = [flags.positionals[0]!, flags.positionals[1]];
  const location = remote(target);
  const tree = await pushTree(session, flags, path);
  const found = await findTarget(session, location?.target ?? target, { cached: true });
  const { record } = found;

  const result = await onSandbox(
    session,
    found,
    (box) =>
      upload(
        box,
        record.name,
        tree,
        location ? shellQuote(remotePath(location.path)) : defaultPushDir,
        null,
        session.ctx.signal,
        meter(
          session.ctx.out.status,
          `beachside push: pushing to ${record.name}`,
          archiveEstimate(tree),
        ),
      ),
    "beachside.cli.push",
    traceFlag(flags),
  );

  session.ctx.out.success({ sandbox: record.name, ...result }, result.path);

  return 0;
}

export async function catCommand(session: Session, flags: Flags): Promise<number> {
  const location = remote(onePositional(flags, "<sandbox>:/path"));

  if (!location) throw usage("Usage: beachside cat <sandbox>:/path");
  const target = await findTarget(session, location.target, { cached: true });
  const { out, signal } = session.ctx;

  const bytes = await onSandbox(
    session,
    target,
    async (box) => {
      const chunks = fileChunks(box, target.record.name, location.path, signal);

      if (!out.json) {
        for await (const chunk of chunks) {
          out.streams.stdout(chunk);
          await out.streams.ready?.("stdout");
        }

        return null;
      }

      const parts: Uint8Array[] = [];

      for await (const chunk of chunks) parts.push(chunk);

      return new Uint8Array(Buffer.concat(parts));
    },
    "beachside.cli.cat",
    traceFlag(flags),
    true,
  );

  if (!bytes) return 0;

  let text: string | null = null;

  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Binary content is returned as base64.
  }

  out.success(
    text === null
      ? {
          path: location.path,
          bytes: bytes.byteLength,
          base64: Buffer.from(bytes).toString("base64"),
        }
      : { path: location.path, bytes: bytes.byteLength, text },
    "",
  );

  return 0;
}

/** What `doctor` learned by asking the provider for one page of its sandbox listing. */
export type CredentialCheck =
  | { status: "ok" }
  | { status: "rejected"; code: string; reason: string }
  | { status: "unchecked"; reason: string }
  | { status: "error"; code: string; reason: string };

/** A cheap read that proves the provider accepts the credentials, without creating anything. */
export async function checkCredentials(client: BeachsideClient<true>): Promise<CredentialCheck> {
  try {
    await client.sandboxes.list({ limit: 1 });

    return { status: "ok" };
  } catch (cause) {
    const report = describeError(cause);

    if (report.code === "UNAUTHENTICATED" || report.code === "FORBIDDEN")
      return { status: "rejected", code: report.code, reason: report.message };

    if (report.code === "UNSUPPORTED")
      return { status: "unchecked", reason: "this provider has no sandbox listing to check with" };

    return { status: "error", code: report.code, reason: report.message };
  }
}

export async function doctorCommand(session: Session): Promise<number> {
  const { env, cwd } = session.ctx;
  const loaded = await session.config();
  const profile: ResolvedProfile = await session.profile();
  const setup = await adapterSetup(profile, cwd, env);
  const client = await session.connect(profile);
  const credentials = await checkCredentials(client);

  if (credentials.status === "rejected")
    throw credentialsRejected(
      profile,
      setup,
      credentials.code === "FORBIDDEN" ? "FORBIDDEN" : "UNAUTHENTICATED",
      credentials.reason,
    );

  const capabilities = await client.capabilities();
  let plan: Awaited<ReturnType<typeof client.sandboxes.checkCreate>>;

  try {
    plan = await client.sandboxes.checkCreate();
  } catch (cause) {
    // A profile without a default image cannot plan an argument-free create.
    plan = { status: "unavailable", reason: describeError(cause).message };
  }

  const store = await session.store();
  const count = (await listAll(store, "sandbox")).length;
  const docs = setup?.docs ?? null;
  const traces = await resolveTraceStatus(session, { profile, probe: !session.ctx.flags.offline });

  session.ctx.out.success(
    {
      config: { path: loaded.path, exists: loaded.exists },
      profile: profile.name,
      provider: profile.provider,
      connected: true,
      credentials,
      create: plan,
      sandboxesInStore: count,
      traces,
      capabilities,
      docs,
    },
    [
      `config       ${loaded.path}${loaded.exists ? "" : " (not found, using defaults)"}`,
      `profile      ${profile.name} (${profile.provider})`,
      "connect      ok",
      `credentials  ${credentials.status === "ok" ? "accepted" : `${credentials.status}: ${credentials.reason}`}`,
      `create       ${plan.status}${plan.status === "supported" ? "" : `: ${plan.reason}`}`,
      `store        ${count} sandbox record(s)`,
      formatTraceStatus(traces, "doctor"),
      ...(docs && plan.status !== "supported" ? [`docs         ${docs}`] : []),
    ].join("\n"),
  );

  // doctor itself succeeded; whether create would work is reported in its data.
  return 0;
}

/** Settings a profile for this provider supplies, so `providers` does not ask for their variables. */
function profileKeys(loaded: LoadedConfig, provider: string, env: Env): Set<string> {
  return new Set(
    Object.values(loaded.value.profiles ?? {})
      .filter((profile) => profile.provider === provider)
      .flatMap((profile) =>
        [
          ...Object.entries(profile.config ?? {}),
          ...Object.entries(profile.credentials ?? {}),
        ].flatMap(([key, value]) => (valueAvailable(value, env) ? [key] : [])),
      ),
  );
}

export async function providersCommand(session: Session): Promise<number> {
  const { env, cwd } = session.ctx;
  const loaded = await session.config();

  const rows = await Promise.all(
    providers.map(async (provider) => {
      const location = officialLocation(provider, loaded, env);

      const resolved = await resolveAdapterModule(
        { ...location, provider: provider.id, config: {}, credentials: {} },
        cwd,
        env,
      );

      let installed = resolved !== provider.module;

      if (!installed)
        try {
          import.meta.resolve(provider.module);
          installed = true;
        } catch {
          installed = false;
        }

      // The adapter declares its variables, so they are known once it is installed.
      const setup = installed ? await adapterSetup(location, cwd, env) : null;

      // A profile that sets a value itself doesn't need the environment variable.
      const needs = setup
        ? missingSettings(setup, env, profileKeys(loaded, provider.id, env)).map((item) => ({
            env: item.label,
            description: item.description,
            url: item.url,
            choices: item.choices,
          }))
        : null;

      return {
        id: provider.id,
        module: provider.module,
        experimental: provider.experimental,
        note: provider.note ?? null,
        installed,
        /** False when the adapter is not installed, fails to load or declares no setup. */
        known: setup !== null,
        missingEnv: needs?.map((item) => item.env) ?? [],
        needs: needs ?? [],
        docs: setup?.docs ?? null,
        profiles: Object.entries(loaded.value.profiles ?? {})
          .filter(([, profile]) => profile.provider === provider.id)
          .map(([name]) => name),
      };
    }),
  );

  const width = Math.max(...rows.map((row) => row.id.length));

  session.ctx.out.success(
    { providers: rows },
    rows
      .map((row) => {
        const mark = statusMark(row);

        return [
          `${row.id.padEnd(width)}  `,
          !row.installed
            ? `not installed  run \`beachside adapter add ${row.id}\``
            : !row.known
              ? `installed      settings unknown: the adapter failed to load or declares no setup; reinstall with \`beachside adapter add ${row.id}\``
              : row.needs.length
                ? `installed      needs ${row.needs.map((need) => need.env).join(", ")}`
                : "installed      credentials set",
          row.profiles.length ? `  profiles: ${row.profiles.join(", ")}` : "",
          mark ? `  (${mark})` : "",
          ...row.needs.flatMap((need) =>
            need.url ? [`\n${" ".repeat(width + 2)}${need.env}: ${need.url}`] : [],
          ),
          ...row.needs.flatMap((need) =>
            need.choices.length
              ? [`\n${" ".repeat(width + 2)}${need.env}: one of ${need.choices.join(", ")}`]
              : [],
          ),
        ].join("");
      })
      .join("\n"),
  );

  return 0;
}
