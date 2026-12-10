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
 * from an explicit traces URL and control-plane URL. Returns `null` when a non-default,
 * non-loopback control plane is configured without an explicit traces URL (so self-hosted
 * ingest tokens are never sent to hosted `otlp.beachside.sh`), or when an explicit traces URL
 * is invalid / plaintext non-loopback HTTP.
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

    if (parsed.origin !== new URL(DEFAULT_CLOUD_URL).origin && !isLoopbackHost(parsed.hostname))
      return null;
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
  TRACEPARENT: string;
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

/** Build the three OTLP environment variables placed into a traced sandbox or command. */
export function buildTraceEnv(
  ingestToken: string,
  traceparent: string,
  endpoint = DEFAULT_OTLP_ENDPOINT,
): TraceEnv {
  return {
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${ingestToken}`,
    TRACEPARENT: traceparent,
  };
}

/** Clamp a sandbox lifetime to the control plane's trace ingest token TTL bounds (60s..86400s). */
export function clampTraceTtlSeconds(ttlSeconds: number | undefined): number | undefined {
  if (ttlSeconds === undefined || !Number.isFinite(ttlSeconds)) return undefined;

  return Math.min(86_400, Math.max(60, Math.round(ttlSeconds)));
}

/**
 * Warning when tracing is enabled on a restricted network policy that may prevent spans from
 * reaching `otlp.beachside.sh`, or `undefined` when outbound internet access is enabled.
 */
export function restrictedNetworkWarning(networkPolicy: string | undefined): string | undefined {
  if (!networkPolicy || networkPolicy === "internet" || networkPolicy.endsWith("-default"))
    return undefined;

  if (networkPolicy === "blocked")
    return 'Tracing is enabled, but network is blocked; agent spans will be lost because the sandbox cannot reach otlp.beachside.sh (use network "internet" or allow otlp.beachside.sh).';

  return `Tracing is enabled with restricted network (${networkPolicy}); agent spans will be lost unless otlp.beachside.sh is allowed.`;
}
