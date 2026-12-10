import { context, trace } from "@opentelemetry/api";

/** Where the CLI signs in and the SDK sends records unless told otherwise. */
export const DEFAULT_CLOUD_URL = "https://cloud.beachsidecompute.com";

/** Hosted OTLP/HTTP base endpoint for Beachside Traces. */
export const DEFAULT_OTLP_ENDPOINT = "https://otlp.beachside.sh";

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
