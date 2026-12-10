/**
 * Zero-dependency Pi extension written into the PR review sandbox. When `OTEL_EXPORTER_OTLP_ENDPOINT`
 * is present (injected by Beachside's `trace: true`), it exports `pi.run`, `pi.model` (with
 * `gen_ai.*` model and token usage attributes), and `pi.tool.<name>` spans over OTLP/HTTP JSON
 * linked to the enclosing `TRACEPARENT`.
 */
export function traceExtensionSource(): string {
  return `import { randomBytes } from "node:crypto";

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim().replace(/\\/$/, "");

function parseHeaders(raw) {
  const headers = { "content-type": "application/json" };
  if (!raw) return headers;
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim();
    if (key && value) headers[key] = value;
  }
  return headers;
}

function parseTraceParent(raw) {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec((raw ?? "").trim());
  return m ? { traceId: m[1].toLowerCase(), parentSpanId: m[2].toLowerCase() } : null;
}

function nowNano() {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

function encodeAttr(key, value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Number.isInteger(value)
      ? { key, value: { intValue: String(value) } }
      : { key, value: { doubleValue: value } };
  }
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  return { key, value: { stringValue: String(value) } };
}

export default function prReviewTracing(pi) {
  if (!endpoint) return;

  const headers = parseHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS);
  const incoming = parseTraceParent(process.env.TRACEPARENT);
  const traceId = incoming?.traceId ?? randomBytes(16).toString("hex");
  const rootParentId = incoming?.parentSpanId;

  const finished = [];
  let runSpan = null;
  let modelSpan = null;
  let flushed = false;
  const toolSpans = new Map();

  function startSpan(name, parentSpanId, attrs = {}) {
    return {
      traceId,
      spanId: randomBytes(8).toString("hex"),
      ...(parentSpanId ? { parentSpanId } : {}),
      name,
      kind: 1,
      startTimeUnixNano: nowNano(),
      attributes: Object.entries(attrs)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => encodeAttr(k, v)),
      status: { code: 1 },
    };
  }

  function endSpan(span, isError = false) {
    if (!span || span.endTimeUnixNano) return;
    span.endTimeUnixNano = nowNano();
    if (isError) span.status = { code: 2 };
    finished.push(span);
  }

  async function flush() {
    if (flushed) return;
    flushed = true;
    if (modelSpan) {
      endSpan(modelSpan, true);
      modelSpan = null;
    }
    for (const span of toolSpans.values()) endSpan(span, true);
    toolSpans.clear();
    if (runSpan) {
      endSpan(runSpan, false);
      runSpan = null;
    }
    if (finished.length === 0) return;

    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: "pi-pr-review" } }],
          },
          scopeSpans: [
            {
              scope: { name: "beachside.pr-review", version: "1.0.0" },
              spans: finished.splice(0, finished.length),
            },
          ],
        },
      ],
    };

    try {
      await fetch(\`\${endpoint}/v1/traces\`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Never fail a review because telemetry export failed.
    }
  }

  pi.on("agent_start", () => {
    flushed = false;
    runSpan = startSpan("pi.run", rootParentId);
  });

  pi.on("turn_start", (_event, ctx) => {
    if (modelSpan) endSpan(modelSpan, true);
    const model = ctx?.model;
    modelSpan = startSpan("pi.model", runSpan?.spanId ?? rootParentId, {
      "gen_ai.operation.name": "chat",
      ...(model?.provider ? { "gen_ai.system": model.provider } : {}),
      ...(model?.id ? { "gen_ai.request.model": model.id } : {}),
    });
  });

  pi.on("message_end", (event) => {
    const msg = event?.message;
    if (!msg || msg.role !== "assistant" || !modelSpan) return;
    if (msg.provider && !modelSpan.attributes.some((a) => a.key === "gen_ai.system")) {
      modelSpan.attributes.push(encodeAttr("gen_ai.system", msg.provider));
    }
    if (msg.model && !modelSpan.attributes.some((a) => a.key === "gen_ai.request.model")) {
      modelSpan.attributes.push(encodeAttr("gen_ai.request.model", msg.model));
    }
    const usage = msg.usage;
    if (usage) {
      if (typeof usage.input === "number") {
        modelSpan.attributes.push(encodeAttr("gen_ai.usage.input_tokens", usage.input));
      }
      if (typeof usage.output === "number") {
        modelSpan.attributes.push(encodeAttr("gen_ai.usage.output_tokens", usage.output));
      }
    }
    const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
    endSpan(modelSpan, failed);
    modelSpan = null;
  });

  pi.on("tool_execution_start", (event) => {
    const toolName = event?.toolName || "unknown";
    const span = startSpan(\`pi.tool.\${toolName}\`, runSpan?.spanId ?? rootParentId, {
      "gen_ai.tool.name": toolName,
    });
    toolSpans.set(event?.toolCallId ?? span.spanId, span);
  });

  pi.on("tool_execution_end", (event) => {
    const key = event?.toolCallId;
    const span = key ? toolSpans.get(key) : undefined;
    if (span) {
      endSpan(span, Boolean(event?.isError));
      toolSpans.delete(key);
    }
  });

  pi.on("agent_end", async () => {
    await flush();
  });

  pi.on("session_shutdown", async () => {
    await flush();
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
