import { afterEach, expect, test } from "bun:test";
import { ProxyTracerProvider, trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { Beachside, Image } from "./index";
import {
  BuiltInTracer,
  DEFAULT_OTLP_TRACES_URL,
  type OtlpExportTraceServiceRequest,
  type OtlpSpan,
} from "./builtin-tracer";
import { fixtureAdapter } from "../../sdk-qualification/observability/adapter";

type CapturedRequest = {
  url: string;
  method: string;
  headers: Headers;
  payload: OtlpExportTraceServiceRequest;
  rawBody: string;
};

function createOtlpStub() {
  const requests: CapturedRequest[] = [];
  const waiters: Array<() => void> = [];

  const fetchStub: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request ? input : new Request(input, init);
      const rawBody = await request.text();
      // SAFETY: The stub only receives OTLP/HTTP JSON payloads produced by BuiltInTracer.
      const payload = JSON.parse(rawBody) as OtlpExportTraceServiceRequest;

      requests.push({
        url: request.url,
        method: request.method,
        headers: request.headers,
        payload,
        rawBody,
      });

      for (const resolve of waiters.splice(0)) resolve();

      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
    { preconnect: () => {} },
  );

  function allSpans(): OtlpSpan[] {
    return requests.flatMap((req) =>
      req.payload.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)),
    );
  }

  async function waitForSpans(predicate: (spans: OtlpSpan[]) => boolean, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;

    while (!predicate(allSpans())) {
      const remaining = deadline - Date.now();

      if (remaining <= 0) throw new Error("Timed out waiting for OTLP spans");

      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 50));

        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  return { fetchStub, requests, allSpans, waitForSpans };
}

function attrValue(span: OtlpSpan, key: string): string | number | boolean | undefined {
  const entry = span.attributes.find((a) => a.key === key);

  if (!entry) return undefined;

  if ("stringValue" in entry.value) return entry.value.stringValue;

  if ("boolValue" in entry.value) return entry.value.boolValue;

  if ("intValue" in entry.value) return Number(entry.value.intValue);

  if ("doubleValue" in entry.value) return entry.value.doubleValue;

  return undefined;
}

const savedEnv = {
  BEACHSIDE_TRACES: process.env.BEACHSIDE_TRACES,
  BEACHSIDE_TRACES_URL: process.env.BEACHSIDE_TRACES_URL,
  BEACHSIDE_TOKEN: process.env.BEACHSIDE_TOKEN,
  BEACHSIDE_CLOUD_REPORTING: process.env.BEACHSIDE_CLOUD_REPORTING,
};

afterEach(() => {
  trace.disable();

  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("OTLP JSON matches spec for create and all four phases (prepare, submit, wait, observe)", async () => {
  const otlp = createOtlpStub();
  const fixture = fixtureAdapter();
  // Disable cloud fleet sync so the stub fetch only sees OTLP trace POSTs.
  process.env.BEACHSIDE_CLOUD_REPORTING = "0";

  const client = await Beachside.connect({
    ...fixture,
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      fetch: otlp.fetchStub,
    },
  });

  // Built-in tracer must never register itself as the global OpenTelemetry provider.
  const globalProvider = trace.getTracerProvider();
  expect(globalProvider).toBeInstanceOf(ProxyTracerProvider);

  if (globalProvider instanceof ProxyTracerProvider) {
    expect(globalProvider.getDelegateTracer("beachside")).toBeUndefined();
  }

  // Convenience create produces beachside.sandbox.create + prepare, submit, wait.
  const box = await client.sandboxes.create({ environment: Image.prepared("alpine") });
  await box.destroy();

  // Explicit observe exercises the fourth phase (beachside.observe).
  const pendingFixture = fixtureAdapter({ observePending: 1 });

  const pendingClient = await Beachside.connect({
    ...pendingFixture,
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      fetch: otlp.fetchStub,
    },
  });

  const op = await pendingClient.sandboxes.submitCreate({ environment: Image.prepared("alpine") });

  await pendingClient.operations.observe({
    scope: pendingClient.scope,
    kind: "create",
    operationId: op.reference.operationId,
    submissionId: op.reference.submissionId,
    token: op.reference.token,
    tokenVersion: op.reference.tokenVersion,
  });

  await client.close();
  await pendingClient.close();

  await otlp.waitForSpans(
    (spans) =>
      spans.some((s) => s.name === "beachside.sandbox.create") &&
      spans.some((s) => s.name === "beachside.observe") &&
      spans.some((s) => s.name === "beachside.close"),
  );

  // Verify default endpoint and bearer auth header.
  expect(otlp.requests.length).toBeGreaterThan(0);

  for (const req of otlp.requests) {
    expect(req.url).toBe(DEFAULT_OTLP_TRACES_URL);
    expect(req.method).toBe("POST");
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.headers.get("authorization")).toBe("Bearer bst_test_org_token");
  }

  // Verify OTLP resource and scope envelope.
  const firstEnvelope = otlp.requests[0]!.payload.resourceSpans[0]!;

  expect(firstEnvelope.resource.attributes.find((a) => a.key === "service.name")?.value).toEqual({
    stringValue: "beachside",
  });
  expect(firstEnvelope.scopeSpans[0]!.scope.name).toBe("beachside");
  expect(firstEnvelope.scopeSpans[0]!.scope.version).toMatch(/^\d+\.\d+\.\d+/);

  const spans = otlp.allSpans();
  const createSpan = spans.find((s) => s.name === "beachside.sandbox.create");
  expect(createSpan).toBeDefined();

  // W3C traceId (32 hex), spanId (16 hex), OTLP INTERNAL kind (1), nanosecond string timestamps.
  expect(createSpan!.traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(createSpan!.spanId).toMatch(/^[0-9a-f]{16}$/);
  expect(createSpan!.parentSpanId).toBeUndefined();
  expect(createSpan!.kind).toBe(1);
  expect(createSpan!.startTimeUnixNano).toMatch(/^\d+$/);
  expect(createSpan!.endTimeUnixNano).toMatch(/^\d+$/);
  expect(BigInt(createSpan!.endTimeUnixNano) >= BigInt(createSpan!.startTimeUnixNano)).toBe(true);
  expect(createSpan!.status.code).toBe(0);
  expect(attrValue(createSpan!, "beachside.operation.type")).toBe("create");
  expect(attrValue(createSpan!, "beachside.call.outcome")).toBe("success");
  expect(attrValue(createSpan!, "beachside.effect")).toBe("applied");

  // Phase children of create: prepare, submit, wait all share create's traceId and parentSpanId.
  const createChildren = spans.filter((s) => s.parentSpanId === createSpan!.spanId);
  const childNames = createChildren.map((s) => s.name);
  expect(childNames).toContain("beachside.prepare");
  expect(childNames).toContain("beachside.submit");
  expect(childNames).toContain("beachside.wait");

  for (const phase of ["prepare", "submit", "wait"] as const) {
    const phaseSpan = createChildren.find((s) => s.name === `beachside.${phase}`)!;
    expect(phaseSpan.traceId).toBe(createSpan!.traceId);
    expect(phaseSpan.parentSpanId).toBe(createSpan!.spanId);
    expect(phaseSpan.kind).toBe(1);
    expect(attrValue(phaseSpan, "beachside.phase")).toBe(phase);
    expect(attrValue(phaseSpan, "beachside.operation.type")).toBe("create");
  }

  const waitSpan = createChildren.find((s) => s.name === "beachside.wait")!;
  expect(attrValue(waitSpan, "beachside.wait.poll_count")).toBe(1);
  expect(waitSpan.events?.some((e) => e.name === "beachside.state")).toBe(true);

  // Fourth phase: observe.
  const observeSpan = spans.find((s) => s.name === "beachside.observe");
  expect(observeSpan).toBeDefined();
  expect(observeSpan!.kind).toBe(1);
  expect(attrValue(observeSpan!, "beachside.phase")).toBe("observe");
  expect(attrValue(observeSpan!, "beachside.operation.type")).toBe("create");
  expect(attrValue(observeSpan!, "beachside.operation.state")).toBe("pending");
});

test("a registered global provider suppresses the built-in tracer regardless of registration order", async () => {
  const otlp = createOtlpStub();
  const fixture = fixtureAdapter();
  process.env.BEACHSIDE_CLOUD_REPORTING = "0";

  // Connect BEFORE registering any global OpenTelemetry provider.
  const client = await Beachside.connect({
    ...fixture,
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      fetch: otlp.fetchStub,
    },
  });

  // Now register an application TracerProvider AFTER Beachside.connect().
  const exporter = new InMemorySpanExporter();

  const appProvider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });

  trace.setGlobalTracerProvider(appProvider);

  const box = await client.sandboxes.create({ environment: Image.prepared("alpine") });
  await box.destroy();
  await client.close();

  // Give any accidental async flush a chance to fire.
  await new Promise((resolve) => setTimeout(resolve, 25));

  // The application provider received create/destroy/close spans; only beachside.connect
  // (which ran before registration) could have gone to the built-in tracer.
  const appSpanNames = exporter.getFinishedSpans().map((s) => s.name);
  expect(appSpanNames).toContain("beachside.sandbox.create");
  expect(appSpanNames).toContain("beachside.prepare");
  expect(appSpanNames).toContain("beachside.submit");
  expect(appSpanNames).toContain("beachside.wait");
  expect(appSpanNames).toContain("beachside.sandbox.destroy");

  const builtInSpanNames = otlp.allSpans().map((s) => s.name);
  expect(builtInSpanNames).not.toContain("beachside.sandbox.create");
  expect(builtInSpanNames).not.toContain("beachside.prepare");
  expect(builtInSpanNames).not.toContain("beachside.submit");
  expect(builtInSpanNames).not.toContain("beachside.wait");
  expect(builtInSpanNames).not.toContain("beachside.sandbox.destroy");

  await appProvider.shutdown();
});

test("a global provider registered before connect suppresses all built-in spans including connect", async () => {
  const otlp = createOtlpStub();
  const fixture = fixtureAdapter();
  process.env.BEACHSIDE_CLOUD_REPORTING = "0";

  const exporter = new InMemorySpanExporter();

  const appProvider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });

  trace.setGlobalTracerProvider(appProvider);

  const client = await Beachside.connect({
    ...fixture,
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      fetch: otlp.fetchStub,
    },
  });

  const box = await client.sandboxes.create({ environment: Image.prepared("alpine") });
  await box.destroy();
  await client.close();

  await new Promise((resolve) => setTimeout(resolve, 25));

  expect(exporter.getFinishedSpans().map((s) => s.name)).toContain("beachside.connect");
  expect(exporter.getFinishedSpans().map((s) => s.name)).toContain("beachside.sandbox.create");
  expect(otlp.requests).toHaveLength(0);

  await appProvider.shutdown();
});

test("no forbidden fields (command, path, output, credentials) appear in OTLP JSON", async () => {
  const otlp = createOtlpStub();
  const fixture = fixtureAdapter();
  process.env.BEACHSIDE_CLOUD_REPORTING = "0";

  const client = await Beachside.connect({
    ...fixture,
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_CANARY_TOKEN_SECRET",
      fetch: otlp.fetchStub,
    },
  });

  const box = await client.sandboxes.create({
    environment: Image.prepared("CANARY_IMAGE_NAME"),
  });

  await expect(
    box.exec({
      command: { kind: "argv", argv: ["CANARY_COMMAND_ARG"] },
      maxOutputBytes: 1024,
    }),
  ).rejects.toMatchObject({ code: "NONZERO_EXIT", effect: "applied" });

  await box.readFile("/CANARY_SECRET_PATH.txt");
  await box.writeFile("/CANARY_WRITE_PATH.txt", new TextEncoder().encode("CANARY_FILE_OUTPUT"));
  await box.destroy();
  await client.close();

  await otlp.waitForSpans((spans) => spans.some((s) => s.name === "beachside.close"));

  const allBodies = otlp.requests.map((r) => r.rawBody).join("\n");
  expect(allBodies).not.toContain("CANARY");
  expect(allBodies).not.toContain("bst_CANARY_TOKEN_SECRET");
  expect(allBodies).not.toContain("stdout");
  expect(allBodies).not.toContain("stderr");

  const execSpan = otlp.allSpans().find((s) => s.name === "beachside.exec");
  expect(execSpan).toBeDefined();
  expect(execSpan!.status.code).toBe(2); // OTLP STATUS_CODE_ERROR
  expect(attrValue(execSpan!, "beachside.error.code")).toBe("NONZERO_EXIT");
  expect(attrValue(execSpan!, "beachside.exec.exit_code")).toBe(7);
});

test("an unreachable or failing OTLP endpoint never fails or slows an operation", async () => {
  const failingFetch: typeof fetch = Object.assign(
    async (): Promise<Response> => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:4318");
    },
    { preconnect: () => {} },
  );

  const fixture = fixtureAdapter();
  process.env.BEACHSIDE_CLOUD_REPORTING = "0";

  const client = await Beachside.connect({
    ...fixture,
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      tracesUrl: "http://127.0.0.1:1/v1/traces",
      fetch: failingFetch,
    },
  });

  const box = await client.sandboxes.create({ environment: Image.prepared("alpine") });
  await box.destroy();
  await client.close();

  // Also verify a hanging endpoint does not block create or close.
  let aborted = false;

  const hangingFetch: typeof fetch = Object.assign(
    (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
    { preconnect: () => {} },
  );

  const slowStart = performance.now();

  const client2 = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      fetch: hangingFetch,
    },
  });

  const box2 = await client2.sandboxes.create({ environment: Image.prepared("alpine") });
  await box2.destroy();
  await client2.close();
  const elapsedMs = performance.now() - slowStart;

  // Must return well before any 5s export timeout.
  expect(elapsedMs).toBeLessThan(1500);
  expect(aborted).toBe(false);
});

test("BEACHSIDE_TRACES=1 works through the CLI cloud:false path and respects tracing:false", async () => {
  const otlp = createOtlpStub();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      return otlp.fetchStub(request);
    },
  });

  try {
    process.env.BEACHSIDE_TRACES = "1";
    process.env.BEACHSIDE_TOKEN = "bst_cli_token";
    process.env.BEACHSIDE_TRACES_URL = new URL("/v1/traces", server.url).href;

    // The CLI calls Beachside.connect(adapter, { cloud: false }).
    const client = await Beachside.connect({
      ...fixtureAdapter(),
      config: {},
      credentials: {},
      cloud: false,
    });

    const box = await client.sandboxes.create({ environment: Image.prepared("alpine") });
    await box.destroy();
    await client.close();

    await otlp.waitForSpans((spans) => spans.some((s) => s.name === "beachside.sandbox.create"));
    expect(otlp.requests[0]!.headers.get("authorization")).toBe("Bearer bst_cli_token");

    // tracing: false suppresses built-in traces even when BEACHSIDE_TRACES=1.
    const beforeCount = otlp.requests.length;

    const disabledClient = await Beachside.connect({
      ...fixtureAdapter(),
      config: {},
      credentials: {},
      tracing: false,
      cloud: false,
    });

    const box2 = await disabledClient.sandboxes.create({ environment: Image.prepared("alpine") });
    await box2.destroy();
    await disabledClient.close();

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(otlp.requests.length).toBe(beforeCount);
  } finally {
    await server.stop(true);
  }
});

test("BuiltInTracer flushes pending spans on clean beforeExit", async () => {
  const otlp = createOtlpStub();

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bst_exit_token",
    fetch: otlp.fetchStub,
    flushIntervalMs: 60_000,
    batchSize: 100,
  });

  const span = tracer.startSpan("beachside.sandbox.create");
  span.end();

  // Not flushed yet because batchSize=100 and interval=60s.
  expect(otlp.requests).toHaveLength(0);

  // Simulate Node/Bun clean exit hook.
  process.emit("beforeExit", 0);

  await otlp.waitForSpans((spans) => spans.some((s) => s.name === "beachside.sandbox.create"));
  expect(otlp.requests).toHaveLength(1);
  tracer.dispose();
});
