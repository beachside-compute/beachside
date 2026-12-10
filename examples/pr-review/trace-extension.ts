/**
 * OpenTelemetry Pi extension written into the PR review sandbox (`${OTEL_DIR}/trace-extension.mjs`).
 * When `OTEL_EXPORTER_OTLP_ENDPOINT` is present (injected by Beachside's `trace: true`), it uses
 * `@opentelemetry/sdk-trace` (`TracerProvider` + `BatchSpanProcessor`) and
 * `@opentelemetry/exporter-trace-otlp-http` (`OTLPTraceExporter`) to stream `pi.run`, `pi.model`
 * (with `gen_ai.*` model and token usage attributes), and `pi.tool.<name>` spans joined to the
 * enclosing `TRACEPARENT`.
 */
export function traceExtensionSource(): string {
  return `import { defaultTextMapGetter, ROOT_CONTEXT, SpanStatusCode, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();

function extractParentContext() {
  const carrier = {};
  if (process.env.TRACEPARENT) carrier.traceparent = process.env.TRACEPARENT;
  if (process.env.TRACESTATE) carrier.tracestate = process.env.TRACESTATE;
  return new W3CTraceContextPropagator().extract(ROOT_CONTEXT, carrier, defaultTextMapGetter);
}

export default function prReviewTracing(pi) {
  if (!endpoint) return;

  const exporter = new OTLPTraceExporter({
    url: \`\${endpoint.replace(/\\/+$/, "")}/v1/traces\`,
    timeoutMillis: 5_000,
  });
  const processor = new BatchSpanProcessor({
    exporter,
    scheduledDelayMillis: 5_000,
    maxExportBatchSize: 100,
    exportTimeoutMillis: 5_000,
  });
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ "service.name": "pi-pr-review" }),
    spanProcessors: [processor],
  });
  const tracer = provider.getTracer("beachside.pr-review", "1.0.0");

  const rootParentCtx = extractParentContext();
  let runSpan = null;
  let runCtx = rootParentCtx;
  let modelSpan = null;
  let runFailed = false;
  let shutDown = false;
  const toolSpans = new Map();

  function finishSpan(span, isError = false) {
    if (!span) return;
    span.setStatus({ code: isError ? SpanStatusCode.ERROR : SpanStatusCode.OK });
    span.end();
  }

  function closeOpenSpans() {
    if (modelSpan) {
      finishSpan(modelSpan, true);
      modelSpan = null;
    }
    for (const span of toolSpans.values()) finishSpan(span, true);
    toolSpans.clear();
    if (runSpan) {
      finishSpan(runSpan, runFailed);
      runSpan = null;
    }
  }

  async function flush(shutdown = false) {
    if (shutDown) return;
    closeOpenSpans();

    try {
      if (shutdown) {
        shutDown = true;
        await provider.shutdown();
      } else {
        await provider.forceFlush();
      }
    } catch {
      // Never fail a review because telemetry export failed.
    }
  }

  pi.on("agent_start", () => {
    runFailed = false;
    runSpan = tracer.startSpan("pi.run", undefined, rootParentCtx);
    runCtx = trace.setSpan(rootParentCtx, runSpan);
  });

  pi.on("turn_start", (_event, ctx) => {
    if (modelSpan) finishSpan(modelSpan, true);
    const model = ctx?.model;
    const attributes = { "gen_ai.operation.name": "chat" };
    if (model?.provider) attributes["gen_ai.system"] = model.provider;
    if (model?.id) attributes["gen_ai.request.model"] = model.id;
    modelSpan = tracer.startSpan("pi.model", { attributes }, runCtx);
  });

  pi.on("message_end", (event) => {
    const msg = event?.message;
    if (!msg || msg.role !== "assistant" || !modelSpan) return;
    if (msg.provider) modelSpan.setAttribute("gen_ai.system", msg.provider);
    if (msg.model) modelSpan.setAttribute("gen_ai.request.model", msg.model);
    const usage = msg.usage;
    if (usage) {
      if (typeof usage.input === "number") {
        modelSpan.setAttribute("gen_ai.usage.input_tokens", usage.input);
      }
      if (typeof usage.output === "number") {
        modelSpan.setAttribute("gen_ai.usage.output_tokens", usage.output);
      }
    }
    const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
    if (failed) runFailed = true;
    finishSpan(modelSpan, failed);
    modelSpan = null;
  });

  pi.on("tool_execution_start", (event) => {
    const toolName = event?.toolName || "unknown";
    const span = tracer.startSpan(
      \`pi.tool.\${toolName}\`,
      { attributes: { "gen_ai.tool.name": toolName } },
      runCtx,
    );
    toolSpans.set(event?.toolCallId ?? span.spanContext().spanId, span);
  });

  pi.on("tool_execution_end", (event) => {
    const key = event?.toolCallId;
    const span = key ? toolSpans.get(key) : undefined;
    if (span) {
      finishSpan(span, Boolean(event?.isError));
      toolSpans.delete(key);
    }
  });

  pi.on("agent_end", async () => {
    await flush(false);
  });

  pi.on("session_shutdown", async () => {
    await flush(true);
  });
}
`;
}

/** Node script that writes the tracing extension to `path`, creating parent directories. */
export function traceExtensionScript(path: string): string {
  const source = traceExtensionSource();

  return [
    "(() => {",
    '  const fs = require("node:fs");',
    '  const path = require("node:path");',
    `  const target = ${JSON.stringify(path)};`,
    "  fs.mkdirSync(path.dirname(target), { recursive: true });",
    `  fs.writeFileSync(target, ${JSON.stringify(source)}, { mode: 0o600 });`,
    "})();",
  ].join("\n");
}
