import {
  DEFAULT_CLOUD_URL,
  ObservedSandboxRecord,
  boundedLabels,
  cloudCause,
  cloudReportingDisabledReason,
  createGitHubOidcTokenProvider,
  isBeachsideCloudEnvEnabled,
  isGitHubActionsOidcAvailable,
  isGitHubOidcNotTrustedError,
  observedReference,
  raceSignal,
  sandboxUsage,
  StateClient,
  StateClientError,
  type BuiltInTracer,
  type CloudRetryEvent,
  type GitHubOidcTokenProvider,
  type OperationSummary,
  type OperationSummaryBatcher,
  type SandboxUsage,
  type StateRecordPayload,
} from "./reporting";
import {
  BeachsideError,
  validateSandboxName,
  type RecoveryReference,
  type SandboxCreateCloudOptions,
  type SandboxHandle,
} from "./resource";
import type { Json, SandboxReference } from "@beachside/adapter";
import { z } from "zod";
import type { AdapterSandbox } from "./adapter-direct";
import { internalMethod } from "./observability";
import { certifiedRecoveryAvailable, certifyRecoveryReference } from "./recovery-diagnostics";

/** Known Beachside Cloud sandbox metadata supplied by a caller (such as the CLI) to avoid `/fleet` re-scans. */
export type KnownCloudSandbox = {
  reference: SandboxReference;
  /** Beachside Cloud sandbox id (`sbx_…`). */
  cloudId?: string;
  /** Client record ref (defaults to `name` or `cloudId`). */
  ref?: string;
  /** Sandbox name. */
  name?: string;
  /** True when the sandbox was created with user BYO OTel env. */
  customOtel?: boolean;
  /** True when tracing was disabled at sandbox creation. */
  traceDisabled?: boolean;
  /** Effective network policy of the sandbox. */
  networkPolicy?: string;
};

/** Per-sandbox Cloud metadata passed to `sandboxes.get(reference, { cloud })`, or `false` to skip `/fleet` lookup. */
export type SandboxCloudHint =
  | false
  | {
      /** Beachside Cloud sandbox id (`sbx_…`). */
      id?: string;
      /** Client record ref. */
      ref?: string;
      /** Sandbox name. */
      name?: string;
      /** True when the sandbox was created with user BYO OTel env. */
      customOtel?: boolean;
      /** True when tracing was disabled at sandbox creation. */
      traceDisabled?: boolean;
      /** Effective network policy of the sandbox. */
      networkPolicy?: string;
    };

/**
 * Beachside Cloud sync for SDK sandboxes. On with an org API token (`token`, else
 * `BEACHSIDE_TOKEN`), or via GitHub Actions OIDC when explicitly opted in (`BEACHSIDE_CLOUD=1`,
 * `BEACHSIDE_ORG`, `cloud: true`, or `cloud: { ... }`), unless `cloud: false` or
 * `BEACHSIDE_CLOUD_REPORTING=0`.
 */
export type CloudSyncOptions = {
  /** Defaults to `BEACHSIDE_CLOUD_URL`, then Beachside Cloud. */
  url?: string;
  /** An org API token (`bst_…`); defaults to `BEACHSIDE_TOKEN`. */
  token?: string;
  /** Beachside Cloud org slug or id for GitHub Actions OIDC; defaults to `BEACHSIDE_ORG`. */
  org?: string;
  /**
   * Exchange the GitHub Actions OIDC token for a short-lived Beachside Cloud workflow token when
   * no static token is set. Requires explicit Cloud opt-in (`BEACHSIDE_CLOUD=1`, `BEACHSIDE_ORG`,
   * `cloud: true`, or `cloud: { ... }`); `true` requires OIDC and fails loudly if unavailable or
   * untrusted, `false` disables OIDC.
   */
  githubActionsOidc?: boolean;
  /** Retries after the first attempt of each call; defaults to 2. */
  retries?: number;
  /** The limit for each attempt; defaults to 4000 ms. */
  timeoutMs?: number;
  /** Called before each retry. The SDK never prints. */
  onRetry?: (event: CloudRetryEvent) => void;
  /** Called when `trace: true` cannot mint an ingest token or runs on a restricted network. */
  onTraceWarning?: (message: string) => void;
  /** Called whenever a trace ingest token is minted (e.g. for secret redaction or span export). */
  onTraceToken?: (token: string) => void;
  /**
   * Send Beachside SDK operation and phase spans to Beachside Cloud (`otlp.beachside.sh`) when
   * no application OpenTelemetry tracer provider is registered. Defaults to `true` when Beachside
   * Cloud is enabled (subject to the org's default trace setting); set `false` or
   * `BEACHSIDE_TRACES=0` to turn off.
   */
  trace?: boolean;
  /** @deprecated Use `trace`. */
  traces?: boolean;
  /** OTLP traces endpoint override; defaults to `BEACHSIDE_TRACES_URL`, then `https://otlp.beachside.sh/v1/traces`. */
  tracesUrl?: string;
  fetch?: typeof fetch;
  /**
   * Whether to register and sync sandbox lifecycle records with Beachside Cloud. Defaults to
   * `true`; set `false` to disable Cloud state sync while keeping Cloud tracing active.
   */
  sync?: boolean;
  /**
   * Already-resolved Beachside Cloud `StateClient` (covering keychain, vault, OIDC, custom URL,
   * headers, and fetch). Skips `beachside.json` and `BEACHSIDE_TOKEN` resolution.
   */
  client?: StateClient;
  /**
   * Process-level `BuiltInTracer` instance shared across SDK clients and host spans.
   * Lifecycle (flush/dispose) remains owned by the caller.
   */
  tracer?: BuiltInTracer;
  /**
   * Pre-resolved org default trace setting (`true` / `false`), avoiding redundant
   * `tokenInfo` / `orgSettings` calls when the caller already loaded org config.
   */
  orgTraceDefault?: boolean;
  /**
   * Known sandbox metadata so `sandboxes.get` can stamp `beachside.sandbox.id` and trace context
   * without re-scanning `/fleet`.
   */
  knownSandboxes?: readonly KnownCloudSandbox[];
  /**
   * Whether Cloud reporting and tracing are disabled (e.g. `--offline`, `cloud.reporting: false`,
   * or `BEACHSIDE_CLOUD_REPORTING=0`) while authoritative Cloud state sync remains active.
   */
  reportingDisabled?: boolean;
  /**
   * Whether the SDK automatically injects guest OTLP env vars on implicit create/restore/exec/process.
   * Defaults to `true`. Set `false` when the host (such as the CLI) manages guest env itself.
   */
  autoGuestTrace?: boolean;
  /**
   * Send bounded operation summaries (`POST /api/orgs/:org/operations`) to Beachside Cloud.
   * Defaults to `true` when connected to Cloud; set `false` or `BEACHSIDE_CLOUD_OPERATIONS=0`
   * to disable summaries while keeping fleet reporting.
   */
  operations?: boolean;
  /**
   * Process-level `OperationSummaryBatcher` shared across SDK clients (e.g. from the CLI).
   * Lifecycle (flush/dispose) remains owned by the caller.
   */
  operationSummaries?: OperationSummaryBatcher;
};

type StoredSandboxRecord = StateRecordPayload & { status: ObservedSandboxRecord["status"] };

export type CloudRegistration = {
  id: string;
  ref: string;
  record: ObservedSandboxRecord;
  fields?: Record<string, Json>;
  version: string;
};

export type CloudPrecheckResult = {
  entry: Tracked;
  present: boolean;
  record?: StateRecordPayload;
  version?: string;
};

type SyncedCreateAction = "create" | "fork" | "restore";

type LifecyclePrecheckAction = "destroy" | "suspend" | "resume";

type CloudWriteAction = SyncedCreateAction | LifecyclePrecheckAction;

const CREATE_ACTION_VERB: Record<SyncedCreateAction, string> = {
  create: "created",
  fork: "forked",
  restore: "restored",
};

function isCI(env: Record<string, string | undefined>): boolean {
  return [
    env.CI,
    env.CONTINUOUS_INTEGRATION,
    env.GITHUB_ACTIONS,
    env.GITLAB_CI,
    env.BUILDKITE,
    env.TF_BUILD,
  ].some((value) => Boolean(value && value !== "0" && value !== "false"));
}

const EnvRefPattern = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;

const StoredCliConfig = z.looseObject({
  trace: z.boolean().optional(),
  cloud: z
    .looseObject({
      url: z.string().min(1),
      token: z.string().min(1),
      org: z.string().min(1).optional(),
      reporting: z.boolean().optional(),
      operations: z.boolean().optional(),
    })
    .optional(),
});

/** Resolved local `beachside login` session from `~/.config/beachside/beachside.json`. */
export type CliCloudSession = {
  url: string;
  token: string;
  org: string;
  trace?: boolean;
  operations?: boolean;
};

const warnedCliSessionRefs = new Set<string>();

function warnCliSessionOnce(
  key: string,
  message: string,
  onTraceWarning: ((message: string) => void) | undefined,
): void {
  if (!onTraceWarning || warnedCliSessionRefs.has(key)) return;
  warnedCliSessionRefs.add(key);

  try {
    onTraceWarning(message);
  } catch {
    // Warning callbacks must not break connect.
  }
}

/**
 * Outside CI and GitHub Actions OIDC, fall back to the CLI's stored `beachside login` session in
 * `~/.config/beachside/beachside.json` (respecting `BEACHSIDE_CONFIG` and `XDG_CONFIG_HOME`) when
 * no `cloud.token` or `BEACHSIDE_TOKEN` is set and the stored token is a plain value or `env:` ref.
 * Keychain and vault references are not resolved; a one-time `onTraceWarning` hint is emitted.
 * Returns `null` cleanly in non-Node runtimes (e.g. Cloudflare Workers).
 */
export async function readCliCloudSession(
  option: boolean | CloudSyncOptions | undefined,
  env: Record<string, string | undefined> = environment(),
): Promise<CliCloudSession | null> {
  if (option === false) return null;

  const cloudOption = option === undefined || option === true ? undefined : option;

  if (cloudOption?.client) return null;

  if (cloudReportingDisabledReason(env)) return null;

  if (cloudOption?.token || env.BEACHSIDE_TOKEN?.trim()) return null;

  if (
    cloudOption?.githubActionsOidc === true ||
    cloudOption?.org?.trim() ||
    env.BEACHSIDE_ORG?.trim()
  )
    return null;

  if (isCI(env) || isGitHubActionsOidcAvailable(env)) return null;

  // Never implicitly pick up a developer's personal ~/.config/beachside/beachside.json inside unit
  // test runners unless the test explicitly pointed XDG_CONFIG_HOME or BEACHSIDE_CONFIG at a fixture.
  if (
    !env.BEACHSIDE_CONFIG &&
    !env.XDG_CONFIG_HOME &&
    (env.NODE_ENV === "test" ||
      Boolean(env.VITEST) ||
      Boolean(env.JEST_WORKER_ID) ||
      Boolean(env.BUN_TEST_WORKER_ID) ||
      Boolean(env.NODE_TEST_CONTEXT))
  )
    return null;

  let readFile: (path: string, encoding: "utf8") => Promise<string>;
  let homedir: () => string;
  let join: (...paths: string[]) => string;
  let resolvePath: (...paths: string[]) => string;

  try {
    const [fsMod, osMod, pathMod] = await Promise.all([
      import("node:fs/promises"),
      import("node:os"),
      import("node:path"),
    ]);

    readFile = fsMod.readFile;
    homedir = osMod.homedir;
    join = pathMod.join;
    resolvePath = pathMod.resolve;
  } catch {
    return null;
  }

  let home: string;

  try {
    home = env.HOME || homedir();
  } catch {
    return null;
  }

  if (!home && !env.XDG_CONFIG_HOME && !env.BEACHSIDE_CONFIG) return null;

  const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? join(home, p.slice(1)) : p);

  const configHome = join(env.XDG_CONFIG_HOME || join(home, ".config"), "beachside");
  const chosen = env.BEACHSIDE_CONFIG;
  const configPath = resolvePath(expandHome(chosen ?? join(configHome, "beachside.json")));

  let rawText: string;

  try {
    rawText = await readFile(configPath, "utf8");
  } catch {
    return null;
  }

  let parsedJson: unknown;

  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return null;
  }

  const parsed = StoredCliConfig.safeParse(parsedJson);

  if (!parsed.success || !parsed.data.cloud) return null;

  const stored = parsed.data.cloud;

  if (stored.reporting === false) return null;

  let storedOrigin: string;

  try {
    storedOrigin = cloudOrigin(stored.url);
  } catch {
    return null;
  }

  const requestedUrl = cloudOption?.url ?? (env.BEACHSIDE_CLOUD_URL || undefined);

  if (requestedUrl) {
    try {
      if (cloudOrigin(requestedUrl) !== storedOrigin) return null;
    } catch {
      return null;
    }
  }

  const rawToken = stored.token.trim();

  if (!rawToken) return null;

  const lower = rawToken.toLowerCase();

  if (lower.startsWith("keychain://")) {
    warnCliSessionOnce(
      `${configPath}:${rawToken}`,
      "signed in via keychain; set BEACHSIDE_TOKEN or run `beachside token create`",
      cloudOption?.onTraceWarning,
    );

    return null;
  }

  if (lower.startsWith("op://") || lower.startsWith("bws://") || lower.startsWith("pass://")) {
    warnCliSessionOnce(
      `${configPath}:${rawToken}`,
      "signed in via vault reference; set BEACHSIDE_TOKEN or run `beachside token create`",
      cloudOption?.onTraceWarning,
    );

    return null;
  }

  let resolvedToken = rawToken;
  const envMatch = EnvRefPattern.exec(rawToken);

  if (envMatch) {
    const envVal = env[envMatch[1]!]?.trim();

    if (!envVal) return null;
    resolvedToken = envVal;
  }

  if (!stored.org) return null;

  return {
    url: storedOrigin,
    token: resolvedToken,
    org: stored.org,
    ...(parsed.data.trace !== undefined && { trace: parsed.data.trace }),
    ...(stored.operations !== undefined && { operations: stored.operations }),
  };
}

function environment(): Record<string, string | undefined> {
  // SAFETY: `process` is absent outside Node-like runtimes, so it is read as optional.
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  );
}

function cloudOrigin(value: string): string {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new BeachsideError("INVALID_ARGUMENT", `Beachside Cloud URL is not a URL: ${value}`);
  }

  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw new BeachsideError(
      "INVALID_ARGUMENT",
      `Beachside Cloud URL must use https (http is allowed only for localhost): ${value}`,
    );

  return url.origin;
}

const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";

function random(length: number): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);

  return Array.from(bytes, (byte) => alphabet[byte % 32]).join("");
}

const ProviderName = /^[a-z0-9][a-z0-9-]{0,63}$/;

type OidcMode = { provider: GitHubOidcTokenProvider; explicit: boolean };

type Requested = { resources?: { vcpus?: number; memoryMiB?: number }; region?: string };

/** The `resources`, `region`, `lifecycle` and `network` fields of an adapter config, where it has them. */
export const RequestedConfig = z.looseObject({
  resources: z.object({ vcpus: z.number(), memoryMiB: z.number() }).partial().optional(),
  region: z.string().optional().catch(undefined),
  lifecycle: z
    .object({ lifetimeSeconds: z.number().int().positive().safe().optional() })
    .optional()
    .catch(undefined),
  network: z
    .object({ allow: z.array(z.string()) })
    .optional()
    .catch(undefined),
});

const MAX_CACHED_TRACE_TOKENS = 500;
const FAILURE_CACHE_MS = 30_000;
const MAX_CACHED_LOOKUP_MISSES = 500;
const MAX_FLEET_LOOKUP_PAGES = 5;

type CachedTraceToken = {
  id: string;
  token: string;
  sandboxId: string | null;
  expiresAt: string;
  expiresAtMs: number;
};

/** Authoritative register-first creates, CAS lifecycle updates, and pre-checked deletes. */
export class CloudSync {
  readonly tracked = new Map<string, Tracked>();
  private readonly knownContexts = new Map<string, SandboxTraceContext>();
  private readonly traceTokens = new Map<string, CachedTraceToken>();
  private readonly lookupMisses = new Map<string, number>();
  private readonly lookupFailures = new Map<string, number>();
  private oidcState: "pending" | "active" | "disabled";
  private orgTraceDefault: boolean | undefined;
  private orgTraceFailureUntilMs = 0;
  private readonly onTraceToken?: (token: string) => void;
  readonly syncEnabled: boolean;
  readonly reportingDisabled: boolean;
  readonly autoGuestTrace: boolean;
  /** The size and region the connection's config asks for; reported when the sandbox's own are unknown. */
  requested?: Requested;

  constructor(
    private readonly client: StateClient,
    readonly provider: string,
    private readonly oidc?: OidcMode,
    private readonly onTraceWarning?: (message: string) => void,
    readonly cloudUrl?: string,
    readonly tracesUrl?: string,
    private readonly loadTokenTraceDefault?: (signal?: AbortSignal) => Promise<boolean>,
    options: {
      syncEnabled?: boolean;
      reportingDisabled?: boolean;
      autoGuestTrace?: boolean;
      orgTraceDefault?: boolean;
      onTraceToken?: (token: string) => void;
    } = {},
  ) {
    this.oidcState = oidc && !oidc.explicit ? "pending" : "active";
    this.syncEnabled = options.syncEnabled !== false;
    this.reportingDisabled = Boolean(options.reportingDisabled);
    this.autoGuestTrace = options.autoGuestTrace !== false;
    this.orgTraceDefault = options.orgTraceDefault;
    this.onTraceToken = options.onTraceToken;
  }

  /** Seed known sandbox metadata from a caller (e.g. CLI store) to avoid `/fleet` lookups on reopen. */
  seedKnownSandbox(known: KnownCloudSandbox): void {
    const key = referenceIdentity(known.reference);

    if (!key) return;

    const traceContext: SandboxTraceContext | undefined =
      known.customOtel !== undefined ||
      known.traceDisabled !== undefined ||
      known.networkPolicy !== undefined
        ? {
            ...(known.customOtel && { customOtel: true }),
            ...(known.traceDisabled && { traceDisabled: true }),
            ...(known.networkPolicy && { networkPolicy: known.networkPolicy }),
          }
        : undefined;

    if (traceContext) this.knownContexts.set(key, traceContext);

    if (known.cloudId) {
      this.clearLookupMiss(key);
      this.tracked.set(key, {
        sync: this,
        id: known.cloudId,
        ref: known.ref ?? known.name ?? known.cloudId,
        name: known.name ?? known.cloudId,
        ...(traceContext && { traceContext }),
      });
    }
  }

  /** Known trace context seeded for a sandbox reference, even if it has no Cloud sandbox id. */
  knownTraceContext(reference: SandboxReference | null): SandboxTraceContext | undefined {
    const key = referenceIdentity(reference);

    return key ? this.knownContexts.get(key) : undefined;
  }

  /** Drop in-memory tracked sandbox references and cached trace tokens when the owning client closes. */
  clearTracked(): void {
    this.tracked.clear();
    this.knownContexts.clear();
    this.traceTokens.clear();
    this.lookupMisses.clear();
    this.lookupFailures.clear();
  }

  /** Remove any cached miss entry when a sandbox is freshly tracked. */
  clearLookupMiss(key: string): void {
    this.lookupMisses.delete(key);
    this.lookupFailures.delete(key);
  }

  /** Evict a cached sandbox-scoped trace ingest token after the sandbox is destroyed. */
  evictTraceToken(sandboxId: string | undefined): void {
    if (sandboxId) this.traceTokens.delete(sandboxId);
  }

  /**
   * Whether the org's default trace setting allows default-on tracing. Returns `false` when the
   * org explicitly disabled tracing (`Defaults.trace = false`) or implicit GitHub Actions OIDC
   * auto-detection found the workflow untrusted.
   */
  async isOrgTracingEnabled(
    signal?: AbortSignal,
    options?: { throwOnFailure?: boolean },
  ): Promise<boolean> {
    if (this.oidcState === "disabled") return false;

    if (this.orgTraceDefault !== undefined) return this.orgTraceDefault;

    if (Date.now() < this.orgTraceFailureUntilMs) {
      if (options?.throwOnFailure)
        throw new StateClientError("UNAVAILABLE", "Org tracing default check is in backoff");

      return true;
    }

    if (this.oidc) {
      const peeked = this.oidc.provider.peek();

      if (peeked) {
        this.orgTraceDefault = peeked.traceDefault !== false;

        return this.orgTraceDefault;
      }

      try {
        const exchanged = await this.oidc.provider.exchange(signal);

        if (this.oidcState === "pending") this.oidcState = "active";
        this.orgTraceDefault = exchanged.traceDefault !== false;
        this.orgTraceFailureUntilMs = 0;

        return this.orgTraceDefault;
      } catch (cause) {
        if (isGitHubOidcNotTrustedError(cause)) {
          this.oidcState = "disabled";

          return false;
        }

        if (!signal?.aborted) this.orgTraceFailureUntilMs = Date.now() + FAILURE_CACHE_MS;

        if (options?.throwOnFailure) throw cause;

        return true;
      }
    }

    if (this.loadTokenTraceDefault) {
      try {
        this.orgTraceDefault = await this.loadTokenTraceDefault(signal);
        this.orgTraceFailureUntilMs = 0;

        return this.orgTraceDefault;
      } catch (cause) {
        if (!signal?.aborted) this.orgTraceFailureUntilMs = Date.now() + FAILURE_CACHE_MS;

        if (options?.throwOnFailure) throw cause;

        return true;
      }
    }

    return true;
  }

  /**
   * Look up a reopened sandbox in the org's fleet by provider reference so
   * `trackedSandboxRef(box)` resolves, `beachside.sandbox.id` is stamped on spans, and guest
   * tokens are minted with `{ sandboxId }`. Fails open by default; when `options.strict` is true
   * (authoritative lifecycle precheck), retries past cached transient failures and fails closed
   * with `cloudPrecheckError` when Beachside Cloud is unreachable.
   */
  async lookupByReference(
    reference: SandboxReference,
    signal?: AbortSignal,
    options?: { strict?: boolean; action?: LifecyclePrecheckAction },
  ): Promise<Tracked | undefined> {
    if (this.oidcState === "disabled") return undefined;
    const key = referenceIdentity(reference);

    if (!key) return undefined;
    const existing = this.tracked.get(key);

    if (existing) return existing;

    const missUntil = this.lookupMisses.get(key);

    if (missUntil !== undefined) {
      if (Date.now() < missUntil) return undefined;
      this.lookupMisses.delete(key);
    }

    if (!options?.strict) {
      const failureUntil = this.lookupFailures.get(key);

      if (failureUntil !== undefined) {
        if (Date.now() < failureUntil) return undefined;
        this.lookupFailures.delete(key);
      }
    }

    try {
      if (this.oidc && this.oidcState === "pending") {
        const exchanged = await this.oidc.provider.exchange(signal);
        this.oidcState = "active";
        this.orgTraceDefault = exchanged.traceDefault !== false;
      }

      const providerQuery = ProviderName.test(reference.provider) ? reference.provider : "custom";
      let cursor: string | undefined;

      for (let page = 0; page < MAX_FLEET_LOOKUP_PAGES; page++) {
        const fleet = await this.client.fleet(
          { limit: 100, q: providerQuery, ...(cursor && { cursor }) },
          options?.strict
            ? signal
              ? { signal }
              : undefined
            : { ...(signal && { signal }), retry: { attempts: 1 }, quiet: true },
        );

        for (const row of fleet.sandboxes) {
          if (row.reference && referenceIdentity(row.reference) === key) {
            const entry: Tracked = {
              sync: this,
              id: row.id,
              ref: row.ref,
              name: row.name,
            };

            this.lookupFailures.delete(key);
            this.tracked.set(key, entry);

            return entry;
          }
        }

        if (!fleet.nextCursor || fleet.nextCursor === cursor) break;
        cursor = fleet.nextCursor;
      }

      if (!signal?.aborted) {
        this.lookupFailures.delete(key);
        this.recordBoundedExpiry(this.lookupMisses, key);
      }
    } catch (cause) {
      if (isGitHubOidcNotTrustedError(cause)) {
        this.oidcState = "disabled";

        return undefined;
      }

      if (!signal?.aborted) this.recordBoundedExpiry(this.lookupFailures, key);

      if (options?.strict)
        throw cloudPrecheckError(cause, options.action ?? "destroy", undefined, Boolean(this.oidc));
    }

    return undefined;
  }

  private recordBoundedExpiry(map: Map<string, number>, key: string): void {
    if (map.has(key)) {
      map.delete(key);
    } else {
      while (map.size >= MAX_CACHED_LOOKUP_MISSES) {
        const oldest = map.keys().next().value;

        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }

    map.set(key, Date.now() + FAILURE_CACHE_MS);
  }

  /** Report a trace warning without failing the sandbox operation. */
  warnTrace(message: string): void {
    try {
      this.onTraceWarning?.(message);
    } catch {
      // A failing callback must not fail the sandbox operation it reports on.
    }
  }

  /**
   * Mints a write-only trace ingest token for a sandbox or command, caching valid tokens per
   * sandbox for the lifetime of this connection. Returns `null` when implicit GitHub Actions OIDC
   * auto-detection finds that the workflow is not trusted by Beachside Cloud.
   */
  async mintTraceToken(
    input: { sandboxId?: string; ttlSeconds?: number; refresh?: boolean; quiet?: boolean } = {},
    signal?: AbortSignal,
  ) {
    if (this.oidcState === "disabled") return null;

    const cacheKey = input.sandboxId ?? "__org__";
    const cached = input.refresh ? undefined : this.traceTokens.get(cacheKey);
    const now = Date.now();

    if (
      cached &&
      now < cached.expiresAtMs - 60_000 &&
      (input.ttlSeconds === undefined ||
        cached.expiresAtMs - now >= input.ttlSeconds * 1000 - 60_000)
    ) {
      this.notifyTraceToken(cached.token);

      return {
        id: cached.id,
        token: cached.token,
        sandboxId: cached.sandboxId,
        expiresAt: cached.expiresAt,
      };
    }

    if (this.oidc && this.oidcState === "pending") {
      try {
        const exchanged = await this.oidc.provider.exchange(signal);
        this.oidcState = "active";
        this.orgTraceDefault = exchanged.traceDefault !== false;
      } catch (cause) {
        if (isGitHubOidcNotTrustedError(cause)) {
          this.oidcState = "disabled";

          return null;
        }

        throw cause;
      }
    }

    const mintOptions =
      signal || input.quiet
        ? { ...(signal && { signal }), ...(input.quiet && { quiet: true }) }
        : undefined;

    const minted = await this.client.mintTraceToken(
      {
        ...(input.sandboxId && { sandboxId: input.sandboxId }),
        ...(input.ttlSeconds !== undefined && { ttlSeconds: input.ttlSeconds }),
      },
      mintOptions,
    );

    const expiresAtMs = Date.parse(minted.expiresAt);

    if (Number.isFinite(expiresAtMs)) {
      if (this.traceTokens.has(cacheKey)) {
        this.traceTokens.delete(cacheKey);
      } else {
        while (this.traceTokens.size >= MAX_CACHED_TRACE_TOKENS) {
          const oldest = this.traceTokens.keys().next().value;

          if (oldest === undefined) break;
          this.traceTokens.delete(oldest);
        }
      }

      this.traceTokens.set(cacheKey, {
        id: minted.id,
        token: minted.token,
        sandboxId: minted.sandboxId,
        expiresAt: minted.expiresAt,
        expiresAtMs,
      });
    }

    this.notifyTraceToken(minted.token);

    return minted;
  }

  private notifyTraceToken(token: string): void {
    try {
      this.onTraceToken?.(token);
    } catch {
      // A failing callback must not fail trace token minting.
    }
  }

  /**
   * Registers a `creating` record at `:ref = name` before anything happens at the provider. A
   * cloud that cannot be reached or refuses fails the create with effect `none`. Returns `null`
   * when implicit GitHub Actions OIDC auto-detection finds that the workflow is not trusted.
   */
  async register(
    input: {
      name?: string;
      labels?: Record<string, string>;
      fields?: Record<string, Json>;
    } = {},
    signal?: AbortSignal,
  ): Promise<CloudRegistration | null> {
    const labels = input.labels ?? {};
    const explicitName = input.name !== undefined ? validateSandboxName(input.name) : undefined;

    if (this.oidcState === "disabled") return null;

    if (this.oidc && this.oidcState === "pending") {
      try {
        await this.oidc.provider.exchange(signal);
        this.oidcState = "active";
      } catch (cause) {
        if (isGitHubOidcNotTrustedError(cause)) {
          this.oidcState = "disabled";

          return null;
        }

        throw cloudPrecheckError(cause, "register", explicitName, true);
      }
    }

    const provider = ProviderName.test(this.provider) ? this.provider : "custom";
    const bounded = boundedLabels(labels);

    for (let attempt = 0; ; attempt++) {
      const name = explicitName ?? `sdk-${random(8)}`;

      const record: ObservedSandboxRecord = ObservedSandboxRecord.parse({
        format: 1,
        kind: "sandbox",
        name,
        status: "creating",
        provider,
        createdAt: new Date().toISOString(),
        labels: bounded,
        reference: null,
      });

      const fields = input.fields && Object.keys(input.fields).length ? input.fields : undefined;

      try {
        const registered = fields
          ? await this.client.putRecord(
              "sandbox",
              name,
              { ...fields, ...record },
              { create: true },
              signal ? { signal } : undefined,
            )
          : await this.client.register(name, record, signal ? { signal } : undefined);

        return {
          id: registered.id,
          ref: name,
          record,
          ...(fields && { fields }),
          version: registered.version,
        };
      } catch (cause) {
        if (
          !explicitName &&
          cause instanceof StateClientError &&
          cause.code === "CONFLICT" &&
          attempt < 8
        )
          continue;

        throw cloudPrecheckError(cause, "register", name, Boolean(this.oidc));
      }
    }
  }

  /**
   * Pre-checks Beachside Cloud before a provider mutation (`destroy`, `suspend`, `resume`) so
   * outages or refusals fail with `effect: "none"` before touching the provider, and returns the
   * current record and CAS version for the post-provider update.
   */
  async precheck(
    entry: Tracked,
    action: LifecyclePrecheckAction,
    signal?: AbortSignal,
  ): Promise<CloudPrecheckResult | undefined> {
    if (this.oidcState === "disabled") return undefined;

    if (this.oidc && this.oidcState === "pending") {
      try {
        const exchanged = await this.oidc.provider.exchange(signal);
        this.oidcState = "active";
        this.orgTraceDefault = exchanged.traceDefault !== false;
      } catch (cause) {
        if (isGitHubOidcNotTrustedError(cause)) {
          this.oidcState = "disabled";

          return undefined;
        }

        throw cloudPrecheckError(cause, action, entry.name, true);
      }
    }

    let found: Awaited<ReturnType<StateClient["getRecord"]>>;

    try {
      found = await this.client.getRecord("sandbox", entry.ref, signal ? { signal } : undefined);
    } catch (cause) {
      throw cloudPrecheckError(cause, action, entry.name, Boolean(this.oidc));
    }

    if (!found) {
      if (action === "destroy") return { entry, present: false };

      throw new BeachsideError(
        "NOT_FOUND",
        `Sandbox ${entry.name} was not found in Beachside Cloud`,
        "none",
      );
    }

    if (found.id !== entry.id) {
      if (action === "destroy") return { entry, present: false };

      throw new BeachsideError(
        "CONFLICT",
        `Sandbox name ${entry.name} now belongs to a different Beachside Cloud sandbox`,
        "none",
      );
    }

    entry.record = found.record;
    entry.version = found.version;

    return { entry, present: true, record: found.record, version: found.version };
  }

  /** Authoritatively settles a registered `creating` record via versioned CAS (`If-Match`). */
  async settle(
    registration: CloudRegistration,
    status: "created" | "failed" | "unknown",
    reference: SandboxReference | null = null,
    usage: SandboxUsage = {},
    extra?: { recovery?: RecoveryReference },
  ): Promise<{ record: StateRecordPayload; version: string }> {
    const core: ObservedSandboxRecord = ObservedSandboxRecord.parse({
      ...registration.record,
      ...usage,
      status,
      reference: observedReference(reference),
    });

    const payload: StateRecordPayload =
      registration.fields || extra ? { ...registration.fields, ...extra, ...core } : core;

    const updated = await this.client.updateRecord(
      "sandbox",
      registration.ref,
      payload,
      registration.version,
      { expectedId: registration.id },
    );

    return { record: updated.record, version: updated.version };
  }

  /** Authoritatively sends a confirmed suspend (`suspended`) or resume (`created`) via CAS. */
  async changed(
    ref: string,
    record: StoredSandboxRecord,
    version: string,
    expectedId?: string,
  ): Promise<{ record: StoredSandboxRecord; version: string }> {
    const updated = await this.client.updateRecord(
      "sandbox",
      ref,
      record,
      version,
      expectedId ? { expectedId } : undefined,
    );

    return { record: updated.record, version: updated.version };
  }

  /** Fire-and-forget post of operation summaries; skips silently unless implicit OIDC is active. */
  async postOperations(
    operations: readonly OperationSummary[],
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<boolean> {
    if (this.oidcState !== "active") return false;

    return this.client.postOperations(operations, options);
  }

  /** Authoritatively deletes the sandbox record after the provider confirmed the destroy. */
  async removed(entry: Tracked, version?: string): Promise<void> {
    try {
      await this.client.remove("sandbox", entry.ref, version);
    } catch (cause) {
      // A concurrent metadata edit on the same sandbox bumps its version; re-verify identity and
      // retry once so a teammate's edit never leaves a destroyed sandbox stuck, while a replacement
      // created under the same name stays untouched.
      if (version && cause instanceof StateClientError && cause.code === "CONFLICT") {
        const current = await this.client.getRecord("sandbox", entry.ref);

        if (!current || current.id !== entry.id) return;
        await this.client.remove("sandbox", entry.ref, current.version);

        return;
      }

      throw cause;
    }
  }
}

function asCloudError(cause: unknown): StateClientError {
  return cause instanceof StateClientError
    ? cause
    : new StateClientError("REFUSED", cause instanceof Error ? cause.message : String(cause));
}

function cloudPrecheckError(
  cause: unknown,
  action: "register" | LifecyclePrecheckAction,
  name: string | undefined,
  usingOidc = false,
): BeachsideError {
  const error = asCloudError(cause);

  if (error.code === "INTERRUPTED")
    return new BeachsideError("WAIT_ABORTED", "Waiting stopped before submission", "none");

  if (usingOidc && error.errorCode === "ambiguous_org")
    return new BeachsideError(
      "CONFLICT",
      "Multiple Beachside Cloud orgs match this repository; set BEACHSIDE_ORG or `cloud.org` to choose one",
      "none",
    );

  if (usingOidc && error.errorCode === "workflow_not_trusted")
    return new BeachsideError(
      "FORBIDDEN",
      "This GitHub Actions workflow is not trusted by Beachside Cloud; add it on the Credentials page, set BEACHSIDE_TOKEN, or turn Beachside Cloud sync off with `cloud: false`",
      "none",
    );

  if (usingOidc && error.code === "NOT_FOUND")
    return new BeachsideError(
      "NOT_FOUND",
      error.detail
        ? `Beachside Cloud org or OIDC endpoint not found (${error.detail}); check BEACHSIDE_ORG, \`cloud.org\`, and BEACHSIDE_CLOUD_URL`
        : "Beachside Cloud org or OIDC endpoint not found (404); check BEACHSIDE_ORG, `cloud.org`, and BEACHSIDE_CLOUD_URL",
      "none",
    );

  if (error.code === "CONFLICT")
    return new BeachsideError(
      "CONFLICT",
      action === "register" && name
        ? `Sandbox name ${name} is already in use in Beachside Cloud`
        : `Beachside Cloud rejected ${action}${name ? ` for ${name}` : ""} due to a conflict (${cloudCause(error)})`,
      "none",
    );

  if (error.code === "UNAUTHENTICATED")
    return new BeachsideError(
      "UNAUTHENTICATED",
      usingOidc
        ? "Beachside Cloud refused GitHub Actions OIDC authentication; check `permissions: { id-token: write }`, set BEACHSIDE_TOKEN, or turn Beachside Cloud sync off with `cloud: false`"
        : "Beachside Cloud refused the token; check BEACHSIDE_TOKEN, or turn Beachside Cloud sync off with `cloud: false`",
      "none",
    );

  if (error.code === "FORBIDDEN")
    return new BeachsideError(
      "FORBIDDEN",
      `Beachside Cloud refused ${action === "register" ? "the sandbox" : action}${name ? ` (${name})` : ""} (${cloudCause(error)})`,
      "none",
    );

  if (error.code === "NOT_FOUND")
    return new BeachsideError(
      "NOT_FOUND",
      `Beachside Cloud could not find the org or sandbox (${cloudCause(error)})`,
      "none",
    );

  if (error.retryable)
    return new BeachsideError(
      "UNAVAILABLE",
      `Beachside Cloud is unreachable (${cloudCause(error)}); try again later, or turn Beachside Cloud sync off with \`cloud: false\``,
      "none",
    );

  if (error.errorCode === "sandbox_limit")
    return new BeachsideError(
      "LIMIT_REACHED",
      error.detail ?? "Org sandbox limit reached (limits.maxSandboxes)",
      "none",
    );

  return new BeachsideError(
    "CLOUD_REFUSED",
    `Beachside Cloud refused ${action === "register" ? "the sandbox" : action}${name ? ` (${name})` : ""} (${cloudCause(error)})`,
    "none",
  );
}

function cloudWriteFailedError(
  action: CloudWriteAction,
  name: string,
  cloudId: string,
  provider: string,
  box: AdapterSandbox,
  cause: unknown,
  operationReference?: RecoveryReference,
): BeachsideError {
  const error = asCloudError(cause);
  const reason = cloudCause(error);

  const message =
    action === "destroy"
      ? `Sandbox ${name} (${cloudId}) was destroyed on ${provider} (${box.id}), but Beachside Cloud could not delete its record (${reason}); do not blindly retry destroy — run \`beachside rm --force ${name}\` or archive ${cloudId} in Beachside Cloud`
      : action === "suspend" || action === "resume"
        ? `Sandbox ${name} (${cloudId}) was ${action === "suspend" ? "suspended" : "resumed"} on ${provider} (${box.id}), but Beachside Cloud could not record the status change (${reason}); do not blindly retry — inspect and reconcile the Cloud record`
        : `Sandbox ${name} (${cloudId}) was ${CREATE_ACTION_VERB[action]} on ${provider} (${box.id}), but Beachside Cloud could not record it (${reason}); do not blindly retry ${action} — reconcile the Cloud record or clean up using the sandbox reference`;

  let reference: RecoveryReference | undefined;

  if (operationReference) {
    if (
      operationReference.sandboxId === box.id &&
      (!box.reference || operationReference.sandboxReference === box.reference)
    ) {
      reference = operationReference;
    } else {
      reference = Object.freeze({
        ...operationReference,
        sandboxId: box.id,
        ...(box.reference && { sandboxReference: box.reference }),
      });

      if (certifiedRecoveryAvailable(operationReference)) certifyRecoveryReference(reference);
    }
  }

  return new BeachsideError("CLOUD_WRITE_FAILED", message, "applied", undefined, reference);
}

/** The connection's sync, or null when it is off or no static token, CLI login session, or opted-in GitHub Actions OIDC is available. */
export function cloudSync(
  option: boolean | CloudSyncOptions | undefined,
  provider: string,
  signal?: AbortSignal,
  cliSession?: CliCloudSession | null,
): CloudSync | null {
  if (option === false) return null;
  const cloudOption = option === undefined || option === true ? undefined : option;
  const env = environment();

  const reportingDisabled = Boolean(
    cloudOption?.reportingDisabled || cloudReportingDisabledReason(env),
  );

  if (reportingDisabled && !cloudOption?.client) return null;

  const syncModeOptions = {
    syncEnabled: cloudOption?.sync !== false,
    reportingDisabled,
    autoGuestTrace: !reportingDisabled && cloudOption?.autoGuestTrace !== false,
    ...(cloudOption?.orgTraceDefault !== undefined && {
      orgTraceDefault: cloudOption.orgTraceDefault,
    }),
    ...(cloudOption?.onTraceToken && { onTraceToken: cloudOption.onTraceToken }),
  };

  const seedKnown = (sync: CloudSync) => {
    for (const known of cloudOption?.knownSandboxes ?? []) sync.seedKnownSandbox(known);

    return sync;
  };

  const configuredTracesUrl = reportingDisabled
    ? undefined
    : (cloudOption?.tracesUrl ?? (env.BEACHSIDE_TRACES_URL || undefined));

  if (cloudOption?.client) {
    const client = cloudOption.client;
    const url = cloudOption.url ? cloudOrigin(cloudOption.url) : client.url;

    let orgSettingsPromise: Promise<Awaited<ReturnType<StateClient["orgSettings"]>>> | undefined;
    let orgSettingsFailure: { cause: unknown; untilMs: number } | undefined;

    const loadOrgSettings = (callSignal?: AbortSignal) => {
      if (callSignal?.aborted) {
        return Promise.reject(
          new StateClientError("INTERRUPTED", "The call to Beachside Cloud was interrupted"),
        );
      }

      if (!orgSettingsPromise) {
        if (orgSettingsFailure && Date.now() < orgSettingsFailure.untilMs) {
          return Promise.reject(orgSettingsFailure.cause);
        }

        orgSettingsFailure = undefined;

        orgSettingsPromise = client.orgSettings().catch((cause) => {
          orgSettingsPromise = undefined;

          const interrupted =
            signal?.aborted || (cause instanceof StateClientError && cause.code === "INTERRUPTED");

          if (!interrupted) {
            orgSettingsFailure = { cause, untilMs: Date.now() + FAILURE_CACHE_MS };
          }

          throw cause;
        });
      }

      return raceSignal(orgSettingsPromise, callSignal);
    };

    return seedKnown(
      new CloudSync(
        client,
        provider,
        undefined,
        cloudOption.onTraceWarning,
        url,
        configuredTracesUrl,
        async (callSignal) => (await loadOrgSettings(callSignal)).body.trace !== false,
        syncModeOptions,
      ),
    );
  }

  const token = cloudOption?.token ?? env.BEACHSIDE_TOKEN;

  const validateRetryOptions = () => {
    const retries = cloudOption?.retries ?? 2;
    const timeoutMs = cloudOption?.timeoutMs ?? 4000;

    if (!Number.isSafeInteger(retries) || retries < 0 || retries > 10)
      throw new BeachsideError(
        "INVALID_ARGUMENT",
        "cloud.retries must be a whole number from 0 to 10",
      );

    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
      throw new BeachsideError(
        "INVALID_ARGUMENT",
        "cloud.timeoutMs must be a positive whole number",
      );

    return { retries, timeoutMs };
  };

  if (token) {
    const { retries, timeoutMs } = validateRetryOptions();
    const url = cloudOrigin(cloudOption?.url ?? (env.BEACHSIDE_CLOUD_URL || DEFAULT_CLOUD_URL));

    let tokenInfoPromise: Promise<Awaited<ReturnType<StateClient["tokenInfo"]>>> | undefined;
    let tokenInfoFailure: { cause: unknown; untilMs: number } | undefined;

    const loadTokenInfo = (callSignal?: AbortSignal) => {
      if (callSignal?.aborted) {
        return Promise.reject(
          new StateClientError("INTERRUPTED", "The call to Beachside Cloud was interrupted"),
        );
      }

      if (!tokenInfoPromise) {
        if (tokenInfoFailure && Date.now() < tokenInfoFailure.untilMs) {
          return Promise.reject(tokenInfoFailure.cause);
        }

        tokenInfoFailure = undefined;

        // Run shared lookup with the client-level signal only so one caller's abort never cancels others.
        tokenInfoPromise = client.tokenInfo().catch((cause) => {
          tokenInfoPromise = undefined;

          const interrupted =
            signal?.aborted || (cause instanceof StateClientError && cause.code === "INTERRUPTED");

          if (!interrupted) {
            tokenInfoFailure = { cause, untilMs: Date.now() + FAILURE_CACHE_MS };
          }

          throw cause;
        });
      }

      return raceSignal(tokenInfoPromise, callSignal);
    };

    const client: StateClient = new StateClient({
      url,
      findOrg: async (callSignal) => (await loadTokenInfo(callSignal)).org.id,
      token: () => token,
      retry: { attempts: retries + 1, timeoutMs },
      ...(cloudOption?.onRetry && { onRetry: cloudOption.onRetry }),
      ...(cloudOption?.fetch && { fetch: cloudOption.fetch }),
      ...(signal && { signal }),
    });

    return seedKnown(
      new CloudSync(
        client,
        provider,
        undefined,
        cloudOption?.onTraceWarning,
        url,
        configuredTracesUrl,
        async (callSignal) => (await loadTokenInfo(callSignal)).traceDefault !== false,
        syncModeOptions,
      ),
    );
  }

  if (cliSession) {
    const { retries, timeoutMs } = validateRetryOptions();

    const client: StateClient = new StateClient({
      url: cliSession.url,
      org: cliSession.org,
      token: () => cliSession.token,
      retry: { attempts: retries + 1, timeoutMs },
      ...(cloudOption?.onRetry && { onRetry: cloudOption.onRetry }),
      ...(cloudOption?.fetch && { fetch: cloudOption.fetch }),
      ...(signal && { signal }),
    });

    let orgSettingsPromise: Promise<Awaited<ReturnType<StateClient["orgSettings"]>>> | undefined;
    let orgSettingsFailure: { cause: unknown; untilMs: number } | undefined;

    const loadOrgSettings = (callSignal?: AbortSignal) => {
      if (callSignal?.aborted) {
        return Promise.reject(
          new StateClientError("INTERRUPTED", "The call to Beachside Cloud was interrupted"),
        );
      }

      if (!orgSettingsPromise) {
        if (orgSettingsFailure && Date.now() < orgSettingsFailure.untilMs) {
          return Promise.reject(orgSettingsFailure.cause);
        }

        orgSettingsFailure = undefined;

        // Run shared lookup with the client-level signal only so one caller's abort never cancels others.
        orgSettingsPromise = client.orgSettings().catch((cause) => {
          orgSettingsPromise = undefined;

          const interrupted =
            signal?.aborted || (cause instanceof StateClientError && cause.code === "INTERRUPTED");

          if (!interrupted) {
            orgSettingsFailure = { cause, untilMs: Date.now() + FAILURE_CACHE_MS };
          }

          throw cause;
        });
      }

      return raceSignal(orgSettingsPromise, callSignal);
    };

    return seedKnown(
      new CloudSync(
        client,
        provider,
        undefined,
        cloudOption?.onTraceWarning,
        cliSession.url,
        configuredTracesUrl,
        async (callSignal) => (await loadOrgSettings(callSignal)).body.trace !== false,
        syncModeOptions,
      ),
    );
  }

  if (cloudOption?.githubActionsOidc === false) return null;
  const org = cloudOption?.org?.trim() || env.BEACHSIDE_ORG?.trim() || undefined;
  const cloudEnvOptIn = isBeachsideCloudEnvEnabled(env);

  const oidcOptIn = Boolean(option === true || cloudOption !== undefined || org || cloudEnvOptIn);

  if (!oidcOptIn) return null;

  const explicit = oidcOptIn;

  if (!isGitHubActionsOidcAvailable(env)) {
    if (cloudOption?.githubActionsOidc === true || org)
      throw new BeachsideError(
        "UNAUTHENTICATED",
        org
          ? `Beachside Cloud org (${org}) is configured, but GitHub Actions OIDC is not available (set BEACHSIDE_TOKEN or add \`permissions: { id-token: write }\`)`
          : "GitHub Actions OIDC is not available (ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN must be set with `permissions: { id-token: write }`)",
      );

    return null;
  }

  const url = cloudOrigin(cloudOption?.url ?? (env.BEACHSIDE_CLOUD_URL || DEFAULT_CLOUD_URL));

  const { retries, timeoutMs } = validateRetryOptions();

  const oidc = createGitHubOidcTokenProvider({
    url,
    ...(org && { org }),
    env,
    retry: { attempts: retries + 1, timeoutMs },
    ...(cloudOption?.onRetry && { onRetry: cloudOption.onRetry }),
    ...(cloudOption?.fetch && { fetch: cloudOption.fetch }),
    ...(signal && { signal }),
  });

  const client = new StateClient({
    url,
    findOrg: (callSignal) => oidc.orgId(callSignal),
    token: (callSignal) => oidc.token(callSignal),
    cacheToken: false,
    retry: { attempts: retries + 1, timeoutMs },
    ...(cloudOption?.onRetry && { onRetry: cloudOption.onRetry }),
    ...(cloudOption?.fetch && { fetch: cloudOption.fetch }),
    ...(signal && { signal }),
  });

  return seedKnown(
    new CloudSync(
      client,
      provider,
      { provider: oidc, explicit },
      cloudOption?.onTraceWarning,
      url,
      configuredTracesUrl,
      undefined,
      syncModeOptions,
    ),
  );
}

export type SandboxTraceContext = {
  traceDisabled?: boolean;
  customOtel?: boolean;
  networkPolicy?: string;
};

/**
 * The cloud record of each sandbox created or forked here, by the provider's identity for it, so
 * a handle reopened with `sandboxes.get` on the same client finds the record too.
 */
type Tracked = {
  sync: CloudSync;
  id: string;
  ref: string;
  name: string;
  record?: StateRecordPayload;
  version?: string;
  traceContext?: SandboxTraceContext;
};

/** Sandboxes without a provider reference, which cannot be reopened anyway. */
const trackedHandles = new WeakMap<AdapterSandbox, Tracked>();

/** Reopened sandboxes explicitly opted out of Cloud tracking via `sandboxes.get(ref, { cloud: false })`. */
const untrackedHandles = new WeakSet<AdapterSandbox>();

function asAdapterSandbox(box: SandboxHandle): AdapterSandbox {
  // SAFETY: Every SDK SandboxHandle returned by Beachside is an AdapterSandbox instance.
  return box as AdapterSandbox;
}

/** Mark a sandbox handle as explicitly opted out of Beachside Cloud tracking. */
export function markSandboxUntracked(box: SandboxHandle): void {
  const adapterBox = asAdapterSandbox(box);
  untrackedHandles.add(adapterBox);
  const sync = adapterBox.syncClient;
  const key = referenceIdentity(adapterBox.reference);

  if (sync && key) sync.tracked.delete(key);
  trackedHandles.delete(adapterBox);
}

/** Seed in-memory Cloud tracking on a sandbox handle without performing a Cloud state write. */
export function trackSandboxHandle(
  box: SandboxHandle,
  info: {
    id: string;
    ref: string;
    name: string;
    record?: StateRecordPayload;
    version?: string;
  },
): void {
  const adapterBox = asAdapterSandbox(box);

  if (!adapterBox.syncClient) return;
  seedTrackedSandbox(adapterBox, adapterBox.syncClient, info);
}

/** Per-sandbox trace context captured at create/restore/fork, even when Cloud sync is off. */
const sandboxTraceContexts = new WeakMap<AdapterSandbox, SandboxTraceContext>();

export function setSandboxTraceContext(box: AdapterSandbox, context: SandboxTraceContext): void {
  sandboxTraceContexts.set(box, context);
  const entry = trackedEntry(box);

  if (entry) entry.traceContext = context;
}

export function getSandboxTraceContext(box: AdapterSandbox): SandboxTraceContext | undefined {
  return (
    sandboxTraceContexts.get(box) ??
    trackedEntry(box)?.traceContext ??
    box.syncClient?.knownTraceContext(box.reference)
  );
}

function canonicalReferenceScope(scope: SandboxReference["scope"]) {
  return {
    authority: { kind: scope.authority.kind, id: scope.authority.id },
    partition: Object.fromEntries(
      Object.entries(scope.partition).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
}

function referenceIdentity(reference: SandboxReference | null): string | null {
  return reference
    ? JSON.stringify([
        reference.provider,
        canonicalReferenceScope(reference.scope),
        reference.nativeId,
      ])
    : null;
}

export function trackSandbox(
  box: AdapterSandbox,
  sync: CloudSync,
  registration: CloudRegistration,
): Tracked {
  const record: StateRecordPayload = registration.fields
    ? { ...registration.fields, ...registration.record }
    : registration.record;

  return seedTrackedSandbox(box, sync, {
    id: registration.id,
    ref: registration.ref,
    name: registration.record.name,
    record,
    version: registration.version,
  });
}

/** Seed in-memory tracking for an existing Cloud sandbox without performing a Cloud state write. */
export function seedTrackedSandbox(
  box: AdapterSandbox,
  sync: CloudSync,
  info: {
    id: string;
    ref: string;
    name: string;
    record?: StateRecordPayload;
    version?: string;
  },
): Tracked {
  untrackedHandles.delete(box);
  const key = referenceIdentity(box.reference);

  const entry: Tracked = {
    sync,
    id: info.id,
    ref: info.ref,
    name: info.name,
    ...(info.record !== undefined && { record: info.record }),
    ...(info.version !== undefined && { version: info.version }),
  };

  if (key) {
    sync.clearLookupMiss(key);
    sync.tracked.set(key, entry);
  } else trackedHandles.set(box, entry);

  return entry;
}

function trackedEntry(box: AdapterSandbox): Tracked | undefined {
  if (untrackedHandles.has(box)) return undefined;
  const sync = box.syncClient;

  if (!sync) return undefined;
  const key = referenceIdentity(box.reference);

  return key ? sync.tracked.get(key) : trackedHandles.get(box);
}

/** Full Beachside Cloud tracking metadata for a sandbox handle. */
export type TrackedSandboxInfo = {
  id: string;
  ref: string;
  name: string;
  record?: StateRecordPayload;
  version?: string;
};

/** The Beachside Cloud sandbox id recorded for `box` when created through this client, if any. */
export function trackedSandboxRef(box: AdapterSandbox): string | undefined {
  return trackedEntry(box)?.id;
}

/** Full Beachside Cloud tracking metadata for `box`, if tracked by this client. */
export function trackedSandboxInfo(box: SandboxHandle): TrackedSandboxInfo | undefined {
  const entry = trackedEntry(asAdapterSandbox(box));

  if (!entry) return undefined;

  return {
    id: entry.id,
    ref: entry.ref,
    name: entry.name,
    ...(entry.record !== undefined && { record: entry.record }),
    ...(entry.version !== undefined && { version: entry.version }),
  };
}

/** Resolve and cache the Beachside Cloud record for a reopened sandbox, failing open on errors. */
export async function resolveTrackedSandbox(
  box: AdapterSandbox,
  signal?: AbortSignal,
): Promise<Tracked | undefined> {
  if (untrackedHandles.has(box)) return undefined;
  const existing = trackedEntry(box);

  if (existing) return existing;

  const sync = box.syncClient;

  if (!sync || !box.reference) return undefined;

  return sync.lookupByReference(box.reference, signal);
}

/**
 * Pre-checks Beachside Cloud before a provider mutation (`destroy`, `suspend`, `resume`) so an
 * unreachable or refusing Cloud fails with `effect: "none"` before touching the provider.
 */
export async function precheckSandboxCloud(
  box: AdapterSandbox,
  action: LifecyclePrecheckAction,
  signal?: AbortSignal,
): Promise<CloudPrecheckResult | undefined> {
  if (untrackedHandles.has(box)) return undefined;
  let entry = trackedEntry(box);

  if (!entry) {
    const sync = box.syncClient;

    if (!sync || !sync.syncEnabled || !box.reference) return undefined;

    entry = await sync.lookupByReference(box.reference, signal, { strict: true, action });

    if (!entry) return undefined;
  }

  if (!entry.sync.syncEnabled) return undefined;

  return entry.sync.precheck(entry, action, signal);
}

/** After a confirmed suspend or resume: authoritatively update Beachside Cloud via CAS. */
export async function sandboxLifecycle(
  box: AdapterSandbox,
  status: "suspended" | "created",
  precheck?: CloudPrecheckResult,
  operationReference?: RecoveryReference,
): Promise<void> {
  const entry = precheck?.entry ?? trackedEntry(box);

  if (!entry || !entry.sync.syncEnabled) return;

  const baseRecord = precheck?.record ?? entry.record;
  const version = precheck?.version ?? entry.version;

  if (!baseRecord || !version) return;

  const nextReference = observedReference(box.reference);

  if (
    baseRecord.status === status &&
    JSON.stringify(baseRecord.reference ?? null) === JSON.stringify(nextReference)
  )
    return;

  const nextRecord: StoredSandboxRecord = {
    ...baseRecord,
    status,
    reference: nextReference,
  };

  try {
    const updated = await entry.sync.changed(entry.ref, nextRecord, version, entry.id);
    entry.record = updated.record;
    entry.version = updated.version;
  } catch (cause) {
    throw cloudWriteFailedError(
      status === "suspended" ? "suspend" : "resume",
      entry.name,
      entry.id,
      entry.sync.provider,
      box,
      cause,
      operationReference,
    );
  }
}

/** The sandbox's size and region, read best-effort: a failed or slow inspect falls back to the requested size. */
async function observeUsage(
  box: AdapterSandbox,
  sync: CloudSync,
  region: string | undefined,
): Promise<SandboxUsage> {
  const observed = await internalMethod(box.inspect)({ signal: AbortSignal.timeout(5000) })
    .then((info) => info.resources)
    .catch(() => null);

  return sandboxUsage({
    observed,
    requested: sync.requested?.resources,
    reference: box.reference,
    region: region ?? sync.requested?.region,
  });
}

/** After a confirmed destroy: authoritatively delete the sandbox's Cloud record. */
export async function untrackSandbox(
  box: AdapterSandbox,
  precheck?: CloudPrecheckResult,
  operationReference?: RecoveryReference,
): Promise<void> {
  if (untrackedHandles.has(box)) return;
  const sync = box.syncClient;

  if (!sync) return;
  const key = referenceIdentity(box.reference);
  const entry = precheck?.entry ?? (key ? sync.tracked.get(key) : trackedHandles.get(box));

  if (!entry) return;

  if (key) sync.tracked.delete(key);
  else trackedHandles.delete(box);
  entry.sync.evictTraceToken(entry.id);

  if (!entry.sync.syncEnabled || precheck?.present === false) return;

  try {
    await entry.sync.removed(entry, precheck?.version ?? entry.version);
  } catch (cause) {
    throw cloudWriteFailedError(
      "destroy",
      entry.name,
      entry.id,
      entry.sync.provider,
      box,
      cause,
      operationReference,
    );
  }
}

export type SyncedCreateOutcome = {
  box: AdapterSandbox;
  operationReference?: RecoveryReference;
};

/** Register, create, confirm via CAS: `failed` when the provider refused, `unknown` when it may exist. */
export async function syncedCreate(
  sync: CloudSync | null | undefined,
  request:
    | {
        name?: string;
        labels?: Record<string, string>;
        region?: string;
        cloud?: SandboxCreateCloudOptions;
      }
    | undefined,
  signal: AbortSignal | undefined,
  create: (registration: CloudRegistration | null) => Promise<SyncedCreateOutcome>,
  action: SyncedCreateAction = "create",
  onUsage?: (usage: SandboxUsage) => void,
): Promise<AdapterSandbox> {
  if (request?.name !== undefined) validateSandboxName(request.name);

  if (request?.cloud === false) {
    const { box } = await create(null);
    markSandboxUntracked(box);

    return box;
  }

  if (!sync || !sync.syncEnabled) return (await create(null)).box;

  // An abandoned create leaves no record behind.
  if (signal?.aborted)
    throw new BeachsideError("WAIT_ABORTED", "Waiting stopped before submission", "none");

  const registration = await sync.register(
    {
      name: request?.name,
      labels: request?.labels,
      ...(request?.cloud?.fields && { fields: request.cloud.fields }),
    },
    signal,
  );

  if (!registration) return (await create(null)).box;
  let outcome: SyncedCreateOutcome;

  try {
    outcome = await create(registration);
  } catch (error) {
    const refused = error instanceof BeachsideError && error.effect === "none";

    if (refused) {
      await sync.settle(registration, "failed").catch(() => undefined);
    } else {
      let sandboxRef: SandboxReference | null = null;
      let recovery: RecoveryReference | undefined;

      if (error instanceof BeachsideError) {
        if (error.outcome && "sandbox" in error.outcome && error.outcome.sandbox) {
          sandboxRef = error.outcome.sandbox;
        } else if (error.reference?.sandboxReference) {
          sandboxRef = error.reference.sandboxReference;
        }

        if (error.reference) recovery = error.reference;
      }

      await sync
        .settle(registration, "unknown", sandboxRef, undefined, recovery ? { recovery } : undefined)
        .catch(() => undefined);
    }

    throw error;
  }

  const { box, operationReference } = outcome;
  const entry = trackSandbox(box, sync, registration);
  const usage = await observeUsage(box, sync, request?.region);
  onUsage?.(usage);

  try {
    const settled = await sync.settle(registration, "created", box.reference, usage);
    entry.record = settled.record;
    entry.version = settled.version;
  } catch (cause) {
    throw cloudWriteFailedError(
      action,
      registration.record.name,
      registration.id,
      sync.provider,
      box,
      cause,
      operationReference,
    );
  }

  return box;
}
