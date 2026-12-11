import {
  DEFAULT_CLOUD_URL,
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
  type ObservedSandboxRecord,
  type SandboxUsage,
  type StateRecordPayload,
} from "./reporting";
import { BeachsideError } from "./resource";
import type { SandboxReference } from "@beachside/adapter";
import { z } from "zod";
import type { AdapterSandbox } from "./adapter-direct";
import { internalMethod } from "./observability";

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
  /** Called when an update could not be delivered and is kept to resend with the next cloud call. */
  onPending?: (event: CloudPendingEvent) => void;
  /** Called when `trace: true` cannot mint an ingest token or runs on a restricted network. */
  onTraceWarning?: (message: string) => void;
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
   * Whether the SDK automatically injects guest OTLP env vars on implicit create/restore/exec/process.
   * Defaults to `true`. Set `false` when the host (such as the CLI) manages guest env itself.
   */
  autoGuestTrace?: boolean;
};

export type CloudPendingEvent = {
  ref: string;
  name: string;
  op: "put" | "delete";
  /** The status the cloud should show once the update arrives; absent for a delete. */
  status?: ObservedSandboxRecord["status"];
  cause: StateClientError;
  /** Updates this connection holds, this one included. */
  pending: number;
};

type StoredSandboxRecord = StateRecordPayload & { status: ObservedSandboxRecord["status"] };

type Pending = {
  name: string;
  op: "put" | "delete";
  record?: StoredSandboxRecord;
  version?: string;
};

export type CloudRegistration = { id: string; ref: string; record: ObservedSandboxRecord };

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
    })
    .optional(),
});

/** Resolved local `beachside login` session from `~/.config/beachside/beachside.json`. */
export type CliCloudSession = {
  url: string;
  token: string;
  org: string;
  trace?: boolean;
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

const RecordName = /^[a-z0-9][a-z0-9-]{0,62}$/;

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

/** Register-first creates, confirms and deletes after destroy, with updates kept in memory. */
export class CloudSync {
  private readonly pending = new Map<string, Pending>();
  readonly tracked = new Map<string, Tracked>();
  private readonly knownContexts = new Map<string, SandboxTraceContext>();
  private readonly traceTokens = new Map<string, CachedTraceToken>();
  private readonly lookupMisses = new Map<string, number>();
  private oidcState: "pending" | "active" | "disabled";
  private orgTraceDefault: boolean | undefined;
  private orgTraceFailureUntilMs = 0;
  readonly syncEnabled: boolean;
  readonly autoGuestTrace: boolean;
  /** The size and region the connection's config asks for; reported when the sandbox's own are unknown. */
  requested?: Requested;

  constructor(
    private readonly client: StateClient,
    private readonly provider: string,
    private readonly onPending?: (event: CloudPendingEvent) => void,
    private readonly oidc?: OidcMode,
    private readonly onTraceWarning?: (message: string) => void,
    readonly cloudUrl?: string,
    readonly tracesUrl?: string,
    private readonly loadTokenTraceDefault?: (signal?: AbortSignal) => Promise<boolean>,
    options: { syncEnabled?: boolean; autoGuestTrace?: boolean; orgTraceDefault?: boolean } = {},
  ) {
    this.oidcState = oidc && !oidc.explicit ? "pending" : "active";
    this.syncEnabled = options.syncEnabled !== false;
    this.autoGuestTrace = options.autoGuestTrace !== false;
    this.orgTraceDefault = options.orgTraceDefault;
  }

  /** Seed known sandbox metadata from a caller (e.g. CLI store) to avoid `/fleet` lookups on reopen. */
  seedKnownSandbox(known: KnownCloudSandbox): void {
    const key = identity(known.reference);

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
    const key = identity(reference);

    return key ? this.knownContexts.get(key) : undefined;
  }

  /** Drop in-memory tracked sandbox references and cached trace tokens when the owning client closes. */
  clearTracked(): void {
    this.tracked.clear();
    this.knownContexts.clear();
    this.traceTokens.clear();
    this.lookupMisses.clear();
  }

  /** Remove any cached miss entry when a sandbox is freshly tracked. */
  clearLookupMiss(key: string): void {
    this.lookupMisses.delete(key);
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
  async isOrgTracingEnabled(signal?: AbortSignal): Promise<boolean> {
    if (this.oidcState === "disabled") return false;

    if (this.orgTraceDefault !== undefined) return this.orgTraceDefault;

    if (Date.now() < this.orgTraceFailureUntilMs) return true;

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

        return true;
      }
    }

    if (this.loadTokenTraceDefault) {
      try {
        this.orgTraceDefault = await this.loadTokenTraceDefault(signal);
        this.orgTraceFailureUntilMs = 0;

        return this.orgTraceDefault;
      } catch {
        if (!signal?.aborted) this.orgTraceFailureUntilMs = Date.now() + FAILURE_CACHE_MS;

        return true;
      }
    }

    return true;
  }

  /**
   * Best-effort lookup of a reopened sandbox in the org's fleet by provider reference so
   * `trackedSandboxRef(box)` resolves, `beachside.sandbox.id` is stamped on spans, and guest
   * tokens are minted with `{ sandboxId }`. Fails open and returns `undefined` on any error.
   */
  async lookupByReference(
    reference: SandboxReference,
    signal?: AbortSignal,
  ): Promise<Tracked | undefined> {
    if (this.oidcState === "disabled") return undefined;
    const key = identity(reference);

    if (!key) return undefined;
    const existing = this.tracked.get(key);

    if (existing) return existing;

    const missUntil = this.lookupMisses.get(key);

    if (missUntil !== undefined) {
      if (Date.now() < missUntil) return undefined;
      this.lookupMisses.delete(key);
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
          { ...(signal && { signal }), retry: { attempts: 1 }, quiet: true },
        );

        for (const row of fleet.sandboxes) {
          if (row.reference && identity(row.reference) === key) {
            const entry: Tracked = {
              sync: this,
              id: row.id,
              ref: row.ref,
              name: row.name,
            };

            this.tracked.set(key, entry);

            return entry;
          }
        }

        if (!fleet.nextCursor || fleet.nextCursor === cursor) break;
        cursor = fleet.nextCursor;
      }

      if (!signal?.aborted) this.recordLookupMiss(key);
    } catch (cause) {
      if (isGitHubOidcNotTrustedError(cause)) this.oidcState = "disabled";
      else if (!signal?.aborted) this.recordLookupMiss(key);
    }

    return undefined;
  }

  private recordLookupMiss(key: string): void {
    if (this.lookupMisses.has(key)) {
      this.lookupMisses.delete(key);
    } else {
      while (this.lookupMisses.size >= MAX_CACHED_LOOKUP_MISSES) {
        const oldest = this.lookupMisses.keys().next().value;

        if (oldest === undefined) break;
        this.lookupMisses.delete(oldest);
      }
    }

    this.lookupMisses.set(key, Date.now() + FAILURE_CACHE_MS);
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
    input: { sandboxId?: string; ttlSeconds?: number; refresh?: boolean } = {},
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

    const minted = await this.client.mintTraceToken(input, signal ? { signal } : undefined);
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

    return minted;
  }

  /** Held updates, by ref; resent with this connection's next cloud call. */
  pendingUpdates(): ReadonlyMap<string, Readonly<Pending>> {
    return this.pending;
  }

  /**
   * Registers a `creating` record before anything happens at the provider. A cloud that cannot
   * be reached or refuses fails the create with effect `none`. Returns `null` when implicit
   * GitHub Actions OIDC auto-detection finds that the workflow is not trusted by Beachside Cloud.
   */
  async register(
    labels: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<CloudRegistration | null> {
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

        throw registrationError(cause, true);
      }
    }

    const ref = `sbx_${random(26)}`;
    const named = labels["beachside.name"];

    const record: ObservedSandboxRecord = {
      format: 1,
      kind: "sandbox",
      name: named && RecordName.test(named) ? named : `sdk-${random(8)}`,
      status: "creating",
      provider: ProviderName.test(this.provider) ? this.provider : "custom",
      createdAt: new Date().toISOString(),
      labels: boundedLabels(labels),
      reference: null,
    };

    const [registered] = await Promise.allSettled([
      this.client.register(ref, record, signal ? { signal } : undefined),
      this.resend(),
    ]);

    if (registered.status === "rejected")
      throw registrationError(registered.reason, Boolean(this.oidc));

    return { id: registered.value.id, ref, record };
  }

  /** Sends the create's outcome; one that cannot be delivered is held and reported. */
  async settle(
    registration: CloudRegistration,
    status: "created" | "failed" | "unknown",
    reference: SandboxReference | null = null,
    usage: SandboxUsage = {},
  ): Promise<ObservedSandboxRecord> {
    const record: ObservedSandboxRecord = {
      ...registration.record,
      ...usage,
      status,
      reference: observedReference(reference),
    };

    await this.deliver(registration.ref, { name: record.name, op: "put", record });

    return record;
  }

  /** Best-effort read of a sandbox's stored record and CAS version for lifecycle updates on reopened handles. */
  async fetchRecord(
    ref: string,
  ): Promise<{ record: StateRecordPayload; version: string } | undefined> {
    if (this.oidcState === "disabled") return undefined;

    try {
      const found = await this.client.getRecord("sandbox", ref, oneTry);

      return found ? { record: found.record, version: found.version } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Sends a confirmed suspend (`suspended`) or resume (`created`), so the cloud stops or starts counting. */
  async changed(
    ref: string,
    record: StoredSandboxRecord,
    version?: string,
  ): Promise<string | undefined> {
    return this.deliver(ref, {
      name: record.name,
      op: "put",
      record,
      ...(version && { version }),
    });
  }

  /** Deletes the record after the provider confirmed the destroy. */
  async removed(ref: string, name: string): Promise<void> {
    await this.deliver(ref, { name, op: "delete" });
  }

  private async send(ref: string, update: Pending, quiet = false): Promise<string | undefined> {
    if (update.op === "delete") {
      await this.client.remove("sandbox", ref, undefined, quiet ? oneTry : undefined);

      return undefined;
    }

    const written = await this.client.putRecord(
      "sandbox",
      ref,
      update.record!,
      update.version ? { version: update.version } : {},
      quiet ? oneTry : undefined,
    );

    return written.version;
  }

  private async deliver(ref: string, update: Pending): Promise<string | undefined> {
    const [sent] = await Promise.allSettled([this.send(ref, update), this.resend(ref)]);

    if (sent.status === "fulfilled") {
      this.pending.delete(ref);

      return sent.value;
    }

    const cause = asCloudError(sent.reason);
    const held = this.pending.get(ref);
    // A delete supersedes a put; otherwise the latest update wins.
    this.pending.set(ref, held?.op === "delete" ? held : update);

    try {
      this.onPending?.({
        ref,
        name: update.name,
        op: update.op,
        ...(update.record && { status: update.record.status }),
        cause,
        pending: this.pending.size,
      });
    } catch {
      // A failing callback must not fail the sandbox operation it reports on.
    }
  }

  /** One quiet attempt for each held update, apart from `skip`, which is being sent now. */
  private async resend(skip?: string): Promise<void> {
    await Promise.allSettled(
      [...this.pending].map(async ([ref, update]) => {
        if (ref === skip) return;
        await this.send(ref, update, true);

        if (this.pending.get(ref) === update) this.pending.delete(ref);
      }),
    );
  }
}

const oneTry = { retry: { attempts: 1 }, quiet: true };

function asCloudError(cause: unknown): StateClientError {
  return cause instanceof StateClientError
    ? cause
    : new StateClientError("REFUSED", cause instanceof Error ? cause.message : String(cause));
}

function registrationError(cause: unknown, usingOidc = false): BeachsideError {
  const error = asCloudError(cause);

  if (error.code === "INTERRUPTED")
    return new BeachsideError("WAIT_ABORTED", "Waiting stopped before submission", "none");

  if (usingOidc && error.errorCode === "ambiguous_org")
    return new BeachsideError(
      "CONFLICT",
      "Multiple Beachside Cloud orgs match this repository; set BEACHSIDE_ORG or `cloud.org` to choose one",
    );

  if (usingOidc && error.errorCode === "workflow_not_trusted")
    return new BeachsideError(
      "FORBIDDEN",
      "This GitHub Actions workflow is not trusted by Beachside Cloud; add it on the Credentials page, set BEACHSIDE_TOKEN, or turn Beachside Cloud sync off with `cloud: false`",
    );

  if (usingOidc && error.code === "NOT_FOUND")
    return new BeachsideError(
      "NOT_FOUND",
      error.detail
        ? `Beachside Cloud org or OIDC endpoint not found (${error.detail}); check BEACHSIDE_ORG, \`cloud.org\`, and BEACHSIDE_CLOUD_URL`
        : "Beachside Cloud org or OIDC endpoint not found (404); check BEACHSIDE_ORG, `cloud.org`, and BEACHSIDE_CLOUD_URL",
    );

  if (error.code === "UNAUTHENTICATED")
    return new BeachsideError(
      "UNAUTHENTICATED",
      usingOidc
        ? "Beachside Cloud refused GitHub Actions OIDC authentication; check `permissions: { id-token: write }`, set BEACHSIDE_TOKEN, or turn Beachside Cloud sync off with `cloud: false`"
        : "Beachside Cloud refused the token; check BEACHSIDE_TOKEN, or turn Beachside Cloud sync off with `cloud: false`",
    );

  if (error.retryable)
    return new BeachsideError(
      "UNAVAILABLE",
      `Beachside Cloud is unreachable (${cloudCause(error)}); try again later, or turn Beachside Cloud sync off with \`cloud: false\``,
    );

  return new BeachsideError(
    error.code === "FORBIDDEN" ? "FORBIDDEN" : "UNAVAILABLE",
    `Beachside Cloud refused the sandbox (${cloudCause(error)})`,
  );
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

  if (cloudReportingDisabledReason(env)) return null;

  const syncModeOptions = {
    syncEnabled: cloudOption?.sync !== false,
    autoGuestTrace: cloudOption?.autoGuestTrace !== false,
    ...(cloudOption?.orgTraceDefault !== undefined && {
      orgTraceDefault: cloudOption.orgTraceDefault,
    }),
  };

  const seedKnown = (sync: CloudSync) => {
    for (const known of cloudOption?.knownSandboxes ?? []) sync.seedKnownSandbox(known);

    return sync;
  };

  const configuredTracesUrl = cloudOption?.tracesUrl ?? (env.BEACHSIDE_TRACES_URL || undefined);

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
        cloudOption.onPending,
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
        cloudOption?.onPending,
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
        cloudOption?.onPending,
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
      cloudOption?.onPending,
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

function identity(reference: SandboxReference | null): string | null {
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
  return seedTrackedSandbox(box, sync, {
    id: registration.id,
    ref: registration.ref,
    name: registration.record.name,
  });
}

/** Seed in-memory tracking for an existing Cloud sandbox without performing a Cloud state write. */
export function seedTrackedSandbox(
  box: AdapterSandbox,
  sync: CloudSync,
  info: { id: string; ref: string; name: string },
): Tracked {
  const key = identity(box.reference);

  const entry: Tracked = {
    sync,
    id: info.id,
    ref: info.ref,
    name: info.name,
  };

  if (key) {
    sync.clearLookupMiss(key);
    sync.tracked.set(key, entry);
  } else trackedHandles.set(box, entry);

  return entry;
}

function trackedEntry(box: AdapterSandbox): Tracked | undefined {
  const sync = box.syncClient;

  if (!sync) return undefined;
  const key = identity(box.reference);

  return key ? sync.tracked.get(key) : trackedHandles.get(box);
}

/** The Beachside Cloud sandbox id recorded for `box` when created through this client, if any. */
export function trackedSandboxRef(box: AdapterSandbox): string | undefined {
  return trackedEntry(box)?.id;
}

/** Resolve and cache the Beachside Cloud record for a reopened sandbox, failing open on errors. */
export async function resolveTrackedSandbox(
  box: AdapterSandbox,
  signal?: AbortSignal,
): Promise<Tracked | undefined> {
  const existing = trackedEntry(box);

  if (existing) return existing;

  const sync = box.syncClient;

  if (!sync || !box.reference) return undefined;

  return sync.lookupByReference(box.reference, signal);
}

/** After a confirmed suspend or resume: report it, if the sandbox's record is tracked here. */
export async function sandboxLifecycle(
  box: AdapterSandbox,
  status: "suspended" | "created",
): Promise<void> {
  const entry = trackedEntry(box);

  if (!entry || !entry.sync.syncEnabled) return;

  if (!entry.record) {
    const hydrated = await entry.sync.fetchRecord(entry.ref);

    if (!hydrated) return;
    entry.record = hydrated.record;
    entry.version = hydrated.version;
  }

  if (entry.record.status === status) return;

  const nextRecord: StoredSandboxRecord = {
    ...entry.record,
    status,
    reference: observedReference(box.reference),
  };

  entry.record = nextRecord;
  const nextVersion = await entry.sync.changed(entry.ref, nextRecord, entry.version);

  if (nextVersion !== undefined) entry.version = nextVersion;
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

/** After a confirmed destroy: delete the sandbox's record, if one was made here. */
export async function untrackSandbox(box: AdapterSandbox): Promise<void> {
  const sync = box.syncClient;

  if (!sync) return;
  const key = identity(box.reference);
  const entry = key ? sync.tracked.get(key) : trackedHandles.get(box);

  if (!entry) return;

  if (key) sync.tracked.delete(key);
  else trackedHandles.delete(box);
  entry.sync.evictTraceToken(entry.id);

  if (entry.sync.syncEnabled) await entry.sync.removed(entry.ref, entry.name);
}

/** Register, create, confirm: `failed` when the provider refused, `unknown` when it may exist. */
export async function syncedCreate(
  sync: CloudSync | null | undefined,
  request: { labels?: Record<string, string>; region?: string } | undefined,
  signal: AbortSignal | undefined,
  create: (registration: CloudRegistration | null) => Promise<AdapterSandbox>,
): Promise<AdapterSandbox> {
  if (!sync || !sync.syncEnabled) return create(null);

  // An abandoned create leaves no record behind.
  if (signal?.aborted)
    throw new BeachsideError("WAIT_ABORTED", "Waiting stopped before submission", "none");
  const registration = await sync.register(request?.labels, signal);

  if (!registration) return create(null);
  let box: AdapterSandbox;

  try {
    box = await create(registration);
  } catch (error) {
    const refused = error instanceof BeachsideError && error.effect === "none";
    await sync.settle(registration, refused ? "failed" : "unknown");
    throw error;
  }

  const entry = trackSandbox(box, sync, registration);
  const usage = await observeUsage(box, sync, request?.region);

  entry.record = await sync.settle(registration, "created", box.reference, usage);

  return box;
}
