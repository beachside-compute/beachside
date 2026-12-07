import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { Beachside, Image } from "beachside";
import { daytona } from "@beachside/daytona";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";

const manager = new AsyncLocalStorageContextManager().enable();

const provider = new TracerProvider({
  spanProcessors: [
    new BatchSpanProcessor({
      exporter: new OTLPTraceExporter({
        url: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "http://127.0.0.1:4318/v1/traces",
        timeoutMillis: 1000,
      }),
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

try {
  const client = await Beachside.connect(
    daytona({
      apiKey: process.env.DAYTONA_API_KEY!,
      target: process.env.DAYTONA_TARGET ?? "us",
      ttlMinutes: 15,
      network: "daytona-default",
    }),
  );

  try {
    await trace.getTracer("my-application").startActiveSpan("beachside-demo", async (span) => {
      try {
        const box = await client.sandboxes.create({
          environment: Image.prepared("daytona-small"),
        });

        await box.destroy();
      } finally {
        span.end();
      }
    });
  } finally {
    await client.close();
  }
} finally {
  try {
    await provider.shutdown();
  } finally {
    trace.disable();
    propagation.disable();
    context.disable();
  }
}
