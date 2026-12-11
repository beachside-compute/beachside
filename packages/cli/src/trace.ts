import { AsyncLocalStorage } from "node:async_hooks";
import {
  buildTraceEnv,
  cloudCause,
  generateTraceParent,
  hasUserOtelEnv,
  isBeachsideCloudEnvEnabled,
  isGitHubActionsOidcAvailable,
  mergeTraceEnv,
  noteBuiltInRootSandboxId,
  resolveTraceEndpoints,
  restrictedNetworkWarning,
  runWithBuiltInRootSpan,
  StateClientError,
  updateBuiltInRootToken,
  type TraceEnv,
} from "beachside/reporting";
import { cloudConfig, cloudTraceTarget, reportingOff } from "./cloud-auth";
import { cloudOrigin, cloudUrl } from "./cloud-http";
import { cloudStateClient } from "./cloud-state";
import type { LoadedConfig } from "./config";
import type { OrgConfigState } from "./org-config";
import { describeError, registerSecret, usage } from "./output";
import type { Session } from "./session";

type TraceFlagReader = { bool(name: string): boolean };

/**
 * Environment overrides that suppress OpenTelemetry trace export for a single command when
 * `--no-trace` is passed on a sandbox whose sandbox-wide env already carries OTLP variables.
 */
export function disableTraceEnv(existing: Record<string, string> | undefined) {
  return {
    ...existing,
    OTEL_SDK_DISABLED: "true",
    OTEL_EXPORTER_OTLP_ENDPOINT: "",
    OTEL_EXPORTER_OTLP_HEADERS: "",
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "",
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: "",
    TRACEPARENT: "",
  };
}

/** Parse `--trace` / `--no-trace`; `undefined` when neither was passed. */
export function traceFlag(flags: TraceFlagReader): boolean | undefined {
  const on = flags.bool("trace");
  const off = flags.bool("no-trace");

  if (on && off) throw usage("Pass either --trace or --no-trace, not both");

  if (on) return true;

  if (off) return false;

  return undefined;
}

const TRACES_ON_VALUES = new Set(["1", "true", "on", "yes", "y"]);
const TRACES_OFF_VALUES = new Set(["0", "false", "off", "no", "n"]);

function envTraceSetting(env: Record<string, string | undefined>): boolean | undefined {
  const raw = env.BEACHSIDE_TRACES?.trim().toLowerCase();

  if (!raw) return undefined;

  if (TRACES_ON_VALUES.has(raw)) return true;

  if (TRACES_OFF_VALUES.has(raw)) return false;

  return undefined;
}

/**
 * Pure precedence resolver for hosted tracing:
 * CLI flag (`--trace` / `--no-trace`) > `BEACHSIDE_TRACES` env > profile `trace` > `beachside.json` `trace` > org Defaults `trace` (defaults to `true` when signed in) > false.
 */
export function resolveTraceSetting(input: {
  flag?: boolean;
  env?: Record<string, string | undefined>;
  profile?: { trace?: boolean } | null;
  config: LoadedConfig;
  org?: OrgConfigState;
}): boolean {
  if (input.flag !== undefined) return input.flag;

  const fromEnv = input.env ? envTraceSetting(input.env) : undefined;

  if (fromEnv !== undefined) return fromEnv;

  if (input.profile?.trace !== undefined) return input.profile.trace;

  if (input.config.value.trace !== undefined) return input.config.value.trace;

  if (input.org?.status === "loaded") return input.org.bundle.settings.body.trace !== false;

  return false;
}

/** Whether tracing was explicitly requested locally (flag, env, profile, or `beachside.json`). */
export async function isExplicitTrace(
  session: Session,
  flag: boolean | undefined,
  profile?: { trace?: boolean } | null,
): Promise<boolean> {
  if (flag === true) return true;

  if (flag === false) return false;

  const fromEnv = envTraceSetting(session.ctx.env);

  if (fromEnv !== undefined) return fromEnv;

  if (profile?.trace !== undefined) return profile.trace;

  const config = await session.config();

  return config.value.trace === true;
}

/**
 * True when this CLI invocation explicitly targets the local filesystem state store
 * (`--state-dir`, `BEACHSIDE_STATE_DIR`, or `"state": { "kind": "fs" }`), in which case
 * Beachside Cloud tracing is disabled completely.
 */
export async function usesLocalStateStore(session: Session): Promise<boolean> {
  const { flags, env } = session.ctx;

  if (flags.stateDir || env.BEACHSIDE_STATE_DIR) return true;

  const loaded = await session.config();

  return loaded.value.state?.kind === "fs";
}

/**
 * Merge guest OTLP trace env with user-supplied env.
 * Implicit (default-on) tracing backs off whenever the user already configured
 * `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_HEADERS` (on this call or at sandbox
 * creation). Explicit `--trace` overrides endpoint/headers/traceparent (forcing
 * `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`) while preserving caller-supplied
 * `OTEL_SERVICE_NAME`.
 */
export function applyGuestTraceEnv<V>(
  env: Readonly<Record<string, V>> | undefined,
  traceEnv: TraceEnv | null,
  options: { explicit: boolean; sandboxHasCustomOtel?: boolean },
): Record<string, V | string> | undefined {
  if (!traceEnv) return env ? { ...env } : undefined;

  if (!options.explicit && (options.sandboxHasCustomOtel || hasUserOtelEnv(env))) {
    return env ? { ...env } : undefined;
  }

  return mergeTraceEnv(env, traceEnv, options.explicit);
}

function warnLocalStateTracingSkipped(session: Session, flag: boolean | undefined): void {
  if (flag === true || (flag !== false && envTraceSetting(session.ctx.env) === true)) {
    session.noteOnce(
      "local_state_trace_skipped",
      "warning: tracing skipped — the local state store disables Beachside Cloud tracing; running untraced",
    );
  }
}

async function cloudReportingDisabledReason(session: Session): Promise<string | null> {
  const { env } = session.ctx;

  if (reportingOff(env)) return "BEACHSIDE_CLOUD_REPORTING=0";

  const loaded = await session.config();

  if (!env.BEACHSIDE_TOKEN?.trim() && loaded.value.cloud?.reporting === false)
    return "cloud.reporting=false";

  return null;
}

export type TraceStatus = {
  enabled: boolean;
  source:
    | "flag"
    | "env"
    | "profile"
    | "config"
    | "org_default"
    | "local_state"
    | "reporting_off"
    | "signed_out"
    | "missing_traces_url";
  reason: string;
  endpoint: string | null;
  host: string | null;
  reachable?: boolean;
  reachabilityError?: string;
};

/** Build a clickable Beachside Cloud trace URL when cloud URL and org slug are known. */
export function formatTraceUrl(cloudUrl: string, orgSlug: string, traceId: string): string {
  return `${cloudUrl.replace(/\/+$/, "")}/${encodeURIComponent(orgSlug)}/operations/traces/${traceId}`;
}

async function probeTraceEndpoint(
  endpoint: string,
  signal: AbortSignal,
): Promise<{ reachable: true } | { reachable: false; reachabilityError: string }> {
  try {
    const response = await fetch(endpoint, {
      method: "HEAD",
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });

    await response.body?.cancel?.().catch(() => undefined);

    return { reachable: true };
  } catch (cause) {
    return {
      reachable: false,
      reachabilityError: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

/**
 * Resolve effective tracing status, its deciding source/reason, and the target OTLP endpoint for
 * `beachside whoami` and `beachside doctor`.
 */
export async function resolveTraceStatus(
  session: Session,
  options: {
    flag?: boolean;
    profile?: { name?: string; trace?: boolean } | null;
    probe?: boolean;
    signedIn?: boolean;
    hasActiveOrg?: boolean;
  } = {},
): Promise<TraceStatus> {
  const { env } = session.ctx;

  if (await usesLocalStateStore(session)) {
    return {
      enabled: false,
      source: "local_state",
      reason: "local state store",
      endpoint: null,
      host: null,
    };
  }

  const loaded = await session.config();

  if (reportingOff(env)) {
    return {
      enabled: false,
      source: "reporting_off",
      reason: "BEACHSIDE_CLOUD_REPORTING=0",
      endpoint: null,
      host: null,
    };
  }

  if (!env.BEACHSIDE_TOKEN?.trim() && loaded.value.cloud?.reporting === false) {
    return {
      enabled: false,
      source: "reporting_off",
      reason: "cloud.reporting=false",
      endpoint: null,
      host: null,
    };
  }

  const fromEnv = envTraceSetting(env);

  let enabled: boolean | undefined;
  let source: TraceStatus["source"] | undefined;
  let reason: string | undefined;

  if (options.flag !== undefined) {
    enabled = options.flag;
    source = "flag";
    reason = options.flag ? "--trace" : "--no-trace";
  } else if (fromEnv !== undefined) {
    enabled = fromEnv;
    source = "env";
    reason = fromEnv
      ? "BEACHSIDE_TRACES"
      : `BEACHSIDE_TRACES=${env.BEACHSIDE_TRACES?.trim() ?? "0"}`;
  } else if (options.profile?.trace !== undefined) {
    enabled = options.profile.trace;
    source = "profile";
    reason = options.profile.name ? `profile ${options.profile.name}` : "profile";
  } else if (loaded.value.trace !== undefined) {
    enabled = loaded.value.trace;
    source = "config";
    reason = "beachside.json";
  }

  if (enabled === false && source && reason) {
    return { enabled: false, source, reason, endpoint: null, host: null };
  }

  const oidcOptedIn = Boolean(
    env.BEACHSIDE_ORG?.trim() ||
    isBeachsideCloudEnvEnabled(env) ||
    loaded.value.state?.kind === "cloud",
  );

  const cfg = await cloudConfig(session).catch(() => undefined);
  let cfgOriginMatches = false;

  if (cfg) {
    try {
      cfgOriginMatches = cloudOrigin(cfg.url, "cloud.url") === cloudUrl(env);
    } catch {
      cfgOriginMatches = false;
    }
  }

  const isSignedIn =
    options.signedIn ??
    (Boolean(cfg && cfgOriginMatches) || (oidcOptedIn && isGitHubActionsOidcAvailable(env)));

  if (!isSignedIn) {
    return {
      enabled: false,
      source: "signed_out",
      reason: cfg && !cfgOriginMatches ? "signed in to a different cloud URL" : "signed out",
      endpoint: null,
      host: null,
    };
  }

  const hasActiveOrg = options.hasActiveOrg ?? (cfg ? Boolean(cfg.org) : undefined);

  if (hasActiveOrg === false) {
    return {
      enabled: false,
      source: "signed_out",
      reason: "no active org",
      endpoint: null,
      host: null,
    };
  }

  if (enabled === undefined) {
    const org = await session.orgConfig();

    if (org.status === "loaded") {
      if (org.bundle.settings.body.trace === false) {
        return {
          enabled: false,
          source: "org_default",
          reason: "org Defaults",
          endpoint: null,
          host: null,
        };
      }

      enabled = true;
      source = "org_default";
      reason = "org default";
    } else if (org.status === "none") {
      return {
        enabled: false,
        source: "signed_out",
        reason: "signed out",
        endpoint: null,
        host: null,
      };
    } else {
      return {
        enabled: false,
        source: "org_default",
        reason: "org config unavailable",
        endpoint: null,
        host: null,
      };
    }
  }

  const endpoints = resolveTraceEndpoints({
    tracesUrl: env.BEACHSIDE_TRACES_URL,
    cloudUrl: env.BEACHSIDE_CLOUD_URL ?? cfg?.url,
  });

  if (!endpoints) {
    const hasTracesUrl = Boolean(env.BEACHSIDE_TRACES_URL?.trim());

    return {
      enabled: false,
      source: "missing_traces_url",
      reason: hasTracesUrl
        ? "invalid BEACHSIDE_TRACES_URL"
        : "set BEACHSIDE_TRACES_URL for custom cloud URL",
      endpoint: null,
      host: null,
    };
  }

  const host = new URL(endpoints.baseEndpoint).host;

  const probeResult = options.probe
    ? await probeTraceEndpoint(endpoints.tracesUrl, session.ctx.signal)
    : undefined;

  return {
    enabled: true,
    source: source ?? "org_default",
    reason: reason ?? "org default",
    endpoint: endpoints.tracesUrl,
    host,
    ...probeResult,
  };
}

/** Format a single human-readable tracing status line for `whoami` or `doctor`. */
export function formatTraceStatus(status: TraceStatus, style: "whoami" | "doctor"): string {
  const prefix = style === "whoami" ? "traces: " : "traces       ";

  if (!status.enabled) return `${prefix}off (${status.reason})`;

  const hostPart = status.host ? ` · ${status.host}` : "";

  const reachabilityPart =
    status.reachable === true
      ? " (reachable)"
      : status.reachable === false
        ? ` (unreachable: ${status.reachabilityError ?? "network error"})`
        : "";

  return `${prefix}on (${status.reason})${hostPart}${reachabilityPart}`;
}

/**
 * Resolve whether tracing is enabled for this command, avoiding unnecessary org-config fetches
 * when a higher-precedence setting already decides the answer.
 */
export async function shouldTrace(
  session: Session,
  flag: boolean | undefined,
  profile?: { trace?: boolean } | null,
  options: { remoteOrgConfig?: boolean } = {},
): Promise<boolean> {
  if (await usesLocalStateStore(session)) {
    warnLocalStateTracingSkipped(session, flag);

    return false;
  }

  const reportingDisabled = await cloudReportingDisabledReason(session);

  if (reportingDisabled) {
    if (flag === true || (flag !== false && envTraceSetting(session.ctx.env) === true)) {
      session.noteOnce(
        "cloud_reporting_trace_skipped",
        `warning: tracing skipped — Beachside Cloud reporting is disabled (${reportingDisabled}); running untraced`,
      );
    }

    return false;
  }

  if (flag !== undefined) return flag;

  const fromEnv = envTraceSetting(session.ctx.env);

  if (fromEnv !== undefined) return fromEnv;

  if (profile?.trace !== undefined) return profile.trace;

  const config = await session.config();

  if (config.value.trace !== undefined) return config.value.trace;

  if (options.remoteOrgConfig === false) return false;

  const org = await session.orgConfig();

  return resolveTraceSetting({ flag, env: session.ctx.env, profile, config, org });
}

/**
 * Mint a short-lived trace ingest token from Beachside Cloud and return the three OTLP environment
 * variables for the sandbox or command. The org token never enters the sandbox.
 *
 * On mint failure or missing cloud auth, prints a warning and returns `null` so the command still
 * runs untraced.
 */
export async function prepareTraceEnv(
  session: Session,
  options: {
    sandboxId?: string;
    ttlSeconds?: number;
    network?: string;
    allowlist?: readonly string[];
    explicit?: boolean;
    remint?: boolean;
    includeTraceParent?: boolean;
  } = {},
): Promise<TraceEnv | null> {
  if (await usesLocalStateStore(session)) return null;

  const { signal } = session.ctx;
  const explicit = options.explicit ?? true;
  const remint = options.remint ?? false;

  const reportingDisabled = await cloudReportingDisabledReason(session);

  if (reportingDisabled) {
    if (explicit) {
      session.noteOnce(
        remint ? "trace_remint_reporting_off" : "trace_skip_reporting_off",
        remint
          ? `warning: could not re-mint sandbox-scoped trace ingest token — Beachside Cloud reporting is disabled (${reportingDisabled}); continuing with unscoped token`
          : `warning: tracing skipped — Beachside Cloud reporting is disabled (${reportingDisabled}); running untraced`,
      );
    }

    return null;
  }

  const endpoints = resolveTraceEndpoints({
    tracesUrl: session.ctx.env.BEACHSIDE_TRACES_URL,
    cloudUrl: session.ctx.env.BEACHSIDE_CLOUD_URL,
  });

  if (!endpoints) {
    if (explicit) {
      const invalidTracesUrl = session.ctx.env.BEACHSIDE_TRACES_URL?.trim();

      session.noteOnce(
        invalidTracesUrl
          ? remint
            ? "trace_remint_invalid_url"
            : "trace_skip_invalid_url"
          : remint
            ? "trace_remint_custom_cloud_url"
            : "trace_skip_custom_cloud_url",
        invalidTracesUrl
          ? remint
            ? `warning: could not re-mint sandbox-scoped trace ingest token — invalid BEACHSIDE_TRACES_URL (${invalidTracesUrl}); continuing with unscoped token`
            : `warning: tracing skipped — invalid BEACHSIDE_TRACES_URL (${invalidTracesUrl}); use https (or http for localhost); running untraced`
          : remint
            ? "warning: could not re-mint sandbox-scoped trace ingest token — set BEACHSIDE_TRACES_URL when using a custom BEACHSIDE_CLOUD_URL; continuing with unscoped token"
            : "warning: tracing skipped — set BEACHSIDE_TRACES_URL when using a custom BEACHSIDE_CLOUD_URL; running untraced",
      );
    }

    return null;
  }

  const networkWarning = restrictedNetworkWarning(options.network, {
    tracesUrl: endpoints.baseEndpoint,
    allowlist: options.allowlist,
  });

  if (networkWarning && explicit)
    session.noteOnce(`trace_network_warning:${networkWarning}`, `warning: ${networkWarning}`);

  let client;

  try {
    client = await cloudStateClient(session);
  } catch (cause) {
    if (explicit) {
      session.noteOnce(
        remint ? "trace_remint_auth_error" : "trace_skip_auth_error",
        remint
          ? `warning: could not re-mint sandbox-scoped trace ingest token — could not authenticate with Beachside Cloud (${describeError(cause).message}); continuing with unscoped token`
          : `warning: tracing skipped — could not authenticate with Beachside Cloud (${describeError(cause).message}); running untraced`,
      );
    }

    return null;
  }

  if (!client) {
    if (explicit) {
      session.noteOnce(
        remint ? "trace_remint_signed_out" : "trace_skip_signed_out",
        remint
          ? "warning: could not re-mint sandbox-scoped trace ingest token — not signed in to Beachside Cloud; continuing with unscoped token"
          : "warning: tracing skipped — not signed in to Beachside Cloud (run `beachside login` or set BEACHSIDE_TOKEN); running untraced",
      );
    }

    return null;
  }

  try {
    const minted = await client.mintTraceToken(
      {
        ...(options.sandboxId && { sandboxId: options.sandboxId }),
        ...(options.ttlSeconds !== undefined && { ttlSeconds: options.ttlSeconds }),
      },
      { signal, quiet: !explicit },
    );

    registerSecret(minted.token);

    const traceparent = options.includeTraceParent === false ? undefined : generateTraceParent();

    return buildTraceEnv(
      minted.token,
      traceparent,
      endpoints.baseEndpoint,
      undefined,
      options.sandboxId ?? minted.sandboxId ?? undefined,
    );
  } catch (cause) {
    if (explicit) {
      const reason =
        cause instanceof StateClientError ? cloudCause(cause) : describeError(cause).message;

      session.noteOnce(
        remint ? "trace_remint_mint_error" : "trace_skip_mint_error",
        remint
          ? `warning: could not mint sandbox-scoped trace ingest token (${reason}); continuing with unscoped token`
          : `warning: tracing skipped — could not mint trace ingest token (${reason}); running untraced`,
      );
    }

    return null;
  }
}

const DEFAULT_TRACE_TOKEN_TTL_SECONDS = 3600;

const activePreparedTrace = new AsyncLocalStorage<{
  spanName: string;
  token: string;
  baseEndpoint: string;
  ttlSeconds: number;
  traceparent: string;
  sandboxId?: string;
}>();

/** Current guest `TraceEnv` for the active prepared trace (updated once a sandbox-scoped token is minted). */
export function activePreparedTraceEnv(): TraceEnv | null {
  const existing = activePreparedTrace.getStore();

  return existing
    ? buildTraceEnv(
        existing.token,
        existing.traceparent,
        existing.baseEndpoint,
        undefined,
        existing.sandboxId,
      )
    : null;
}

/**
 * Mint a short-lived trace ingest token and run `fn` inside a CLI root span recorded by the
 * built-in tracer so CLI/SDK operations, SDK phases, and guest spans share one joined trace.
 * When already inside an active `withPreparedTrace`, reuses the active token (unless the inner
 * call needs a sandbox-scoped token or a longer TTL) and nests a child span on the same trace
 * instead of minting a duplicate token.
 * Falls back to running `fn(null)` untraced with a warning when minting fails.
 */
export async function withPreparedTrace<T>(
  session: Session,
  spanName: string,
  options: {
    sandboxId?: string;
    ttlSeconds?: number;
    network?: string;
    allowlist?: readonly string[];
    explicit?: boolean;
    includeTraceParent?: boolean;
  },
  fn: (traceEnv: TraceEnv | null) => Promise<T>,
): Promise<T> {
  if (await usesLocalStateStore(session)) return fn(null);

  const existing = activePreparedTrace.getStore();
  const explicit = options.explicit ?? true;
  const includeTraceParent = options.includeTraceParent !== false;

  if (existing) {
    let token = existing.token;
    let baseEndpoint = existing.baseEndpoint;

    const needsSandboxScope = Boolean(
      options.sandboxId && existing.sandboxId !== options.sandboxId,
    );

    const needsLongerTtl =
      options.ttlSeconds !== undefined && options.ttlSeconds > existing.ttlSeconds;

    if (needsSandboxScope || needsLongerTtl) {
      const minted = await prepareTraceEnv(session, { ...options, remint: true });

      if (minted) {
        token = minted.OTEL_EXPORTER_OTLP_HEADERS.replace(/^Authorization=Bearer\s+/, "");
        baseEndpoint = minted.OTEL_EXPORTER_OTLP_ENDPOINT;
        existing.token = token;
        existing.baseEndpoint = baseEndpoint;
        updateBuiltInRootToken(token);

        if (options.sandboxId) existing.sandboxId = options.sandboxId;

        if (needsLongerTtl) existing.ttlSeconds = options.ttlSeconds!;
      }
    } else if (explicit) {
      const networkWarning = restrictedNetworkWarning(options.network, {
        tracesUrl: existing.baseEndpoint,
        allowlist: options.allowlist,
      });

      if (networkWarning)
        session.noteOnce(`trace_network_warning:${networkWarning}`, `warning: ${networkWarning}`);
    }

    const resolvedSandboxId = options.sandboxId ?? existing.sandboxId;

    if (resolvedSandboxId) noteBuiltInRootSandboxId(resolvedSandboxId);

    if (existing.spanName === spanName) {
      return fn(
        buildTraceEnv(
          token,
          includeTraceParent ? existing.traceparent : undefined,
          baseEndpoint,
          undefined,
          resolvedSandboxId,
        ),
      );
    }

    return runWithBuiltInRootSpan(
      {
        name: spanName,
        token,
        serviceName: "beachside-cli",
        ...(resolvedSandboxId && { sandboxId: resolvedSandboxId }),
      },
      (traceparent) =>
        fn(
          buildTraceEnv(
            token,
            includeTraceParent ? traceparent : undefined,
            baseEndpoint,
            undefined,
            resolvedSandboxId,
          ),
        ),
    );
  }

  const prepared = await prepareTraceEnv(session, options);

  if (!prepared) return fn(null);

  const token = prepared.OTEL_EXPORTER_OTLP_HEADERS.replace(/^Authorization=Bearer\s+/, "");
  const baseEndpoint = prepared.OTEL_EXPORTER_OTLP_ENDPOINT;
  const url = `${baseEndpoint.replace(/\/+$/, "")}/v1/traces`;
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TRACE_TOKEN_TTL_SECONDS;
  const traceTarget = await cloudTraceTarget(session);

  return runWithBuiltInRootSpan(
    {
      name: spanName,
      token,
      url,
      serviceName: "beachside-cli",
      ...(options.sandboxId && { sandboxId: options.sandboxId }),
    },
    (traceparent) => {
      const traceId = traceparent.split("-")[1];

      if (traceId && !session.ctx.out.trace) {
        const traceUrl =
          traceTarget?.orgSlug && traceTarget.url
            ? formatTraceUrl(traceTarget.url, traceTarget.orgSlug, traceId)
            : undefined;

        session.ctx.out.trace = { traceId, ...(traceUrl && { traceUrl }) };
      }

      return activePreparedTrace.run(
        {
          spanName,
          token,
          baseEndpoint,
          ttlSeconds,
          traceparent,
          ...(options.sandboxId && { sandboxId: options.sandboxId }),
        },
        () =>
          fn(
            buildTraceEnv(
              token,
              includeTraceParent ? traceparent : undefined,
              baseEndpoint,
              undefined,
              options.sandboxId,
            ),
          ),
      );
    },
  );
}

/**
 * Wrap a sandbox-scoped CLI command in a single root trace when tracing is enabled for the
 * sandbox's profile/config/org. Runs `fn` directly when tracing is off or minting fails.
 */
export async function withSandboxTrace<T>(
  session: Session,
  spanName: string,
  record: { id?: string; cloudId?: string; profile: string; provider: string },
  fn: (traceEnv: TraceEnv | null, explicit: boolean) => Promise<T>,
  options: { flag?: boolean; remoteOrgConfig?: boolean; explicitOnly?: boolean } = {},
): Promise<T> {
  if (await usesLocalStateStore(session)) {
    warnLocalStateTracingSkipped(session, options.flag);

    return fn(null, false);
  }

  const profile = await session
    .profileNamed(record.profile, record.provider)
    .catch(() => undefined);

  const explicit = await isExplicitTrace(session, options.flag, profile);

  if (options.explicitOnly) {
    if (!explicit) return fn(null, false);
  } else if (!(await shouldTrace(session, options.flag, profile, options))) {
    return fn(null, false);
  }

  return withPreparedTrace(
    session,
    spanName,
    { ...(record.cloudId && { sandboxId: record.cloudId }), explicit },
    (traceEnv) => fn(traceEnv, explicit),
  );
}
