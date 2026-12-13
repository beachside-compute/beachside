import {
  cloudCause,
  formatTraceUrl,
  isBeachsideCloudEnvEnabled,
  isGitHubActionsOidcAvailable,
  parseTraceEnvValue,
  resolveTraceEndpoints,
  resolveTracePolicy,
  StateClientError,
  type TracePolicyDecision,
  type TraceStatus,
} from "beachside/reporting";
import { cloudConfig, cloudTraceTarget } from "./cloud-auth";
import { cloudOrigin, cloudUrl } from "./cloud-http";
import { describeError, usage } from "./output";
import type { Session } from "./session";

type TraceFlagReader = { bool(name: string): boolean };

/** Parse `--trace` / `--no-trace`; `undefined` when neither was passed. */
export function traceFlag(flags: TraceFlagReader): boolean | undefined {
  const on = flags.bool("trace");
  const off = flags.bool("no-trace");

  if (on && off) throw usage("Pass either --trace or --no-trace, not both");

  if (on) return true;

  if (off) return false;

  return undefined;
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

function explicitFlagOrEnvOn(
  flag: boolean | undefined,
  env: Record<string, string | undefined>,
): boolean {
  return flag === true || (flag !== false && parseTraceEnvValue(env.BEACHSIDE_TRACES) === true);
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

function toTraceStatus(decision: TracePolicyDecision): TraceStatus {
  return {
    enabled: decision.enabled,
    source: decision.source,
    reason: decision.reason,
    endpoint: decision.endpoint,
    host: decision.host,
  };
}

/**
 * Resolve effective tracing status, its deciding source/reason, and the target OTLP endpoint for
 * `beachside whoami` and `beachside doctor` via the shared `resolveTracePolicy` module.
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
  if (session.ctx.flags.offline) {
    return {
      enabled: false,
      source: "flag",
      reason: "offline",
      endpoint: null,
      host: null,
    };
  }

  const { env } = session.ctx;
  const localState = await usesLocalStateStore(session);
  const loaded = await session.config();

  // Check local short-circuits before hitting cloudConfig/orgConfig.
  const localCheck = resolveTracePolicy({
    localState,
    env,
    configReporting: loaded.value.cloud?.reporting,
    flag: options.flag,
    profileTrace: options.profile?.trace,
    profileName: options.profile?.name,
    configTrace: loaded.value.trace,
    signedIn: true,
    orgDefault: true,
  });

  if (
    !localCheck.enabled &&
    (localCheck.source === "local_state" ||
      localCheck.source === "reporting_off" ||
      localCheck.source === "flag" ||
      localCheck.source === "env" ||
      localCheck.source === "profile" ||
      localCheck.source === "config")
  ) {
    return toTraceStatus(localCheck);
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

  const hasActiveOrg = options.hasActiveOrg ?? (cfg ? Boolean(cfg.org) : undefined);

  let orgDefault: boolean | null | "unavailable" | undefined;
  let signedIn = isSignedIn;

  if (isSignedIn && hasActiveOrg !== false && !localCheck.explicit) {
    const org = await session.orgConfig();

    if (org.status === "loaded") {
      orgDefault = org.bundle.settings.body.trace ?? null;
    } else if (org.status === "none") {
      signedIn = false;
    } else {
      orgDefault = "unavailable";
    }
  }

  const decision = resolveTracePolicy({
    localState,
    env,
    configReporting: loaded.value.cloud?.reporting,
    flag: options.flag,
    profileTrace: options.profile?.trace,
    profileName: options.profile?.name,
    configTrace: loaded.value.trace,
    signedIn,
    signedOutReason: cfg && !cfgOriginMatches ? "signed in to a different cloud URL" : "signed out",
    hasActiveOrg,
    orgDefault,
    cloudUrl: env.BEACHSIDE_CLOUD_URL ?? cfg?.url,
    tracesUrl: env.BEACHSIDE_TRACES_URL,
  });

  const status = toTraceStatus(decision);

  if (!status.enabled || !status.endpoint || !options.probe) return status;

  const probeResult = await probeTraceEndpoint(status.endpoint, session.ctx.signal);

  return { ...status, ...probeResult };
}

/** Whether tracing was explicitly requested locally (flag, env, profile, or `beachside.json`). */
export async function isExplicitTrace(
  session: Session,
  flag: boolean | undefined,
  profile?: { trace?: boolean } | null,
): Promise<boolean> {
  const loaded = await session.config();

  return resolveTracePolicy({
    flag,
    env: session.ctx.env,
    profileTrace: profile?.trace,
    configTrace: loaded.value.trace,
    signedIn: true,
    orgDefault: false,
    tracesUrl: undefined,
    cloudUrl: undefined,
  }).explicit;
}

/**
 * Resolve whether tracing is enabled for this command via the shared `resolveTracePolicy` module,
 * avoiding unnecessary org-config fetches when a higher-precedence setting already decides.
 */
export async function shouldTrace(
  session: Session,
  flag: boolean | undefined,
  profile?: { trace?: boolean } | null,
): Promise<boolean> {
  if (session.ctx.flags.offline) {
    if (explicitFlagOrEnvOn(flag, session.ctx.env)) {
      session.noteOnce(
        "offline_trace_skipped",
        "warning: tracing skipped — --offline disables Beachside Cloud tracing; running untraced",
      );
    }

    return false;
  }

  const { env } = session.ctx;
  const localState = await usesLocalStateStore(session);
  const loaded = await session.config();

  const preOrg = resolveTracePolicy({
    localState,
    env,
    configReporting: loaded.value.cloud?.reporting,
    flag,
    profileTrace: profile?.trace,
    configTrace: loaded.value.trace,
    signedIn: true,
    orgDefault: false,
  });

  if (preOrg.source === "local_state") {
    if (explicitFlagOrEnvOn(flag, env)) {
      session.noteOnce(
        "local_state_trace_skipped",
        "warning: tracing skipped — the local state store disables Beachside Cloud tracing; running untraced",
      );
    }

    return false;
  }

  if (preOrg.source === "reporting_off") {
    if (explicitFlagOrEnvOn(flag, env)) {
      session.noteOnce(
        "cloud_reporting_trace_skipped",
        `warning: tracing skipped — Beachside Cloud reporting is disabled (${preOrg.reason}); running untraced`,
      );
    }

    return false;
  }

  if (preOrg.explicit) return true;

  if (
    !preOrg.enabled &&
    (preOrg.source === "flag" ||
      preOrg.source === "env" ||
      preOrg.source === "profile" ||
      preOrg.source === "config")
  ) {
    return false;
  }

  const org = await session.orgConfig();

  const decision = resolveTracePolicy({
    localState,
    env,
    configReporting: loaded.value.cloud?.reporting,
    flag,
    profileTrace: profile?.trace,
    configTrace: loaded.value.trace,
    signedIn: org.status !== "none",
    orgDefault: org.status === "loaded" ? (org.bundle.settings.body.trace ?? null) : "unavailable",
  });

  return decision.enabled || decision.source === "missing_traces_url";
}

const activeCliTraceDepth = new WeakMap<Session, number>();
const activeCliTraceSpan = new WeakMap<Session, string>();

/**
 * Run `fn` inside a span on the session's shared process-level `BuiltInTracer` so CLI operations,
 * SDK calls/phases, and SDK-injected guest spans share one joined trace.
 */
export async function withCliTrace<T>(
  session: Session,
  spanName: string,
  options: { sandboxId?: string; explicit?: boolean },
  fn: () => Promise<T>,
): Promise<T> {
  if (session.ctx.flags.offline || (await usesLocalStateStore(session))) return fn();

  const { env, signal } = session.ctx;
  const explicit = options.explicit ?? true;
  const loaded = await session.config();

  const effectiveCloudUrl =
    env.BEACHSIDE_CLOUD_URL ?? (env.BEACHSIDE_TOKEN?.trim() ? undefined : loaded.value.cloud?.url);

  const policy = resolveTracePolicy({
    localState: false,
    env,
    configReporting: loaded.value.cloud?.reporting,
    flag: true,
    signedIn: true,
    cloudUrl: effectiveCloudUrl,
    tracesUrl: env.BEACHSIDE_TRACES_URL,
  });

  if (!policy.enabled || !policy.baseEndpoint) {
    if (explicit) {
      if (policy.source === "reporting_off") {
        session.noteOnce(
          "trace_skip_reporting_off",
          `warning: tracing skipped — Beachside Cloud reporting is disabled (${policy.reason}); running untraced`,
        );
      } else if (policy.source === "missing_traces_url") {
        const invalidTracesUrl = env.BEACHSIDE_TRACES_URL?.trim();

        session.noteOnce(
          invalidTracesUrl ? "trace_skip_invalid_url" : "trace_skip_custom_cloud_url",
          invalidTracesUrl
            ? `warning: tracing skipped — invalid BEACHSIDE_TRACES_URL (${invalidTracesUrl}); use https (or http for localhost); running untraced`
            : "warning: tracing skipped — set BEACHSIDE_TRACES_URL when using a custom BEACHSIDE_CLOUD_URL; running untraced",
        );
      }
    }

    return fn();
  }

  let client;

  try {
    client = await session.cloudClient();
  } catch (cause) {
    if (explicit) {
      session.noteOnce(
        "trace_skip_auth_error",
        `warning: tracing skipped — could not authenticate with Beachside Cloud (${describeError(cause).message}); running untraced`,
      );
    }

    return fn();
  }

  if (!client) {
    if (explicit) {
      session.noteOnce(
        "trace_skip_signed_out",
        "warning: tracing skipped — not signed in to Beachside Cloud (run `beachside login` or set BEACHSIDE_TOKEN); running untraced",
      );
    }

    return fn();
  }

  const endpoints = resolveTraceEndpoints({
    tracesUrl: env.BEACHSIDE_TRACES_URL,
    cloudUrl: effectiveCloudUrl,
  });

  if (!endpoints) return fn();

  const depth = activeCliTraceDepth.get(session) ?? 0;

  if (depth > 0) {
    if (options.sandboxId) session.noteTraceSandboxId(options.sandboxId);

    if (activeCliTraceSpan.get(session) === spanName) return fn();

    const tracer = session.tracer(endpoints.tracesUrl);

    return tracer.runSpan(
      spanName,
      { ...(options.sandboxId && { sandboxId: options.sandboxId }) },
      async () => {
        activeCliTraceDepth.set(session, depth + 1);

        try {
          return await fn();
        } finally {
          activeCliTraceDepth.set(session, depth);
        }
      },
    );
  }

  const traceTarget = await cloudTraceTarget(session);
  const tracer = session.tracer(endpoints.tracesUrl);

  return tracer.runSpan(
    spanName,
    { ...(options.sandboxId && { sandboxId: options.sandboxId }) },
    async (_span, traceparent) => {
      const traceId = traceparent.split("-")[1];
      const tokensBefore = session.traceTokenCount;
      const failuresBefore = session.traceMintFailureCount;

      activeCliTraceDepth.set(session, 1);
      activeCliTraceSpan.set(session, spanName);

      try {
        return await fn();
      } finally {
        activeCliTraceDepth.delete(session);
        activeCliTraceSpan.delete(session);

        let hasToken = session.traceTokenCount > tokensBefore;

        if (!hasToken && session.traceMintFailureCount === failuresBefore) {
          try {
            const minted = await client.mintTraceToken(
              { ...(options.sandboxId && { sandboxId: options.sandboxId }) },
              { signal, quiet: !explicit },
            );

            session.noteTraceToken(minted.token);
            hasToken = true;
          } catch (cause) {
            if (explicit) {
              const reason =
                cause instanceof StateClientError
                  ? cloudCause(cause)
                  : describeError(cause).message;

              session.noteOnce(
                "trace_skip_mint_error",
                `warning: tracing skipped — could not mint trace ingest token (${reason}); running untraced`,
              );
            }
          }
        }

        if (hasToken && traceId && !session.ctx.out.trace) {
          const traceUrl =
            traceTarget?.orgSlug && traceTarget.url
              ? formatTraceUrl(traceTarget.url, traceTarget.orgSlug, traceId)
              : undefined;

          session.ctx.out.trace = { traceId, ...(traceUrl && { traceUrl }) };
        }
      }
    },
  );
}

/**
 * Wrap a sandbox-scoped CLI command in a single root trace when tracing is enabled for the
 * sandbox's profile/config/org. Runs `fn` directly when tracing is off.
 */
export async function withSandboxTrace<T>(
  session: Session,
  spanName: string,
  record: { id?: string; cloudId?: string; profile: string; provider: string },
  fn: () => Promise<T>,
  options: { flag?: boolean; explicitOnly?: boolean } = {},
): Promise<T> {
  if (session.ctx.flags.offline) {
    if (explicitFlagOrEnvOn(options.flag, session.ctx.env)) {
      session.noteOnce(
        "offline_trace_skipped",
        "warning: tracing skipped — --offline disables Beachside Cloud tracing; running untraced",
      );
    }

    return fn();
  }

  if (await usesLocalStateStore(session)) {
    if (explicitFlagOrEnvOn(options.flag, session.ctx.env)) {
      session.noteOnce(
        "local_state_trace_skipped",
        "warning: tracing skipped — the local state store disables Beachside Cloud tracing; running untraced",
      );
    }

    return fn();
  }

  const profile = await session
    .profileNamed(record.profile, record.provider)
    .catch(() => undefined);

  const explicit = await isExplicitTrace(session, options.flag, profile);

  if (options.explicitOnly) {
    if (!explicit) return fn();
  } else if (!(await shouldTrace(session, options.flag, profile))) {
    return fn();
  }

  return withCliTrace(
    session,
    spanName,
    { ...(record.cloudId && { sandboxId: record.cloudId }), explicit },
    fn,
  );
}
