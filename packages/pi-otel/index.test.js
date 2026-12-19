import { afterEach, expect, test } from "bun:test";
import piOtel from "./index.js";

const keys = [
  "OTEL_SERVICE_NAME",
  "OTEL_SDK_DISABLED",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "TRACEPARENT",
  "TRACESTATE",
];

const saved = new Map(keys.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function activate(env) {
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, env);
  const events = new Map();

  piOtel({ on: (name, handler) => events.set(name, handler) });

  return events;
}

test("no hooks without an endpoint or when OpenTelemetry is disabled", () => {
  expect(activate({}).size).toBe(0);
  expect(
    activate({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318", OTEL_SDK_DISABLED: "true" })
      .size,
  ).toBe(0);
});

test("Pi exports independent runs, overlapping tools and interruptions without message content", async () => {
  const payloads = [];

  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      payloads.push({
        path: new URL(request.url).pathname,
        auth: request.headers.get("authorization"),
        data: await request.json(),
      });

      return Response.json({});
    },
  });

  try {
    const hooks = activate({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: new URL("/custom", receiver.url).href,
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: "Authorization=Bearer%20test",
      OTEL_SERVICE_NAME: "investigator",
    });

    const emit = (event, data = {}) => hooks.get(event)(data, {});

    emit("agent_start");
    emit("turn_start");
    emit("message_end", {
      message: { role: "assistant", stopReason: "toolUse", content: "private output" },
    });
    emit("tool_execution_start", { toolName: "bash", toolCallId: "a", args: "private arguments" });
    emit("tool_execution_start", { toolName: "read", toolCallId: "b" });
    emit("tool_execution_end", { toolCallId: "b", isError: true, result: "private error" });
    emit("tool_execution_end", { toolCallId: "a", isError: false });
    await emit("agent_end");
    expect(payloads).toHaveLength(1);

    emit("agent_start");
    emit("turn_start");
    emit("message_end", {
      message: { role: "assistant", stopReason: "aborted", errorMessage: "private cause" },
    });
    await emit("agent_end");

    emit("agent_start");
    emit("turn_start");
    await emit("session_shutdown");

    expect(payloads).toHaveLength(3);
    expect(payloads[0]).toMatchObject({ path: "/custom", auth: "Bearer test" });
    expect(JSON.stringify(payloads)).not.toContain("private");
    const runs = payloads.map(({ data }) => data.resourceSpans[0]);

    expect(runs[0].resource.attributes).toContainEqual({
      key: "service.name",
      value: { stringValue: "investigator" },
    });
    const spans = runs.map((run) => run.scopeSpans[0].spans);

    expect(new Set(spans.map((batch) => batch[0].traceId)).size).toBe(3);
    expect(spans[0].map((span) => [span.name, span.status.code])).toEqual([
      ["pi.model", 1],
      ["pi.tool.read", 2],
      ["pi.tool.bash", 1],
      ["pi.run", 1],
    ]);

    for (const batch of spans.slice(1)) {
      expect(batch.map((span) => [span.name, span.status.code])).toEqual([
        ["pi.model", 2],
        ["pi.run", 2],
      ]);
    }
  } finally {
    await receiver.stop(true);
  }
});
