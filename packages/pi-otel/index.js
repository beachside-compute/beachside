import { defaultTextMapGetter, ROOT_CONTEXT, SpanStatusCode, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

function finish(span, failed) {
  if (!span) return;
  span.setStatus({ code: failed ? SpanStatusCode.ERROR : SpanStatusCode.OK });
  span.end();
}

export default function piOtel(pi) {
  const env = process.env;

  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return;

  if (!env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() && !env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim())
    return;

  // Keep Pi's tracer private. The exporter reads standard OTLP endpoint and header variables.
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ "service.name": env.OTEL_SERVICE_NAME?.trim() || "pi" }),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ timeoutMillis: 5_000 }),
        scheduledDelayMillis: 5_000,
        maxExportBatchSize: 100,
        exportTimeoutMillis: 5_000,
      }),
    ],
  });

  const tracer = provider.getTracer("@beachside/pi-otel");

  const parent = new W3CTraceContextPropagator().extract(
    ROOT_CONTEXT,
    { traceparent: env.TRACEPARENT, tracestate: env.TRACESTATE },
    defaultTextMapGetter,
  );

  let run;
  let runContext;
  let model;
  let failed;
  const tools = new Map();

  function endRun(interrupted = false) {
    if (!run) return;
    finish(model, true);

    for (const span of tools.values()) finish(span, true);
    finish(run, interrupted || failed || !!model || tools.size > 0);
    tools.clear();
    model = run = runContext = undefined;
  }

  pi.on("agent_start", () => {
    endRun(true);
    failed = false;
    run = tracer.startSpan("pi.run", undefined, parent);
    runContext = trace.setSpan(parent, run);
  });

  pi.on("turn_start", (_event, ctx) => {
    if (!run) return;
    finish(model, true);
    model = tracer.startSpan(
      "pi.model",
      {
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.system": ctx.model?.provider,
          "gen_ai.request.model": ctx.model?.id,
        },
      },
      runContext,
    );
  });

  pi.on("message_end", ({ message }) => {
    if (!model || message.role !== "assistant") return;
    const { provider, model: id, usage, stopReason } = message;

    if (provider) model.setAttribute("gen_ai.system", provider);

    if (id) model.setAttribute("gen_ai.request.model", id);

    if (Number.isSafeInteger(usage?.input))
      model.setAttribute("gen_ai.usage.input_tokens", usage.input);

    if (Number.isSafeInteger(usage?.output))
      model.setAttribute("gen_ai.usage.output_tokens", usage.output);
    const error = stopReason === "error" || stopReason === "aborted";

    if (error) failed = true;
    finish(model, error);
    model = undefined;
  });

  pi.on("tool_execution_start", ({ toolCallId, toolName }) => {
    if (!run) return;

    const span = tracer.startSpan(
      `pi.tool.${toolName}`,
      { attributes: { "gen_ai.tool.name": toolName } },
      runContext,
    );

    tools.set(toolCallId, span);
  });

  pi.on("tool_execution_end", ({ toolCallId, isError }) => {
    finish(tools.get(toolCallId), isError);
    tools.delete(toolCallId);
  });

  pi.on("agent_end", async () => {
    endRun();
    // A collector outage must not turn a successful agent run into a failure.
    await provider.forceFlush().catch(() => {});
  });

  pi.on("session_shutdown", async () => {
    endRun(true);
    await provider.shutdown().catch(() => {});
  });
}
