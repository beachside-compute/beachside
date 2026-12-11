import { context, trace } from "@opentelemetry/api";

/** Where the CLI signs in and the SDK sends records unless told otherwise. */
export const DEFAULT_CLOUD_URL = "https://cloud.beachsidecompute.com";

/** Hosted OTLP/HTTP base endpoint for Beachside Traces. */
export const DEFAULT_OTLP_ENDPOINT = "https://otlp.beachside.sh";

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
