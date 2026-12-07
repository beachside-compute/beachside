/* oxlint-disable anti-slop/no-unknown-parameters -- An application may catch any thrown value; diagnosticContext narrows it to a safe public record. */
import {
  BatchSpanProcessor,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import { context, propagation, trace } from "@opentelemetry/api";
import { captureBeachsideFailure } from "../../../apps/docs/examples/observability-sentry-capture";
import * as SentryNode from "@sentry/node";
import * as SentryBun from "@sentry/bun";

/** Application-owned OTel setup. The explicit endpoint must be a trusted collector. */
export function startOpenTelemetry(
  url: string,
  sampleRate = 1,
  headers: Record<string, string> = {},
) {
  const manager = new AsyncLocalStorageContextManager().enable();

  const provider = new TracerProvider({
    // A local budget sampler does not trust remote sampling decisions.
    sampler: new TraceIdRatioBasedSampler(sampleRate),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url, headers, timeoutMillis: 1000 }),
        maxQueueSize: 256,
        maxExportBatchSize: 64,
        exportTimeoutMillis: 1500,
      }),
    ],
  });

  context.setGlobalContextManager(manager);
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    }),
  );
  trace.setGlobalTracerProvider(provider);

  return {
    provider,
    async shutdown() {
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        await Promise.race([
          provider.shutdown(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Telemetry shutdown deadline")), 2000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        trace.disable();
        propagation.disable();
        context.disable();
      }
    },
  };
}

/** Datadog Agent/Collector OTLP HTTP input; no dd-trace or second tracing provider. */
export const startDatadog = startOpenTelemetry;

/** Released Sentry 11 OTLP integration, selected separately for each runtime. */
export function startSentry(
  dsn: string,
  runtime: "node" | "bun",
  transport?: SentryNode.NodeOptions["transport"],
  sampleRate = 1,
  beforeSend?: SentryNode.NodeOptions["beforeSend"],
) {
  const sentry = runtime === "bun" ? SentryBun : SentryNode;
  const endpoint = sentry.getOtlpTracesEndpoint(dsn);

  if (!endpoint) throw new Error("Invalid Sentry DSN");
  const otel = startOpenTelemetry(endpoint.url, sampleRate, endpoint.headers);
  sentry.init({
    dsn,
    enableOpenTelemetrySetup: false,
    integrations: [sentry.openTelemetryIntegration()],
    transport,
    beforeSend,
  });

  return {
    ...otel,
    // Capture once inside the caller's active request context. Never capture the raw error.
    capture(error: unknown) {
      captureBeachsideFailure(error, sentry);
    },
    captureUnrelated(error: Error) {
      sentry.captureException(error, { tags: { feature: "checkout" } });
    },
    async shutdown() {
      try {
        await otel.shutdown();
      } finally {
        await sentry.close(2000);
      }
    },
  };
}
