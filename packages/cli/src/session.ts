import type { BeachsideClient, ConnectOptions, SandboxHandle } from "beachside";
import {
  BuiltInTracer,
  OperationSummaryBatcher,
  cloudReportingDisabledReason,
  isOperationSummariesEnabled,
  parseTraceEnvValue,
  resolveTraceEndpoints,
  type StateClient,
} from "beachside/reporting";
import manifest from "../package.json" with { type: "json" };
import { loadConfig, maxSandboxes, stateDir, type Env, type LoadedConfig } from "./config";
import { cloudStateTarget } from "./cloud-auth";
import { cloudStateClient, requireCloudStateClient } from "./cloud-state";
import { CloudStateStore } from "./cloud-store";
import { loadOrgConfig, readCachedOrgConfigState, type OrgConfigState } from "./org-config";
import { CliError, registerSecret, type Output } from "./output";
import { RecordCache } from "./record-cache";
import {
  connect,
  descriptor,
  layeredProfiles,
  resolveProfile,
  type ResolvedProfile,
} from "./providers";
import { SecretReader } from "./secrets";
import { FsStateStore, type SandboxRecord, type StateStore } from "./store";

export type GlobalFlags = {
  json: boolean;
  profile?: string;
  provider?: string;
  config?: string;
  stateDir?: string;
  offline?: boolean;
};

export type Context = {
  env: Env;
  cwd: string;
  out: Output;
  flags: GlobalFlags;
  signal: AbortSignal;
  /** The CLI's own stdin, read as it arrives. */
  stdin: () => AsyncIterable<Uint8Array>;
  /** Whether stdin and stderr are both terminals, so a person may be there to answer questions. */
  terminal?: boolean;
  stdinTerminal?: boolean;
  /** The command creates beachside.json, so a --config path that doesn't exist yet is fine. */
  createsConfig?: boolean;
};

/** Lazily loaded configuration, store and provider connections for one invocation. */
export class Session {
  readonly usedProviders = new Set<string>();
  private loaded?: LoadedConfig;
  private opened: BeachsideClient<true>[] = [];
  private readonly secrets: SecretReader;
  private stateStore?: Promise<StateStore>;
  private resolvedCloudClient?: Promise<StateClient | null>;
  private processTracer?: BuiltInTracer;
  private processSummaryBatcher?: OperationSummaryBatcher;
  private orgConfigState?: Promise<OrgConfigState>;
  private resolvedOrgTraceDefault?: boolean;
  private traceTokensSeen = 0;
  private traceMintFailures = 0;
  private readonly noted = new Set<string>();

  constructor(readonly ctx: Context) {
    this.secrets = new SecretReader(ctx.env, ctx.signal);
  }

  /** Print a one-line notice at most once per invocation (e.g. local override of an org entry). */
  noteOnce(key: string, message: string): void {
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.ctx.out.note(message);
  }

  /** Number of trace ingest tokens registered during this invocation. */
  get traceTokenCount(): number {
    return this.traceTokensSeen;
  }

  /** Number of SDK trace token mint failures reported during this invocation. */
  get traceMintFailureCount(): number {
    return this.traceMintFailures;
  }

  /** Register a minted trace ingest token for redaction and attach it to the active CLI trace. */
  noteTraceToken(token: string): void {
    registerSecret(token);
    this.processTracer?.setToken(token);
    this.traceTokensSeen++;
  }

  /** Process-level `BuiltInTracer` shared across CLI root spans and all SDK clients in this invocation. */
  tracer(tracesUrl: string): BuiltInTracer {
    this.processTracer ??= new BuiltInTracer({
      url: tracesUrl,
      serviceName: "beachside-cli",
      requireParentSpan: true,
      resolveToken: async () => {
        if (this.traceMintFailures > 0) return undefined;

        const client = await this.cloudClient().catch(() => null);

        if (!client) return undefined;

        const minted = await client
          .mintTraceToken(
            { ttlSeconds: 3600 },
            { signal: this.ctx.signal, quiet: true, retry: { attempts: 1 } },
          )
          .catch(() => null);

        if (!minted) return undefined;

        registerSecret(minted.token);

        return { token: minted.token, expiresAt: minted.expiresAt };
      },
    });

    return this.processTracer;
  }

  /** Process-level `OperationSummaryBatcher` shared across all SDK clients in this CLI invocation. */
  summaryBatcher(client: StateClient): OperationSummaryBatcher {
    this.processSummaryBatcher ??= new OperationSummaryBatcher({
      client: { kind: "cli", version: manifest.version },
      send: async (operations, opts) => {
        await client.postOperations(operations, opts);
      },
    });

    return this.processSummaryBatcher;
  }

  /** Stamp `beachside.sandbox.id` onto active/queued spans on this session's shared tracer. */
  noteTraceSandboxId(sandboxId: string | undefined): void {
    if (!sandboxId) return;

    this.processTracer?.stampSandboxId(sandboxId);
  }

  /** Resolved Beachside Cloud `StateClient` for this invocation, cached once resolved. */
  cloudClient(): Promise<StateClient | null> {
    this.resolvedCloudClient ??= cloudStateClient(this).catch((cause: unknown) => {
      this.resolvedCloudClient = undefined;
      throw cause;
    });

    return this.resolvedCloudClient;
  }

  /** Org config loaded once per invocation (from cache, Beachside Cloud, or `--offline` pull). */
  async orgConfig(): Promise<OrgConfigState> {
    this.orgConfigState ??= loadOrgConfig(this).then((state) => {
      if (state.status === "loaded") {
        this.resolvedOrgTraceDefault = state.bundle.settings.body.trace !== false;
      }

      return state;
    });

    return this.orgConfigState;
  }

  async config(): Promise<LoadedConfig> {
    this.loaded ??= await loadConfig(this.ctx.flags.config, this.ctx.env, this.ctx.createsConfig);

    return this.loaded;
  }

  /**
   * The active state store:
   * - `--state-dir` or `"state": { "kind": "fs" }` forces local `FsStateStore`.
   * - `"state": { "kind": "cloud" }` requires Beachside Cloud and returns `CloudStateStore`.
   * - Otherwise, signed-in invocations with an active org use `CloudStateStore`; signed-out
   *   invocations use local `FsStateStore`.
   */
  async store(): Promise<StateStore> {
    this.stateStore ??= this.openStore();

    return this.stateStore;
  }

  private async openStore(): Promise<StateStore> {
    const { flags, env, cwd } = this.ctx;
    const loaded = await this.config();

    if (flags.stateDir || env.BEACHSIDE_STATE_DIR || loaded.value.state?.kind === "fs")
      return new FsStateStore(stateDir(flags.stateDir, loaded, env, cwd));

    if (loaded.value.state?.kind === "cloud")
      return new CloudStateStore(await requireCloudStateClient(this), await this.recordCache());

    const client = await this.cloudClient();

    return client
      ? new CloudStateStore(client, await this.recordCache())
      : new FsStateStore(stateDir(undefined, loaded, env, cwd));
  }

  /** The local copy of the current org's Beachside Cloud sandbox records, when signed in. */
  async recordCache(): Promise<RecordCache | undefined> {
    const cloud = await cloudStateTarget(this);

    return cloud ? new RecordCache(this.ctx.env, cloud.url, cloud.org) : undefined;
  }

  /** Effective sandbox cap: `min(org, local)` when both are set, never raising the org cap locally. */
  async limit(): Promise<number | null> {
    const localLimit = maxSandboxes(await this.config(), this.ctx.env);
    const org = await this.orgConfig();

    const orgLimit =
      org.status === "loaded" ? (org.bundle.settings.body.maxSandboxes ?? null) : null;

    if (orgLimit !== null && localLimit !== null) return Math.min(orgLimit, localLimit);

    return orgLimit ?? localLimit;
  }

  /** The profile selected by flags, environment, local default, or org default. */
  async profile(): Promise<ResolvedProfile> {
    const loaded = await this.config();
    const { flags, env, cwd } = this.ctx;
    const onShadow = (key: string, message: string) => this.noteOnce(key, message);
    const localProfiles = loaded.value.profiles ?? {};
    const requested = flags.profile ?? env.BEACHSIDE_PROFILE?.trim();

    const localHit =
      flags.provider !== undefined ||
      (requested !== undefined && Object.hasOwn(localProfiles, requested)) ||
      (requested === undefined &&
        loaded.value.default !== undefined &&
        Object.hasOwn(localProfiles, loaded.value.default));

    // When a local profile already answers the request, check only the on-disk cache (no network)
    // so Cloud opt-outs and outages never stall local commands.
    const org = localHit ? await readCachedOrgConfigState(this) : await this.orgConfig();

    return resolveProfile(flags, loaded, env, cwd, org, onShadow);
  }

  /**
   * The profile for an existing record, supporting cross-machine state:
   * 1. Explicit `--profile` or `--provider` flag (checking provider compatibility when known).
   * 2. Layered (local or org) profile with the recorded name.
   * 3. If `provider` is known: a unique layered profile using that provider, else an official
   *    env-only provider fallback; multiple matching profiles ask for `--profile`.
   */
  async profileNamed(name: string, provider?: string): Promise<ResolvedProfile> {
    const { flags, env, cwd } = this.ctx;

    if (flags.profile !== undefined || flags.provider !== undefined) {
      const chosen = await this.profile();

      if (provider && descriptor(provider) && chosen.provider !== provider)
        throw new CliError(
          "USAGE",
          `Profile ${chosen.name} uses provider ${chosen.provider}, not ${provider}`,
          `pass a profile for ${provider}, or drop --profile/--provider`,
        );

      return chosen;
    }

    const loaded = await this.config();
    const onShadow = (key: string, message: string) => this.noteOnce(key, message);
    const localProfiles = loaded.value.profiles ?? {};

    if (Object.hasOwn(localProfiles, name)) {
      const cachedOrg = await readCachedOrgConfigState(this);

      const resolved = await resolveProfile(
        { profile: name },
        loaded,
        env,
        cwd,
        cachedOrg,
        onShadow,
      );

      if (!provider || !descriptor(provider) || resolved.provider === provider) return resolved;
    }

    const org = await this.orgConfig();
    const profiles = layeredProfiles(loaded, org);

    if (profiles.has(name)) {
      const resolved = await resolveProfile({ profile: name }, loaded, env, cwd, org, onShadow);

      if (!provider || !descriptor(provider) || resolved.provider === provider) return resolved;
    }

    if (provider) {
      const matching = [...profiles.values()].flatMap((entry) =>
        entry.profile.provider === provider ? [entry.name] : [],
      );

      if (matching.length === 1)
        return resolveProfile({ profile: matching[0] }, loaded, env, cwd, org, onShadow);

      if (matching.length > 1)
        throw new CliError(
          "USAGE",
          `Profile ${name} is not defined here, and multiple profiles use ${provider}: ${matching.join(", ")}`,
          "pass --profile <name> to pick one",
        );

      if (descriptor(provider))
        return resolveProfile({ provider }, loaded, env, cwd, org, onShadow);
    }

    if (descriptor(name))
      return resolveProfile({ provider: name }, loaded, env, cwd, org, onShadow);

    throw new CliError(
      "USAGE",
      `Profile ${name} is no longer defined`,
      `restore it in ${loaded.path}; the sandbox was created with it`,
    );
  }

  /** A value with any password-manager reference read; plain values pass through. */
  async secret(value: string, where: string, signal?: AbortSignal): Promise<string> {
    const resolved = String(await this.secrets.resolve(value, where, signal));

    // Only password-manager values are secret by construction; a plain value passes as given.
    if (resolved !== value) registerSecret(resolved);

    return resolved;
  }

  private async connectOptions(
    profile?: ResolvedProfile,
    overrides?: { autoGuestTrace?: boolean },
  ): Promise<ConnectOptions> {
    const { flags, env } = this.ctx;
    const store = await this.store();

    if (!(store instanceof CloudStateStore)) return { cloud: false };

    const client = store.client;
    const loaded = await this.config();

    const reportingDisabled = Boolean(
      flags.offline || cloudReportingDisabledReason(env, loaded.value.cloud?.reporting),
    );

    if (reportingDisabled) {
      return {
        cloud: {
          client,
          sync: true,
          reportingDisabled: true,
          trace: false,
          autoGuestTrace: false,
          operations: false,
        },
      };
    }

    const endpoints = resolveTraceEndpoints({
      tracesUrl: env.BEACHSIDE_TRACES_URL,
      cloudUrl: client.url,
    });

    const tracer = endpoints ? this.tracer(endpoints.tracesUrl) : undefined;

    const operationsEnabled = isOperationSummariesEnabled(
      undefined,
      env,
      loaded.value.cloud?.operations !== undefined
        ? { configOperations: loaded.value.cloud.operations }
        : undefined,
    );

    const operationSummaries = operationsEnabled ? this.summaryBatcher(client) : undefined;
    const envTrace = parseTraceEnvValue(env.BEACHSIDE_TRACES);
    const defaultAutoGuestTrace = envTrace ?? profile?.trace ?? loaded.value.trace ?? true;

    return {
      cloud: {
        client,
        ...(tracer && { tracer }),
        ...(endpoints && { tracesUrl: endpoints.tracesUrl }),
        autoGuestTrace: overrides?.autoGuestTrace ?? defaultAutoGuestTrace,
        ...(this.resolvedOrgTraceDefault !== undefined && {
          orgTraceDefault: this.resolvedOrgTraceDefault,
        }),
        onTraceWarning: (msg) => {
          if (msg.includes("could not mint trace ingest token")) this.traceMintFailures++;
          const text = msg.startsWith("Tracing ") ? `t${msg.slice(1)}` : msg;
          this.noteOnce(`trace_warn:${text}`, `warning: ${text}`);
        },
        onTraceToken: (token) => this.noteTraceToken(token),
        operations: operationsEnabled,
        ...(operationSummaries && { operationSummaries }),
      },
    };
  }

  async connect(
    profile: ResolvedProfile,
    options?: { autoGuestTrace?: boolean },
  ): Promise<BeachsideClient<true>> {
    const official = descriptor(profile.provider);
    this.usedProviders.add(official?.module === profile.module ? official.id : "custom");
    const connectOpts = await this.connectOptions(profile, options);
    const client = await connect(profile, this.ctx.cwd, this.ctx.env, this.secrets, connectOpts);
    this.opened.push(client);

    return client;
  }

  async reopen(
    record: SandboxRecord,
    client?: BeachsideClient<true>,
    options?: { autoGuestTrace?: boolean; ref?: string },
  ): Promise<SandboxHandle<true>> {
    if (!record.reference)
      throw new CliError(
        "UNSUPPORTED",
        `Sandbox ${record.name} has no reopenable reference (status ${record.status})`,
        "inspect it with the provider's own tools; `beachside rm --force` drops the record",
      );

    const connected =
      client ??
      (await this.connect(await this.profileNamed(record.profile, record.provider), options));

    return connected.sandboxes.get(record.reference, {
      signal: this.ctx.signal,
      cloud: record.cloudId
        ? {
            id: record.cloudId,
            ref: options?.ref ?? record.name,
            name: record.name,
            ...(record.customOtel && { customOtel: true }),
          }
        : false,
    });
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.opened.splice(0).map((client) => client.close()));

    const flushes: Promise<void>[] = [];

    if (this.processTracer) flushes.push(this.processTracer.flushBounded(500));

    if (this.processSummaryBatcher) flushes.push(this.processSummaryBatcher.flushBounded(500));

    if (flushes.length > 0) await Promise.allSettled(flushes);

    if (this.processTracer) {
      this.processTracer.dispose();
      this.processTracer = undefined;
    }

    if (this.processSummaryBatcher) {
      this.processSummaryBatcher.dispose();
      this.processSummaryBatcher = undefined;
    }
  }
}
