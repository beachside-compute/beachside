import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { context, propagation, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { Beachside, Image, diagnosticContext } from "beachside";
import { acme, metrics } from "@acme/beachside-adapter";

const manager = new AsyncLocalStorageContextManager().enable();

const exporter = new InMemorySpanExporter();

const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

context.setGlobalContextManager(manager);

propagation.setGlobalPropagator(
  new CompositePropagator({
    propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
  }),
);

trace.setGlobalTracerProvider(provider);

const client = await Beachside.connect({
  adapter: acme,
  config: { region: "us" },
  credentials: { token: "fixture" },
});

const tracer = trace.getTracer("application");

const parents = [tracer.startSpan("request-a"), tracer.startSpan("request-b")];

const outgoing = propagation.setBaggage(
  trace.setSpan(ROOT_CONTEXT, parents[0]),
  propagation.createBaggage({ fixture: { value: "packed" } }),
);

const carrier = {};

propagation.inject(outgoing, carrier);

const incoming = propagation.extract(ROOT_CONTEXT, carrier);

assert.equal(trace.getSpanContext(incoming)?.spanId, parents[0].spanContext().spanId);

assert.equal(propagation.getBaggage(incoming)?.getEntry("fixture")?.value, "packed");

await Promise.all(
  parents.map((parent) =>
    context.with(trace.setSpan(context.active(), parent), async () => {
      await Promise.resolve();
      const box = await client.sandboxes.create({ environment: Image.prepared("image-1") });
      await box.destroy();
    }),
  ),
);

parents.forEach((parent) => parent.end());

await client.close();

const spans = exporter.getFinishedSpans();

const sdkVersion = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.resolve("beachside")), "utf8"),
).version;

for (const span of spans) {
  if (span.instrumentationScope.name === "beachside")
    assert.equal(span.instrumentationScope.version, sdkVersion);
}

const creates = spans.filter((s) => s.name === "beachside.sandbox.create");

assert.equal(creates.length, 2);

assert.deepEqual(
  creates.map((s) => s.parentSpanContext.spanId).sort(),
  parents.map((s) => s.spanContext().spanId).sort(),
);

assert.equal(spans.filter((s) => s.name === "beachside.sandbox.submit_create").length, 0);

assert(!JSON.stringify(spans.map((s) => s.attributes)).includes("CANARY"));

assert.equal(metrics.creates, 2);

assert.equal(metrics.destroys, 2);

assert.equal(metrics.closes, 1);

await provider.shutdown();

trace.disable();

propagation.disable();

context.disable();

assert.equal(diagnosticContext(new Error("CANARY_MESSAGE")).recoveryAvailable, false);

console.log("packed direct SDK shares application OTel context and safe diagnostics");
