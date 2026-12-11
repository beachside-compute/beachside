import { context, trace } from "@opentelemetry/api";

/** Where the CLI signs in and the SDK sends records unless told otherwise. */
export const DEFAULT_CLOUD_URL = "https://cloud.beachsidecompute.com";

/** Hosted OTLP/HTTP base endpoint for Beachside Traces. */
export const DEFAULT_OTLP_ENDPOINT = "https://otlp.beachside.sh";

const TRACES_ON_VALUES = new Set(["1", "true", "on", "yes", "y"]);
const TRACES_OFF_VALUES = new Set(["0", "false", "off", "no", "n"]);

/** Parse a boolean Beachside trace/reporting env value (`1/true/on/yes/y` or `0/false/off/no/n`). */
export function parseTraceEnvValue(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();

  if (!normalized) return undefined;

  if (TRACES_ON_VALUES.has(normalized)) return true;

  if (TRACES_OFF_VALUES.has(normalized)) return false;

  return undefined;
}

/**
 * Human-readable reason Beachside Cloud reporting is disabled (`BEACHSIDE_CLOUD_REPORTING=0` or
 * `cloud.reporting=false` when `BEACHSIDE_TOKEN` is unset), or `null` when reporting is allowed.
 */
export function cloudReportingDisabledReason(
  env?: Readonly<Record<string, string | undefined>>,
  configReporting?: boolean,
): string | null {
  if (parseTraceEnvValue(env?.BEACHSIDE_CLOUD_REPORTING) === false)
    return "BEACHSIDE_CLOUD_REPORTING=0";

  if (!env?.BEACHSIDE_TOKEN?.trim() && configReporting === false) return "cloud.reporting=false";

  return null;
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/**
 * Resolve the OTLP traces URL (`/v1/traces`) and base endpoint (`OTEL_EXPORTER_OTLP_ENDPOINT`)
 * from an explicit traces URL and control-plane URL. Returns `null` when any non-default
 * control plane (including loopback dev URLs) is configured without an explicit traces URL (so
 * self-hosted or local dev ingest tokens are never sent to hosted `otlp.beachside.sh`), or when
 * an explicit traces URL is invalid / plaintext non-loopback HTTP.
 */
export function resolveTraceEndpoints(options: {
  tracesUrl?: string;
  cloudUrl?: string;
}): { tracesUrl: string; baseEndpoint: string } | null {
  const explicit = options.tracesUrl?.trim();

  if (explicit) {
    let parsed: URL;

    try {
      parsed = new URL(explicit);
    } catch {
      return null;
    }

    if (
      parsed.protocol !== "https:" &&
      !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))
    )
      return null;

    const cleanPath = parsed.pathname.replace(/\/+$/, "");

    const basePath = cleanPath.endsWith("/v1/traces")
      ? cleanPath.slice(0, -"/v1/traces".length)
      : cleanPath;

    const tracesParsed = new URL(parsed.href);

    tracesParsed.pathname = `${basePath}/v1/traces`;

    const baseParsed = new URL(parsed.href);

    baseParsed.pathname = basePath || "/";

    const baseEndpoint =
      basePath === "" && !baseParsed.search && !baseParsed.hash
        ? baseParsed.origin
        : baseParsed.href.replace(/\/+$/, "");

    return { tracesUrl: tracesParsed.href, baseEndpoint };
  }

  const cloudUrl = options.cloudUrl?.trim();

  if (cloudUrl) {
    let parsed: URL;

    try {
      parsed = new URL(cloudUrl);
    } catch {
      return null;
    }

    if (parsed.origin !== new URL(DEFAULT_CLOUD_URL).origin) return null;
  }

  return {
    tracesUrl: `${DEFAULT_OTLP_ENDPOINT}/v1/traces`,
    baseEndpoint: DEFAULT_OTLP_ENDPOINT,
  };
}

/** Environment variables injected into a sandbox or command when tracing is enabled. */
export type TraceEnv = {
  OTEL_EXPORTER_OTLP_ENDPOINT: string;
  OTEL_EXPORTER_OTLP_HEADERS: string;
  OTEL_EXPORTER_OTLP_PROTOCOL: string;
  OTEL_SERVICE_NAME: string;
  TRACEPARENT?: string;
  OTEL_RESOURCE_ATTRIBUTES?: string;
};

function randomNonZeroHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);

  do {
    globalThis.crypto.getRandomValues(bytes);
  } while (bytes.every((byte) => byte === 0));

  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Current W3C `traceparent` from an active OpenTelemetry span, or a freshly generated valid
 * `traceparent` (`00-<trace-id>-<span-id>-01`) when no span is active.
 */
export function generateTraceParent(active?: string): string {
  if (active) return active;

  try {
    const sc = trace.getSpanContext(context.active());

    if (sc && trace.isSpanContextValid(sc)) {
      return `00-${sc.traceId}-${sc.spanId}-${sc.traceFlags & 1 ? "01" : "00"}`;
    }
  } catch {
    // Fall through to fresh traceparent generation when OTel context is unavailable.
  }

  return `00-${randomNonZeroHex(16)}-${randomNonZeroHex(8)}-01`;
}

/** Build the OTLP environment variables placed into a traced sandbox or command. */
export function buildTraceEnv(
  ingestToken: string,
  traceparent?: string,
  endpoint = DEFAULT_OTLP_ENDPOINT,
  serviceName = "beachside-sandbox",
  sandboxId?: string,
): TraceEnv {
  const trimmedSandboxId = sandboxId?.trim();

  const env: TraceEnv = {
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${ingestToken}`,
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_SERVICE_NAME: serviceName,
  };

  if (traceparent) env.TRACEPARENT = traceparent;

  if (trimmedSandboxId) env.OTEL_RESOURCE_ATTRIBUTES = `beachside.sandbox.id=${trimmedSandboxId}`;

  return env;
}

function mergeResourceAttributes(existing: string | undefined, addition: string): string {
  const additionKey = addition.split("=", 1)[0]?.trim();

  const entries = (existing ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (entries.length === 0) return addition;

  if (additionKey && entries.some((entry) => entry.split("=", 1)[0]?.trim() === additionKey)) {
    return entries.join(",");
  }

  return `${entries.join(",")},${addition}`;
}

/** True when the caller already supplied BYO OTLP destination or headers in their env. */
export function hasUserOtelEnv<V>(env: Readonly<Record<string, V>> | undefined): boolean {
  if (!env) return false;

  return (
    Object.hasOwn(env, "OTEL_EXPORTER_OTLP_ENDPOINT") ||
    Object.hasOwn(env, "OTEL_EXPORTER_OTLP_HEADERS") ||
    Object.hasOwn(env, "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") ||
    Object.hasOwn(env, "OTEL_EXPORTER_OTLP_TRACES_HEADERS")
  );
}

/**
 * Merge Beachside guest trace env with caller env. When Beachside owns the endpoint it always
 * sets `OTEL_EXPORTER_OTLP_PROTOCOL` to `"http/protobuf"` and clears any per-signal
 * `OTEL_EXPORTER_OTLP_TRACES_*` overrides that would shadow it, while preserving any
 * caller-specified `OTEL_SERVICE_NAME` and merging `OTEL_RESOURCE_ATTRIBUTES` without duplicating
 * `beachside.sandbox.id`.
 */
export function mergeTraceEnv<V>(
  callerEnv: Readonly<Record<string, V>> | undefined,
  traceEnv: TraceEnv,
  explicit: boolean,
): Record<string, V | string> {
  const merged: Record<string, V | string> = Object.create(null);

  if (!callerEnv) {
    Object.assign(merged, traceEnv);

    return merged;
  }

  if (!explicit) {
    Object.assign(merged, traceEnv, callerEnv);
    merged.OTEL_EXPORTER_OTLP_PROTOCOL = traceEnv.OTEL_EXPORTER_OTLP_PROTOCOL;
    delete merged.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL;
  } else {
    Object.assign(merged, callerEnv, traceEnv);
    delete merged.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    delete merged.OTEL_EXPORTER_OTLP_TRACES_HEADERS;
    delete merged.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL;

    if (Object.hasOwn(callerEnv, "OTEL_SERVICE_NAME")) {
      merged.OTEL_SERVICE_NAME = callerEnv.OTEL_SERVICE_NAME!;
    }
  }

  if (traceEnv.OTEL_RESOURCE_ATTRIBUTES) {
    if (Object.hasOwn(callerEnv, "OTEL_RESOURCE_ATTRIBUTES")) {
      const existing = callerEnv.OTEL_RESOURCE_ATTRIBUTES;

      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Generic caller env values may be strings or structured env descriptors; only string values can be comma-merged.
      if (typeof existing === "string") {
        merged.OTEL_RESOURCE_ATTRIBUTES = mergeResourceAttributes(
          existing,
          traceEnv.OTEL_RESOURCE_ATTRIBUTES,
        );
      } else if (existing === undefined) {
        merged.OTEL_RESOURCE_ATTRIBUTES = traceEnv.OTEL_RESOURCE_ATTRIBUTES;
      } else {
        merged.OTEL_RESOURCE_ATTRIBUTES = existing;
      }
    } else {
      merged.OTEL_RESOURCE_ATTRIBUTES = traceEnv.OTEL_RESOURCE_ATTRIBUTES;
    }
  }

  return merged;
}

/**
 * Clamp a sandbox lifetime to the control plane's trace ingest token TTL bounds (`60s..86400s`).
 * Lifetimes longer than `86400s` (or unset) return `undefined` so the server applies its 7-day
 * persistent sandbox token ceiling instead of shortening the token to 24 hours.
 */
export function clampTraceTtlSeconds(ttlSeconds: number | undefined): number | undefined {
  if (ttlSeconds === undefined || !Number.isFinite(ttlSeconds) || ttlSeconds > 86_400)
    return undefined;

  return Math.max(60, Math.round(ttlSeconds));
}

function allowlistMatchesHost(allowlist: readonly string[], targetHost: string): boolean {
  const normalizedTarget = targetHost.toLowerCase();

  for (const rawEntry of allowlist) {
    const entry = rawEntry.trim().toLowerCase();

    if (!entry) continue;

    if (entry === normalizedTarget) return true;

    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1);

      if (normalizedTarget.length > suffix.length && normalizedTarget.endsWith(suffix)) return true;
    }
  }

  return false;
}

function targetTraceHost(tracesUrl: string | undefined): string {
  if (tracesUrl) {
    try {
      return new URL(tracesUrl).hostname;
    } catch {
      // Fall through to default OTLP host.
    }
  }

  return new URL(DEFAULT_OTLP_ENDPOINT).hostname;
}

/**
 * Warning when tracing is enabled on a restricted network policy that may prevent spans from
 * reaching the target OTLP endpoint, or `undefined` when outbound internet access is enabled or
 * the configured allowlist permits the target OTLP host.
 */
export function restrictedNetworkWarning(
  networkPolicy: string | undefined,
  options?: { allowlist?: readonly string[]; tracesUrl?: string },
): string | undefined {
  if (!networkPolicy || networkPolicy === "internet" || networkPolicy.endsWith("-default"))
    return undefined;

  const host = targetTraceHost(options?.tracesUrl);

  if (networkPolicy === "blocked")
    return `Tracing is enabled, but network is blocked; agent spans will be lost because the sandbox cannot reach ${host} (use network "internet" or allow ${host}).`;

  if (options?.allowlist?.length && allowlistMatchesHost(options.allowlist, host)) return undefined;

  return `Tracing is enabled with restricted network (${networkPolicy}); agent spans will be lost unless ${host} is allowed.`;
}

/**
 * Environment overrides that suppress OpenTelemetry trace export for a single command when
 * tracing is explicitly disabled (`trace: false` / `--no-trace`) on a sandbox whose sandbox-wide
 * env already carries OTLP variables.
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

/**
 * Merge guest OTLP trace env with user-supplied env.
 * Implicit (default-on) tracing backs off whenever the user already configured BYO OTLP env
 * (on this call or at sandbox creation). Explicit tracing overrides endpoint/headers/traceparent
 * while preserving caller-supplied `OTEL_SERVICE_NAME`.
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

/** Build a clickable Beachside Cloud trace URL when cloud URL and org slug are known. */
export function formatTraceUrl(cloudUrl: string, orgSlug: string, traceId: string): string {
  let base = cloudUrl;

  while (base.endsWith("/")) base = base.slice(0, -1);

  return `${base}/${encodeURIComponent(orgSlug)}/operations/traces/${traceId}`;
}

export type TracePolicySource =
  | "flag"
  | "env"
  | "profile"
  | "config"
  | "org_default"
  | "local_state"
  | "reporting_off"
  | "signed_out"
  | "missing_traces_url";

export type TraceStatus = {
  enabled: boolean;
  source: TracePolicySource;
  reason: string;
  endpoint: string | null;
  host: string | null;
  reachable?: boolean;
  reachabilityError?: string;
};

export type TracePolicyInput<V = string | undefined> = {
  /** Explicit flag/option override (`--trace`/`--no-trace` or `cloud.trace`). */
  flag?: boolean;
  /** Human-readable reason for `flag` (defaults to `--trace` / `--no-trace`). */
  flagReason?: string;
  /** Process environment (`BEACHSIDE_TRACES`, `BEACHSIDE_CLOUD_REPORTING`, `BEACHSIDE_TRACES_URL`, `BEACHSIDE_CLOUD_URL`, `BEACHSIDE_TOKEN`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** CLI profile-level `trace` override. */
  profileTrace?: boolean;
  /** Optional profile name used in status reason text. */
  profileName?: string;
  /** `beachside.json` top-level `trace` override. */
  configTrace?: boolean;
  /** `beachside.json` `cloud.reporting` setting. */
  configReporting?: boolean;
  /** Explicit reporting-off override (in addition to `BEACHSIDE_CLOUD_REPORTING=0` and `configReporting: false`). */
  reportingOff?: boolean;
  /** True when local filesystem state store (`--state-dir`, `BEACHSIDE_STATE_DIR`, or `state.kind === "fs"`) is active. */
  localState?: boolean;
  /** Whether Beachside Cloud auth is available. */
  signedIn?: boolean;
  /** Custom reason when `signedIn === false` (e.g. `"signed in to a different cloud URL"`). */
  signedOutReason?: string;
  /** Whether an active org is selected; `false` disables tracing with `"no active org"`. */
  hasActiveOrg?: boolean;
  /**
   * Org default trace setting (`body.trace` / `tokenInfo.traceDefault`).
   * `true` or `null` means org default-on; `false` means org opted out;
   * `"unavailable"` means org config could not be loaded.
   */
  orgDefault?: boolean | null | "unavailable";
  /** Control-plane URL override (falls back to `env.BEACHSIDE_CLOUD_URL`). */
  cloudUrl?: string;
  /** OTLP traces URL override (falls back to `env.BEACHSIDE_TRACES_URL`). */
  tracesUrl?: string;
  /** Optional network policy for restricted-network warning checks. */
  networkPolicy?: string;
  /** Optional egress allowlist for restricted-network warning checks. */
  networkAllowlist?: readonly string[];
  /** Optional caller env for checking BYO OTel env (`hasUserOtelEnv`). */
  userOtelEnv?: Readonly<Record<string, V>>;
  /** True when the sandbox was created with user BYO OTel env. */
  sandboxHasCustomOtel?: boolean;
};

export type TracePolicyDecision = TraceStatus & {
  /** True when tracing was explicitly turned on locally (flag, env, profile, or config). */
  explicit: boolean;
  /** Base OTLP endpoint (without `/v1/traces`) when enabled and endpoints resolved. */
  baseEndpoint: string | null;
  /** Warning when `networkPolicy` restricts access to the target OTLP host. */
  networkWarning?: string;
  /** True when implicit guest tracing should back off because the caller or sandbox uses BYO OTel env. */
  customOtelBackoff: boolean;
};

/**
 * Single authoritative trace-policy and status resolver shared by SDK runtime, CLI runtime, and
 * `whoami`/`doctor`.
 *
 * Precedence:
 * local state store > reporting off > flag (`--trace`/`--no-trace`/`cloud.trace`) >
 * `BEACHSIDE_TRACES` env > profile `trace` > `beachside.json` `trace` >
 * org default (default-on when signed in) > off.
 */
export function resolveTracePolicy<V = string | undefined>(
  input: TracePolicyInput<V>,
): TracePolicyDecision {
  if (input.localState) {
    return {
      enabled: false,
      explicit: false,
      source: "local_state",
      reason: "local state store",
      endpoint: null,
      baseEndpoint: null,
      host: null,
      customOtelBackoff: false,
    };
  }

  const reportingDisabled =
    cloudReportingDisabledReason(input.env, input.configReporting) ??
    (input.reportingOff ? "BEACHSIDE_CLOUD_REPORTING=0" : null);

  if (reportingDisabled) {
    return {
      enabled: false,
      explicit: false,
      source: "reporting_off",
      reason: reportingDisabled,
      endpoint: null,
      baseEndpoint: null,
      host: null,
      customOtelBackoff: false,
    };
  }

  const fromEnv = parseTraceEnvValue(input.env?.BEACHSIDE_TRACES);

  let localEnabled: boolean | undefined;
  let source: TracePolicySource | undefined;
  let reason: string | undefined;

  if (input.flag !== undefined) {
    localEnabled = input.flag;
    source = "flag";
    reason = input.flagReason ?? (input.flag ? "--trace" : "--no-trace");
  } else if (fromEnv !== undefined) {
    localEnabled = fromEnv;
    source = "env";
    reason = fromEnv
      ? "BEACHSIDE_TRACES"
      : `BEACHSIDE_TRACES=${input.env?.BEACHSIDE_TRACES?.trim() ?? "0"}`;
  } else if (input.profileTrace !== undefined) {
    localEnabled = input.profileTrace;
    source = "profile";
    reason = input.profileName ? `profile ${input.profileName}` : "profile";
  } else if (input.configTrace !== undefined) {
    localEnabled = input.configTrace;
    source = "config";
    reason = "beachside.json";
  }

  if (localEnabled === false && source && reason) {
    return {
      enabled: false,
      explicit: false,
      source,
      reason,
      endpoint: null,
      baseEndpoint: null,
      host: null,
      customOtelBackoff: false,
    };
  }

  const explicit = localEnabled === true;

  if (input.signedIn === false) {
    return {
      enabled: false,
      explicit,
      source: "signed_out",
      reason: input.signedOutReason ?? "signed out",
      endpoint: null,
      baseEndpoint: null,
      host: null,
      customOtelBackoff: false,
    };
  }

  if (input.hasActiveOrg === false) {
    return {
      enabled: false,
      explicit,
      source: "signed_out",
      reason: "no active org",
      endpoint: null,
      baseEndpoint: null,
      host: null,
      customOtelBackoff: false,
    };
  }

  if (localEnabled === undefined) {
    if (input.orgDefault === "unavailable") {
      return {
        enabled: false,
        explicit: false,
        source: "org_default",
        reason: "org config unavailable",
        endpoint: null,
        baseEndpoint: null,
        host: null,
        customOtelBackoff: false,
      };
    }

    if (input.orgDefault === false) {
      return {
        enabled: false,
        explicit: false,
        source: "org_default",
        reason: "org Defaults",
        endpoint: null,
        baseEndpoint: null,
        host: null,
        customOtelBackoff: false,
      };
    }

    if (input.orgDefault === undefined && input.signedIn !== true) {
      return {
        enabled: false,
        explicit: false,
        source: "signed_out",
        reason: input.signedOutReason ?? "signed out",
        endpoint: null,
        baseEndpoint: null,
        host: null,
        customOtelBackoff: false,
      };
    }

    source = "org_default";
    reason = "org default";
  }

  const tracesUrl = input.tracesUrl ?? input.env?.BEACHSIDE_TRACES_URL;
  const cloudUrl = input.cloudUrl ?? input.env?.BEACHSIDE_CLOUD_URL;
  const endpoints = resolveTraceEndpoints({ tracesUrl, cloudUrl });

  if (!endpoints) {
    const hasTracesUrl = Boolean(tracesUrl?.trim());

    return {
      enabled: false,
      explicit,
      source: "missing_traces_url",
      reason: hasTracesUrl
        ? "invalid BEACHSIDE_TRACES_URL"
        : "set BEACHSIDE_TRACES_URL for custom cloud URL",
      endpoint: null,
      baseEndpoint: null,
      host: null,
      customOtelBackoff: false,
    };
  }

  const networkWarning = restrictedNetworkWarning(input.networkPolicy, {
    allowlist: input.networkAllowlist,
    tracesUrl: endpoints.baseEndpoint,
  });

  const customOtelBackoff =
    !explicit && Boolean(input.sandboxHasCustomOtel || hasUserOtelEnv(input.userOtelEnv));

  const host = new URL(endpoints.baseEndpoint).host;

  return {
    enabled: true,
    explicit,
    source: source ?? "org_default",
    reason: reason ?? "org default",
    endpoint: endpoints.tracesUrl,
    baseEndpoint: endpoints.baseEndpoint,
    host,
    ...(networkWarning && { networkWarning }),
    customOtelBackoff,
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
