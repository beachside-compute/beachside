import { afterEach, expect, test } from "bun:test";
import { trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import * as publicSdk from "./index";
import * as reportingSdk from "./reporting";
import { Beachside, Image, diagnosticContext } from "./index";
import { StateClient } from "./reporting";
import {
  BuiltInTracer,
  DEFAULT_OTLP_TRACES_URL,
  resolveBuiltInTracer,
  type OtlpExportTraceServiceRequest,
  type OtlpSpan,
} from "./builtin-tracer";
import { AdapterError, defineAdapter } from "@beachside/adapter";
import { z } from "zod";
import { resolveTraceEndpoints } from "./trace";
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
  const stateRows = new Map<string, { id: string; record: unknown; version: string }>();

  const fetchStub: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request ? input : new Request(input, init);

      if (!request.url.includes("/v1/traces")) {
        const pathname = new URL(request.url).pathname;
        const method = request.method.toUpperCase();

        if (pathname === "/api/token") {
          return Response.json({
            org: { id: "org_stub", slug: "stub-org", name: "Stub Org" },
            role: "developer",
            name: "stub",
          });
        }

        if (pathname.includes("/traces/tokens") && method === "POST") {
          return Response.json(
            {
              id: "trc_stub_1",
              token: "bsi_stub_ingest_token",
              sandboxId: null,
              expiresAt: "2030-01-01T00:00:00.000Z",
            },
            { status: 201 },
          );
        }

        if (method === "GET") {
          const existing = stateRows.get(pathname);

          return existing
            ? Response.json(existing)
            : Response.json({ error: { code: "not_found" } }, { status: 404 });
        }

        if (method === "DELETE") {
          stateRows.delete(pathname);

          return new Response(null, { status: 204 });
        }

        const parsed = z
          .object({ record: z.unknown() })
          .safeParse(await request.json().catch(() => null));

        if (parsed.success) {
          stateRows.set(pathname, {
            id: "sbx_00000000000000000001",
            record: parsed.data.record,
            version: "v1",
          });
        }

        return Response.json({ id: "sbx_00000000000000000001", version: "v1" }, { status: 201 });
      }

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
  BEACHSIDE_CLOUD_URL: process.env.BEACHSIDE_CLOUD_URL,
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
      spans.some((s) => s.name === "beachside.observe"),
  );

  // Verify default endpoint and bearer auth header.
  expect(otlp.requests.length).toBeGreaterThan(0);

  for (const req of otlp.requests) {
    expect(req.url).toBe(DEFAULT_OTLP_TRACES_URL);
    expect(req.method).toBe("POST");
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.headers.get("authorization")).toBe("Bearer bsi_stub_ingest_token");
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

  await otlp.waitForSpans((spans) => spans.some((s) => s.name === "beachside.sandbox.destroy"));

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
  const cloudStub = createOtlpStub();

  const failingFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);

      if (!url.includes("/v1/traces")) return cloudStub.fetchStub(input, init);
      throw new Error("connect ECONNREFUSED 127.0.0.1:4318");
    },
    { preconnect: () => {} },
  );

  const fixture = fixtureAdapter();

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
  const releasers: Array<() => void> = [];

  const hangingFetch: typeof fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);

      if (!url.includes("/v1/traces")) return cloudStub.fetchStub(input, init);

      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new Error("aborted"));

        init?.signal?.addEventListener("abort", onAbort, { once: true });

        releasers.push(() => {
          init?.signal?.removeEventListener("abort", onAbort);
          resolve(new Response("{}", { status: 200 }));
        });
      });
    },
    { preconnect: () => {} },
  );

  const slowStart = performance.now();

  try {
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
  } finally {
    for (const release of releasers) release();
  }
});

test("cloud:false and tracing:false suppress BEACHSIDE_TRACES=1 built-in traces", async () => {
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

    // cloud: false disables sending traces to Beachside Cloud even when BEACHSIDE_TRACES=1.
    const cloudOffClient = await Beachside.connect({
      ...fixtureAdapter(),
      config: {},
      credentials: {},
      cloud: false,
    });

    const box = await cloudOffClient.sandboxes.create({ environment: Image.prepared("alpine") });
    await box.destroy();
    await cloudOffClient.close();

    // tracing: false also suppresses built-in traces when cloud is enabled.
    const cloudFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);

        if (url.includes("/v1/traces")) return otlp.fetchStub(input, init);

        if (url.endsWith("/api/token")) {
          return Response.json({
            org: { id: "org_test", slug: "test-org", name: "Test Org" },
            role: "developer",
            name: "ci",
          });
        }

        const method = (init?.method ?? "GET").toUpperCase();

        if (method === "GET")
          return Response.json({ error: { code: "not_found" } }, { status: 404 });

        if (method === "DELETE") return new Response(null, { status: 204 });

        return Response.json(
          { id: "sbx_00000000000000000000000000", version: "v1" },
          { status: 201 },
        );
      },
      { preconnect: fetch.preconnect },
    );

    const tracingOffClient = await Beachside.connect({
      ...fixtureAdapter(),
      config: {},
      credentials: {},
      tracing: false,
      cloud: {
        traces: true,
        token: "bst_cli_token",
        fetch: cloudFetch,
      },
    });

    const box2 = await tracingOffClient.sandboxes.create({ environment: Image.prepared("alpine") });
    await box2.destroy();
    await tracingOffClient.close();

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(otlp.requests).toHaveLength(0);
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

test("tracesUrl enforces https/loopback, overrides default endpoint, and never leaks self-hosted tokens", async () => {
  const stub = createOtlpStub();

  // Explicit programmatic cloud.tracesUrl fails fast on plaintext non-loopback HTTP and malformed URLs.
  await expect(
    Beachside.connect({
      ...fixtureAdapter(),
      config: {},
      credentials: {},
      cloud: {
        traces: true,
        token: "bst_test_org_token",
        tracesUrl: "http://otlp.example.com/v1/traces",
      },
    }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

  await expect(
    Beachside.connect({
      ...fixtureAdapter(),
      config: {},
      credentials: {},
      cloud: {
        traces: true,
        token: "bst_test_org_token",
        tracesUrl: "not-a-url",
      },
    }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

  // Invalid BEACHSIDE_TRACES_URL env var warns and runs untraced rather than failing connect.
  const urlWarnings: string[] = [];

  process.env.BEACHSIDE_TRACES_URL = "http://otlp.example.com/v1/traces";

  const invalidEnvHttpClient = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      fetch: stub.fetchStub,
      onTraceWarning: (message) => urlWarnings.push(message),
    },
  });

  await invalidEnvHttpClient.close();
  expect(urlWarnings).toHaveLength(1);
  expect(urlWarnings[0]).toContain("Invalid BEACHSIDE_TRACES_URL");

  process.env.BEACHSIDE_TRACES_URL = "not-a-url";

  const malformedEnvClient = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      fetch: stub.fetchStub,
      onTraceWarning: (message) => urlWarnings.push(message),
    },
  });

  await malformedEnvClient.close();
  delete process.env.BEACHSIDE_TRACES_URL;
  expect(urlWarnings).toHaveLength(2);
  expect(urlWarnings[1]).toContain("Invalid BEACHSIDE_TRACES_URL");

  // Custom self-hosted cloud.url without explicit tracesUrl must not send tokens to otlp.beachside.sh.
  const selfHostedOtlp = createOtlpStub();

  const selfHostedClient = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.selfhosted.example",
      traces: true,
      token: "bst_self_hosted_token",
      fetch: selfHostedOtlp.fetchStub,
    },
  });

  const selfHostedBox = await selfHostedClient.sandboxes.create({
    environment: Image.prepared("alpine"),
  });

  await selfHostedBox.destroy();
  await selfHostedClient.close();
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(selfHostedOtlp.requests).toHaveLength(0);

  // Explicit cloud.tracesUrl overrides the endpoint (even with a custom cloud.url).
  const customEndpoint = "https://otlp.selfhosted.example/v1/traces";
  const overrideOtlp = createOtlpStub();

  const overrideClient = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.selfhosted.example",
      traces: true,
      tracesUrl: customEndpoint,
      token: "bst_self_hosted_token",
      fetch: overrideOtlp.fetchStub,
    },
  });

  const overrideBox = await overrideClient.sandboxes.create({
    environment: Image.prepared("alpine"),
  });

  await overrideBox.destroy();
  await overrideClient.close();

  await overrideOtlp.waitForSpans((spans) =>
    spans.some((s) => s.name === "beachside.sandbox.create"),
  );
  expect(overrideOtlp.requests[0]!.url).toBe(customEndpoint);
});

test("opening many clients does not accumulate process beforeExit listeners", async () => {
  const otlp = createOtlpStub();
  const baseline = process.listenerCount("beforeExit");

  const clients = await Promise.all(
    Array.from({ length: 15 }, () =>
      Beachside.connect({
        ...fixtureAdapter(),
        config: {},
        credentials: {},
        cloud: {
          traces: true,
          token: "bst_test_org_token",
          fetch: otlp.fetchStub,
        },
      }),
    ),
  );

  // At most one shared beforeExit listener is ever attached regardless of client count.
  expect(process.listenerCount("beforeExit") - baseline).toBeLessThanOrEqual(1);

  await Promise.all(clients.map((c) => c.close()));
  // Allow dispose() microtasks to untrack each tracer.
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(process.listenerCount("beforeExit")).toBe(baseline);
  expect(otlp.allSpans()).toHaveLength(0);
});

test("BuiltInTracer lazily resolves and caches a minted ingest token when no static token is set", async () => {
  const otlp = createOtlpStub();
  let resolveCalls = 0;

  const tracer = new BuiltInTracer({
    url: "https://otlp.beachside.sh/v1/traces",
    resolveToken: async () => {
      resolveCalls += 1;

      return "bsi_minted_from_oidc_token";
    },
    fetch: otlp.fetchStub,
    batchSize: 1,
    flushIntervalMs: 10,
  });

  const s1 = tracer.startSpan("beachside.sandbox.create");
  s1.end();
  await tracer.flush();

  const s2 = tracer.startSpan("beachside.sandbox.destroy");
  s2.end();
  await tracer.flush();
  tracer.dispose();

  expect(resolveCalls).toBe(1);
  expect(otlp.requests).toHaveLength(2);
  expect(otlp.requests[0]!.headers.get("authorization")).toBe("Bearer bsi_minted_from_oidc_token");
  expect(otlp.requests[1]!.headers.get("authorization")).toBe("Bearer bsi_minted_from_oidc_token");

  // Failed token resolution never throws and drops the batch quietly.
  const failingOtlp = createOtlpStub();

  const failingTracer = new BuiltInTracer({
    url: "https://otlp.beachside.sh/v1/traces",
    resolveToken: async () => {
      throw new Error("oidc unavailable");
    },
    fetch: failingOtlp.fetchStub,
    batchSize: 1,
  });

  const s3 = failingTracer.startSpan("beachside.sandbox.create");
  s3.end();
  await failingTracer.flush();
  failingTracer.dispose();

  expect(failingOtlp.requests).toHaveLength(0);
});

test("sandboxes.with joins create, exec, and cleanup destroy into one trace with beachside.sandbox.id", async () => {
  const otlp = createOtlpStub();
  const serverSandboxId = "sbx_abcdefghijklmnopqrst";

  const combinedFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);

      if (url.includes("/v1/traces")) return otlp.fetchStub(input, init);

      if (url.endsWith("/api/token")) {
        return Response.json({
          org: { id: "org_test", slug: "test-org", name: "Test Org" },
          role: "developer",
          name: "ci",
        });
      }

      if (url.includes("/traces/tokens") && (init?.method ?? "GET").toUpperCase() === "POST") {
        return Response.json(
          {
            id: "trc_host_1",
            token: "bsi_host_ingest_token",
            sandboxId: null,
            expiresAt: "2030-01-01T00:00:00.000Z",
          },
          { status: 201 },
        );
      }

      if ((init?.method ?? "GET").toUpperCase() === "DELETE")
        return new Response(null, { status: 204 });

      return Response.json({ id: serverSandboxId, version: "v1" }, { status: 201 });
    },
    { preconnect: fetch.preconnect },
  );

  const client = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      fetch: combinedFetch,
    },
  });

  await client.sandboxes.with({ environment: Image.prepared("alpine") }, async (box) => {
    await box
      .exec({ command: { kind: "argv", argv: ["echo", "hi"] }, maxOutputBytes: 1024 })
      .catch(() => undefined);
  });
  await client.close();

  await otlp.waitForSpans((spans) => spans.some((s) => s.name === "beachside.sandbox.with"));

  const spans = otlp.allSpans();
  const root = spans.find((s) => s.name === "beachside.sandbox.with");
  expect(root).toBeDefined();
  expect(root!.parentSpanId).toBeUndefined();

  // Every exported span in the session shares the same traceId and no standalone connect/close or
  // orphaned phase spans leak out as separate root traces.
  const roots = spans.filter((s) => !s.parentSpanId);
  expect(roots.map((s) => s.name)).toEqual(["beachside.sandbox.with"]);
  expect(new Set(spans.map((s) => s.traceId)).size).toBe(1);

  const createSpan = spans.find((s) => s.name === "beachside.sandbox.create");
  const execSpan = spans.find((s) => s.name === "beachside.exec");
  const destroySpan = spans.find((s) => s.name === "beachside.sandbox.destroy");

  expect(createSpan?.parentSpanId).toBe(root!.spanId);
  expect(execSpan?.parentSpanId).toBe(root!.spanId);
  expect(destroySpan?.parentSpanId).toBe(root!.spanId);

  // Server-assigned Cloud sandbox id (not clientRef) is stamped on the session and all sandbox operations.
  expect(attrValue(root!, "beachside.sandbox.id")).toBe(serverSandboxId);
  expect(attrValue(createSpan!, "beachside.sandbox.id")).toBe(serverSandboxId);
  expect(attrValue(execSpan!, "beachside.sandbox.id")).toBe(serverSandboxId);
  expect(attrValue(destroySpan!, "beachside.sandbox.id")).toBe(serverSandboxId);

  // Destroy's internal phases are nested under beachside.sandbox.destroy, not orphaned.
  const destroyPhases = spans.filter((s) => s.parentSpanId === destroySpan!.spanId);
  expect(destroyPhases.map((s) => s.name)).toContain("beachside.prepare");
  expect(destroyPhases.map((s) => s.name)).toContain("beachside.submit");
  expect(destroyPhases.map((s) => s.name)).toContain("beachside.wait");
});

test("BuiltInTracer omits standalone successful connect/close roots but exports errors", async () => {
  const otlp = createOtlpStub();

  // Standalone successful connect + close emits no root spans.
  const okClient = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      fetch: otlp.fetchStub,
    },
  });

  await okClient.close();
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(otlp.allSpans()).toHaveLength(0);

  const failingAdapter = {
    adapter: {
      ...fixtureAdapter().adapter,
      connect: async () => {
        throw new Error("provider unreachable");
      },
    },
  };

  await expect(
    Beachside.connect({
      ...failingAdapter,
      config: {},
      credentials: {},
      cloud: {
        traces: true,
        token: "bst_test_org_token",
        fetch: otlp.fetchStub,
      },
    }),
  ).rejects.toThrow();

  await otlp.waitForSpans((spans) => spans.some((s) => s.name === "beachside.connect"));
  const connectSpan = otlp.allSpans().find((s) => s.name === "beachside.connect");
  expect(connectSpan?.status.code).toBe(2);
});

test("processes.start instruments handle.wait as beachside.process.wait under the active trace", async () => {
  const otlp = createOtlpStub();
  const base = fixtureAdapter().adapter;

  const streamingAdapter = {
    adapter: {
      ...base,
      async connect(input: Parameters<typeof base.connect>[0]) {
        const session = await base.connect(input);

        return {
          ...session,
          processes: {
            supports: { execCapture: "text" as const },
            async start() {
              return {
                async wait() {
                  return { exitCode: 0 };
                },
                async detach() {},
              };
            },
          },
        };
      },
    },
  };

  const client = await Beachside.connect({
    ...streamingAdapter,
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_test_org_token",
      fetch: otlp.fetchStub,
    },
  });

  await client.sandboxes.with({ environment: Image.prepared("alpine") }, async (box) => {
    const proc = await box.processes.start({
      command: { kind: "argv", argv: ["echo", "hi"] },
      maxOutputBytes: 1024,
    });

    const exit = await proc.wait();
    const again = await proc.wait();

    expect(exit.exitCode).toBe(0);
    expect(again.exitCode).toBe(0);
  });

  await client.close();
  await otlp.waitForSpans((spans) => spans.some((s) => s.name === "beachside.sandbox.with"));

  const spans = otlp.allSpans();
  const root = spans.find((s) => s.name === "beachside.sandbox.with");
  const startSpan = spans.find((s) => s.name === "beachside.process.start");
  const waitSpans = spans.filter((s) => s.name === "beachside.process.wait");

  expect(root).toBeDefined();
  expect(startSpan?.parentSpanId).toBe(root!.spanId);
  expect(waitSpans).toHaveLength(1);
  expect(waitSpans[0]!.parentSpanId).toBe(root!.spanId);
});

test("BuiltInTracer.flush waits for follow-up drain when an earlier flush is in flight", async () => {
  let markFirstEntered!: () => void;

  const firstEntered = new Promise<void>((resolve) => {
    markFirstEntered = resolve;
  });

  let releaseFirst: (() => void) | undefined;
  let calls = 0;
  const exported: string[] = [];

  const fetchStub: typeof fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      calls++;

      // First export fails after blocking so its drain() exits with progressed=false; only the
      // chained follow-up flush() can export the queued spans on the second call.
      if (calls === 1) {
        markFirstEntered();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });

        return new Response("error", { status: 500 });
      }

      // SAFETY: The stub only receives OTLP/HTTP JSON payloads produced by BuiltInTracer.
      const payload = JSON.parse(String(init?.body ?? "{}")) as OtlpExportTraceServiceRequest;

      const names = payload.resourceSpans.flatMap((rs) =>
        rs.scopeSpans.flatMap((ss) => ss.spans.map((s) => s.name)),
      );

      exported.push(...names);

      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
    { preconnect: () => {} },
  );

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bst_race_token",
    fetch: fetchStub,
    flushIntervalMs: 60_000,
    batchSize: 100,
  });

  const first = tracer.startSpan("beachside.first");
  first.end();
  const firstFlush = tracer.flush();

  await firstEntered;

  const second = tracer.startSpan("beachside.second");
  second.end();
  const secondFlush = tracer.flush();

  releaseFirst!();
  await secondFlush;
  await firstFlush;

  expect(calls).toBe(2);
  expect(exported).toEqual(["beachside.second"]);
  tracer.dispose();
});

test("BuiltInTracer.flushOnExit untracks on failed resolveToken so beforeExit never loops", async () => {
  const beforeCount = process.listenerCount("beforeExit");
  let resolves = 0;

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    resolveToken: async () => {
      resolves++;

      return undefined;
    },
    flushIntervalMs: 60_000,
    batchSize: 100,
  });

  const span = tracer.startSpan("beachside.sandbox.create");
  span.end();

  expect(process.listenerCount("beforeExit")).toBeGreaterThanOrEqual(beforeCount);

  tracer.flushOnExit();
  await new Promise((resolve) => setTimeout(resolve, 25));

  expect(resolves).toBe(1);
  expect(process.listenerCount("beforeExit")).toBe(beforeCount);
});

test("BuiltInTracer invalidates cached resolveToken on HTTP 401 and ignores post-dispose spans", async () => {
  let tokenVersion = 0;
  const seenAuth: string[] = [];

  const fetchStub: typeof fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";

      seenAuth.push(auth);

      if (seenAuth.length === 1) return new Response("unauthorized", { status: 401 });

      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
    { preconnect: () => {} },
  );

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    resolveToken: async () => ({
      token: `bsi_v${++tokenVersion}`,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }),
    fetch: fetchStub,
    flushIntervalMs: 60_000,
    batchSize: 100,
  });

  const first = tracer.startSpan("beachside.first");
  first.end();
  await tracer.flush();

  const second = tracer.startSpan("beachside.second");
  second.end();
  await tracer.flush();

  // First batch hit 401 with bsi_v1, refreshed and retried immediately with bsi_v2; second batch reused bsi_v2.
  expect(seenAuth).toEqual(["Bearer bsi_v1", "Bearer bsi_v2", "Bearer bsi_v2"]);

  const beforeDispose = process.listenerCount("beforeExit");

  tracer.dispose();

  const afterDispose = tracer.startSpan("beachside.late");
  afterDispose.end();

  expect(process.listenerCount("beforeExit")).toBe(beforeDispose);
});

test("BuiltInTracer.runSpan nests child calls on the same traceId instead of starting a second root", async () => {
  const otlp = createOtlpStub();

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bsi_outer",
    fetch: otlp.fetchStub,
  });

  await tracer.runSpan("beachside.cli.run", {}, async () => {
    await tracer.runSpan("beachside.cli.create", {}, async () => {});
  });

  tracer.dispose();

  const spans = otlp.allSpans();
  const outer = spans.find((s) => s.name === "beachside.cli.run");
  const inner = spans.find((s) => s.name === "beachside.cli.create");

  expect(outer).toBeDefined();
  expect(inner).toBeDefined();
  expect(inner!.traceId).toBe(outer!.traceId);
  expect(inner!.parentSpanId).toBe(outer!.spanId);
});

test("resolveTraceEndpoints respects explicit tracesUrl and guards self-hosted cloudUrl", () => {
  expect(resolveTraceEndpoints({ tracesUrl: "https://otlp.staging.example/v1/traces" })).toEqual({
    tracesUrl: "https://otlp.staging.example/v1/traces",
    baseEndpoint: "https://otlp.staging.example",
  });

  expect(resolveTraceEndpoints({ cloudUrl: "https://cloud.selfhosted.example" })).toBeNull();

  expect(
    resolveTraceEndpoints({
      cloudUrl: "https://cloud.selfhosted.example",
      tracesUrl: "https://otlp.selfhosted.example",
    }),
  ).toEqual({
    tracesUrl: "https://otlp.selfhosted.example/v1/traces",
    baseEndpoint: "https://otlp.selfhosted.example",
  });

  expect(resolveTraceEndpoints({ tracesUrl: "http://insecure.example/v1/traces" })).toBeNull();
});

test("BuiltInTracer handles epoch-ms and non-finite start/end times safely", async () => {
  const otlp = createOtlpStub();

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bst_time_token",
    fetch: otlp.fetchStub,
    flushIntervalMs: 60_000,
    batchSize: 100,
  });

  const epochMs = 1_770_000_000_123;
  const s1 = tracer.startSpan("beachside.epoch", { startTime: epochMs });
  s1.end(epochMs + 50);

  const s2 = tracer.startSpan("beachside.nonfinite", { startTime: Number.NaN });
  s2.end(Number.POSITIVE_INFINITY);

  await tracer.flush();
  tracer.dispose();

  const spans = otlp.allSpans();
  const epochSpan = spans.find((s) => s.name === "beachside.epoch");
  const nonFiniteSpan = spans.find((s) => s.name === "beachside.nonfinite");

  expect(epochSpan?.startTimeUnixNano).toBe("1770000000123000000");
  expect(epochSpan?.endTimeUnixNano).toBe("1770000000173000000");
  expect(nonFiniteSpan?.startTimeUnixNano).toMatch(/^\d+$/);
});

test("BuiltInTracer normalizes base tracesUrl without /v1/traces", async () => {
  const otlp = createOtlpStub();

  const tracer = new BuiltInTracer({
    url: "https://otlp.custom.example/",
    token: "bst_custom_token",
    fetch: otlp.fetchStub,
    flushIntervalMs: 60_000,
    batchSize: 100,
  });

  const span = tracer.startSpan("beachside.sandbox.create");
  span.end();
  await tracer.flush();
  tracer.dispose();

  expect(otlp.requests).toHaveLength(1);
  expect(otlp.requests[0]!.url).toBe("https://otlp.custom.example/v1/traces");
});

test("default-on Cloud tracing exports spans on client.close() without BEACHSIDE_TRACES=1 and honors opt-outs", async () => {
  const otlp = createOtlpStub();

  const makeCloudFetch = (traceDefault?: boolean): typeof fetch =>
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);

        if (url.includes("/v1/traces")) return otlp.fetchStub(input, init);

        if (url.endsWith("/api/token")) {
          return Response.json({
            org: { id: "org_default_on", slug: "default-on", name: "Default On" },
            role: "developer",
            name: "ci",
            ...(traceDefault !== undefined && { traceDefault }),
          });
        }

        if (url.includes("/traces/tokens")) {
          return Response.json(
            {
              id: "trc_1",
              token: "bsi_default_on_token",
              sandboxId: "sbx_00000000000000000001",
              expiresAt: "2030-01-01T00:00:00.000Z",
            },
            { status: 201 },
          );
        }

        const method = (init?.method ?? "GET").toUpperCase();

        if (method === "GET")
          return Response.json({ error: { code: "not_found" } }, { status: 404 });

        if (method === "DELETE") return new Response(null, { status: 204 });

        return Response.json({ id: "sbx_00000000000000000001", version: "v1" }, { status: 201 });
      },
      { preconnect: () => {} },
    );

  // 1. Default-on: BEACHSIDE_TOKEN alone (no BEACHSIDE_TRACES=1) exports spans and flushes before close() resolves.
  const client = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      token: "bst_default_on",
      fetch: makeCloudFetch(true),
    },
  });

  const box = await client.sandboxes.create({ environment: Image.prepared("alpine") });
  await box.destroy();
  await client.close();

  // No waitForSpans() needed — await client.close() flushes queued spans before resolving.
  expect(otlp.allSpans().some((s) => s.name === "beachside.sandbox.create")).toBe(true);
  expect(otlp.allSpans().some((s) => s.name === "beachside.sandbox.destroy")).toBe(true);

  const countAfterDefaultOn = otlp.requests.length;

  // 2. Org Defaults.trace = false suppresses default-on export.
  const orgOffClient = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      token: "bst_org_off",
      fetch: makeCloudFetch(false),
    },
  });

  const box2 = await orgOffClient.sandboxes.create({ environment: Image.prepared("alpine") });
  await box2.destroy();
  await orgOffClient.close();
  expect(otlp.requests.length).toBe(countAfterDefaultOn);

  // 3. BEACHSIDE_TRACES=0 suppresses default-on export.
  process.env.BEACHSIDE_TRACES = "0";

  const envOffClient = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      token: "bst_env_off",
      fetch: makeCloudFetch(true),
    },
  });

  const box3 = await envOffClient.sandboxes.create({ environment: Image.prepared("alpine") });
  await box3.destroy();
  await envOffClient.close();
  expect(otlp.requests.length).toBe(countAfterDefaultOn);
});

test("BuiltInTracer deduplicates onWarning per HTTP failure status", async () => {
  const warnings: string[] = [];
  let attempts = 0;
  let status = 403;

  const fetchStub: typeof fetch = Object.assign(
    async (): Promise<Response> => {
      attempts++;

      return new Response("err", { status });
    },
    { preconnect: () => {} },
  );

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bsi_static",
    onWarning: (msg) => warnings.push(msg),
    fetch: fetchStub,
    flushIntervalMs: 60_000,
    batchSize: 100,
  });

  // Two 403 responses should only emit one deduplicated warning.
  tracer.startSpan("beachside.s1").end();
  await tracer.flush();
  tracer.startSpan("beachside.s2").end();
  await tracer.flush();

  expect(attempts).toBe(2);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("403");

  // A distinct status (429) emits its own warning once.
  status = 429;
  tracer.startSpan("beachside.s3").end();
  await tracer.flush();
  tracer.startSpan("beachside.s4").end();
  await tracer.flush();

  expect(attempts).toBe(4);
  expect(warnings).toHaveLength(2);
  expect(warnings[1]).toContain("429");
  tracer.dispose();
});

test("BuiltInTracer does not permanently latch isEnabled failure as true", async () => {
  const otlp = createOtlpStub();
  let calls = 0;

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bsi_static",
    enabledFailureTtlMs: 20,
    isEnabled: async () => {
      calls++;

      if (calls === 1) throw new Error("transient network error");

      return false;
    },
    fetch: otlp.fetchStub,
    flushIntervalMs: 60_000,
    batchSize: 100,
  });

  // First flush: isEnabled throws -> optimistic export, not permanently latched.
  tracer.startSpan("beachside.first").end();
  await tracer.flush();
  expect(otlp.allSpans()).toHaveLength(1);

  // Wait past enabledFailureTtlMs -> next flush re-checks isEnabled, sees false, drops spans.
  await new Promise((resolve) => setTimeout(resolve, 30));
  tracer.startSpan("beachside.second").end();
  await tracer.flush();
  expect(calls).toBe(2);
  expect(otlp.allSpans()).toHaveLength(1);
  tracer.dispose();
});

test("host tracer mints 1h bsi_ ingest token for static BEACHSIDE_TOKEN and client.flush() flushes before close", async () => {
  const otlp = createOtlpStub();
  const mintBodies: unknown[] = [];

  const combinedFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);

      if (url.includes("/v1/traces")) return otlp.fetchStub(input, init);

      if (url.endsWith("/api/token")) {
        return Response.json({
          org: { id: "org_test", slug: "test-org", name: "Test Org" },
          role: "developer",
          name: "ci",
        });
      }

      if (url.includes("/traces/tokens") && (init?.method ?? "GET").toUpperCase() === "POST") {
        mintBodies.push(init?.body ? JSON.parse(String(init.body)) : {});

        return Response.json(
          {
            id: "trc_host",
            token: "bsi_minted_host_token",
            sandboxId: null,
            expiresAt: "2030-01-01T00:00:00.000Z",
          },
          { status: 201 },
        );
      }

      return Response.json({ id: "sbx_abcdefghijklmnopqrst", version: "v1" }, { status: 201 });
    },
    { preconnect: fetch.preconnect },
  );

  const client = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      token: "bst_static_org_token",
      fetch: combinedFetch,
      retries: 0,
    },
  });

  try {
    await client.sandboxes.create({ environment: Image.prepared("alpine") });
    // Public client.flush() flushes queued spans without closing the client.
    await client.flush();

    expect(otlp.requests.length).toBeGreaterThanOrEqual(1);
    expect(otlp.requests[0]!.headers.get("authorization")).toBe("Bearer bsi_minted_host_token");
    expect(mintBodies).toContainEqual({ ttlSeconds: 3600 });
  } finally {
    await client.close();
  }
});

test("external global OTel TracerProvider emits one-time warning when deferring or splitting with explicit Cloud tracing", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  trace.setGlobalTracerProvider(provider);

  const deferredWarnings: string[] = [];

  const deferredClient = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      token: "bst_static_org_token",
      onTraceWarning: (msg) => deferredWarnings.push(msg),
      fetch: createOtlpStub().fetchStub,
      retries: 0,
    },
  });

  await deferredClient.capabilities();
  await deferredClient.capabilities();
  await deferredClient.close();

  expect(deferredWarnings).toHaveLength(1);
  expect(deferredWarnings[0]).toContain("deferred");

  const splitWarnings: string[] = [];

  const splitClient = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      traces: true,
      token: "bst_static_org_token",
      onTraceWarning: (msg) => splitWarnings.push(msg),
      fetch: createOtlpStub().fetchStub,
      retries: 0,
    },
  });

  await splitClient.capabilities();
  await splitClient.close();

  expect(splitWarnings).toHaveLength(1);
  expect(splitWarnings[0]).toContain("host SDK spans");
  expect(splitWarnings[0]).toContain("guest sandbox spans");

  await provider.shutdown();
});

test("BuiltInTracer.stampSandboxId stamps open root, child, and queued spans, and setToken updates export bearer", async () => {
  const otlp = createOtlpStub();
  const sandboxId = "sbx_00000000000000000042";

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bsi_initial_unscoped",
    serviceName: "beachside-cli",
    fetch: otlp.fetchStub,
  });

  await tracer.runSpan("beachside.cli.run", {}, async () => {
    // An early child span ends before the sandbox id is known.
    await tracer.runSpan("beachside.cli.early", {}, async () => {});

    // Inside a nested child span, stamp sandbox id and update the tracer token.
    await tracer.runSpan("beachside.cli.create", {}, async () => {
      tracer.stampSandboxId(sandboxId);
      tracer.setToken("bsi_scoped_sandbox_token");
    });
  });

  tracer.dispose();

  expect(otlp.requests.length).toBeGreaterThanOrEqual(1);
  expect(otlp.requests[0]!.headers.get("authorization")).toBe("Bearer bsi_scoped_sandbox_token");

  const spans = otlp.allSpans();
  const rootSpan = spans.find((s) => s.name === "beachside.cli.run");
  const earlySpan = spans.find((s) => s.name === "beachside.cli.early");
  const createSpan = spans.find((s) => s.name === "beachside.cli.create");

  expect(rootSpan).toBeDefined();
  expect(earlySpan).toBeDefined();
  expect(createSpan).toBeDefined();
  expect(attrValue(rootSpan!, "beachside.sandbox.id")).toBe(sandboxId);
  expect(attrValue(earlySpan!, "beachside.sandbox.id")).toBe(sandboxId);
  expect(attrValue(createSpan!, "beachside.sandbox.id")).toBe(sandboxId);
});

test("BuiltInTracer.runSpan bounds exit flush instead of stalling for the full export timeout", async () => {
  const stalledFetch: typeof fetch = Object.assign(
    (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    { preconnect: () => {} },
  );

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bsi_static",
    fetch: stalledFetch,
  });

  const started = performance.now();

  await tracer.runSpan("beachside.cli.exec", { flushTimeoutMs: 100 }, async () => "ok");

  const elapsedMs = performance.now() - started;

  tracer.dispose();
  expect(elapsedMs).toBeLessThan(1000);
});

test("BuiltInTracer lives on beachside/reporting, not main entry, and legacy ALS side-channel helpers are removed", () => {
  expect("BuiltInTracer" in publicSdk).toBe(false);
  expect("BuiltInTracer" in reportingSdk).toBe(true);
  expect("runWithBuiltInRootSpan" in publicSdk).toBe(false);
  expect("noteBuiltInRootSandboxId" in publicSdk).toBe(false);
  expect("updateBuiltInRootToken" in publicSdk).toBe(false);
  expect("runWithBuiltInRootSpan" in reportingSdk).toBe(false);
  expect("noteBuiltInRootSandboxId" in reportingSdk).toBe(false);
  expect("updateBuiltInRootToken" in reportingSdk).toBe(false);
});

test("injected process-level BuiltInTracer spans multiple clients without disposing on client.close() and honors requireParentSpan", async () => {
  const otlp = createOtlpStub();

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bsi_shared_process_token",
    serviceName: "beachside-cli",
    requireParentSpan: true,
    fetch: otlp.fetchStub,
  });

  const stateClient = new StateClient({
    url: "https://cloud.beachsidecompute.com",
    org: "org_shared",
    token: () => "bst_unused_when_sync_false",
    fetch: otlp.fetchStub,
  });

  const client1 = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      sync: false,
      client: stateClient,
      tracer,
      tracesUrl: "http://127.0.0.1:4318/v1/traces",
      autoGuestTrace: false,
    },
  });

  // Outside a parent span, requireParentSpan: true suppresses SDK span recording.
  await client1.capabilities();
  await client1.close();
  expect(otlp.allSpans()).toHaveLength(0);

  // Closing client1 must NOT dispose the caller-owned process-level tracer.
  const client2 = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      sync: false,
      client: stateClient,
      tracer,
      tracesUrl: "http://127.0.0.1:4318/v1/traces",
      autoGuestTrace: false,
    },
  });

  await tracer.runSpan(
    "beachside.cli.multi",
    { sandboxId: "sbx_00000000000000000099" },
    async () => {
      await client2.capabilities();
    },
  );

  await client2.close();
  tracer.dispose();

  const spans = otlp.allSpans();
  const root = spans.find((s) => s.name === "beachside.cli.multi");
  const child = spans.find((s) => s.name === "beachside.capabilities");

  expect(root).toBeDefined();
  expect(child).toBeDefined();
  expect(child!.traceId).toBe(root!.traceId);
  expect(child!.parentSpanId).toBe(root!.spanId);
  expect(attrValue(child!, "beachside.sandbox.id")).toBe("sbx_00000000000000000099");
});

test("sandboxes.with exposes box.traceId and diagnosticContext() surfaces active and error traceId", async () => {
  const otlp = createOtlpStub();
  const baseFetch = otlp.fetchStub;

  const cloudAndOtlpFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);

      if (url.includes("/v1/traces")) return baseFetch(input, init);

      if (url.endsWith("/api/token")) {
        return Response.json({
          org: { id: "org_dx", slug: "dx-org", name: "DX Org" },
          role: "developer",
          name: "sdk",
          traceDefault: true,
        });
      }

      if (url.includes("/traces/tokens")) {
        return Response.json(
          {
            id: "trc_dx",
            token: "bsi_dx_token",
            sandboxId: null,
            expiresAt: "2030-01-01T00:00:00.000Z",
          },
          { status: 201 },
        );
      }

      return Response.json({ id: "sbx_00000000000000000099", version: "v1" }, { status: 201 });
    },
    { preconnect: () => {} },
  );

  const client = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      token: "bst_dx_token",
      tracesUrl: "http://127.0.0.1:4318/v1/traces",
      fetch: cloudAndOtlpFetch,
    },
  });

  let insideBoxTraceId: string | undefined;
  let insideDiagTraceId: string | undefined;

  await client.sandboxes.with({ environment: Image.prepared("base") }, async (box) => {
    insideBoxTraceId = box.traceId;
    insideDiagTraceId = diagnosticContext().traceId;
  });

  await client.close();

  const withSpan = otlp.allSpans().find((s) => s.name === "beachside.sandbox.with");
  expect(withSpan).toBeDefined();
  expect(insideBoxTraceId).toBe(withSpan!.traceId);
  expect(insideDiagTraceId).toBe(withSpan!.traceId);

  // Error thrown by an SDK call retains its span's traceId in diagnosticContext(error) after unwinding.
  const failingAdapter = defineAdapter({
    name: "fake-fail",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect() {
      return {
        scope: { authority: { kind: "account", id: "acct" }, partition: {} },
        supports: { images: ["prepared"], network: ["internet"] },
        async prepare() {
          throw new AdapterError("UNAVAILABLE", "provider down");
        },
        async submit() {
          throw new AdapterError("UNAVAILABLE", "provider down");
        },
        async observe() {
          throw new AdapterError("UNAVAILABLE", "provider down");
        },
      };
    },
  });

  const failOtlp = createOtlpStub();

  const failFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);

      if (url.includes("/v1/traces")) return failOtlp.fetchStub(input, init);

      if (url.endsWith("/api/token")) {
        return Response.json({
          org: { id: "org_dx", slug: "dx-org", name: "DX Org" },
          role: "developer",
          name: "sdk",
          traceDefault: true,
        });
      }

      if (url.includes("/traces/tokens")) {
        return Response.json(
          {
            id: "trc_dx_fail",
            token: "bsi_dx_fail",
            sandboxId: null,
            expiresAt: "2030-01-01T00:00:00.000Z",
          },
          { status: 201 },
        );
      }

      return Response.json({ id: "sbx_00000000000000000098", version: "v1" }, { status: 201 });
    },
    { preconnect: () => {} },
  );

  const failClient = await Beachside.connect({
    adapter: failingAdapter,
    config: {},
    credentials: {},
    cloud: {
      token: "bst_dx_token",
      tracesUrl: "http://127.0.0.1:4318/v1/traces",
      fetch: failFetch,
    },
  });

  let caught: unknown;

  try {
    await failClient.sandboxes.create({ environment: Image.prepared("base") });
  } catch (error) {
    caught = error;
  }

  await failClient.close();

  const failedSpan = failOtlp.allSpans().find((s) => s.name === "beachside.sandbox.create");
  expect(failedSpan).toBeDefined();
  expect(diagnosticContext(caught).traceId).toBe(failedSpan!.traceId);

  // When tracing is disabled, box.traceId and diagnosticContext().traceId are undefined.
  const untraced = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: false,
  });

  let untracedId: string | undefined;

  await untraced.sandboxes.with({ environment: Image.prepared("base") }, async (box) => {
    untracedId = box.traceId;
  });

  await untraced.close();
  expect(untracedId).toBeUndefined();
});

test("cloud.trace is the primary switch and takes precedence over deprecated cloud.traces", () => {
  expect(resolveBuiltInTracer({ token: "bst_t", trace: false }, undefined)).toBeNull();
  expect(
    resolveBuiltInTracer({ token: "bst_t", trace: false, traces: true }, undefined),
  ).toBeNull();

  const enabled = resolveBuiltInTracer({ token: "bst_t", trace: true, traces: false }, undefined);
  expect(enabled).not.toBeNull();
  enabled?.dispose();

  // Deprecated alias still works when cloud.trace is omitted.
  expect(resolveBuiltInTracer({ token: "bst_t", traces: false }, undefined)).toBeNull();
});

test("BEACHSIDE_CLOUD_REPORTING=0 disables built-in tracer even when BEACHSIDE_TRACES=1 or cloud.trace=true", async () => {
  process.env.BEACHSIDE_CLOUD_REPORTING = "0";
  process.env.BEACHSIDE_TRACES = "1";

  expect(resolveBuiltInTracer({ token: "bst_org_secret", trace: true }, undefined)).toBeNull();
  expect(resolveBuiltInTracer({ token: "bst_org_secret", traces: true }, undefined)).toBeNull();
  expect(resolveBuiltInTracer({ token: "bst_org_secret" }, undefined)).toBeNull();

  const seenRequests: string[] = [];

  const spyFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      seenRequests.push(input instanceof Request ? input.url : String(input));

      return new Response("{}", { status: 200 });
    },
    { preconnect: () => {} },
  );

  const client = await Beachside.connect({
    ...fixtureAdapter(),
    config: {},
    credentials: {},
    cloud: {
      trace: true,
      token: "bst_org_secret",
      fetch: spyFetch,
    },
  });

  const box = await client.sandboxes.create({ environment: Image.prepared("alpine") });
  await box.destroy();
  await client.close();

  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(seenRequests).toHaveLength(0);
});

test("connectDirect respects BEACHSIDE_CLOUD_REPORTING=0 and cloud.trace=false even when cloud.tracer is injected, while BEACHSIDE_TRACES=0 lets an injected host tracer control spans", async () => {
  const cases: Array<{
    label: string;
    env?: Record<string, string>;
    cloudTrace?: boolean;
    requireParentSpan?: boolean;
  }> = [
    { label: "BEACHSIDE_CLOUD_REPORTING=0", env: { BEACHSIDE_CLOUD_REPORTING: "0" } },
    { label: "cloud.trace=false", cloudTrace: false },
    {
      label: "BEACHSIDE_TRACES=0 with requireParentSpan host tracer",
      env: { BEACHSIDE_TRACES: "0" },
      requireParentSpan: true,
    },
  ];

  for (const scenario of cases) {
    delete process.env.BEACHSIDE_CLOUD_REPORTING;
    delete process.env.BEACHSIDE_TRACES;

    if (scenario.env) {
      for (const [k, v] of Object.entries(scenario.env)) process.env[k] = v;
    }

    const otlp = createOtlpStub();
    let capturedCreateEnv: Record<string, string> | undefined;
    let traceTokenMintCalls = 0;

    const tracer = new BuiltInTracer({
      url: "http://127.0.0.1:4318/v1/traces",
      token: "bsi_injected_token",
      fetch: otlp.fetchStub,
      ...(scenario.requireParentSpan && { requireParentSpan: true }),
    });

    const stateRows = new Map<string, { id: string; record: unknown; version: string }>();

    const cloudFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = request.url;
        const pathname = new URL(url).pathname;
        const method = request.method.toUpperCase();

        if (pathname === "/api/token") {
          return Response.json({
            org: { id: "org_optout", slug: "optout-org", name: "Optout Org" },
            role: "developer",
            name: "sdk",
            traceDefault: true,
          });
        }

        if (pathname.includes("/traces/tokens")) {
          traceTokenMintCalls++;

          return Response.json({ token: "bsi_guest_should_not_be_minted" }, { status: 201 });
        }

        if (method === "GET") {
          const existing = stateRows.get(pathname);

          return existing
            ? Response.json(existing)
            : Response.json({ error: { code: "not_found" } }, { status: 404 });
        }

        if (method === "DELETE") {
          stateRows.delete(pathname);

          return new Response(null, { status: 204 });
        }

        const parsed = z
          .object({ record: z.unknown() })
          .safeParse(await request.json().catch(() => null));

        if (parsed.success) {
          stateRows.set(pathname, {
            id: "sbx_00000000000000000011",
            record: parsed.data.record,
            version: "v1",
          });
        }

        return Response.json({ id: "sbx_00000000000000000011", version: "v1" }, { status: 201 });
      },
      { preconnect: () => {} },
    );

    const baseAdapter = fixtureAdapter();
    const origConnect = baseAdapter.adapter.connect;

    const spyAdapter = {
      ...baseAdapter.adapter,
      connect: async (opts: Parameters<typeof origConnect>[0]) => {
        const session = await origConnect(opts);
        const origSubmit = session.create.submit;

        return {
          ...session,
          create: {
            ...session.create,
            submit: async (
              input: Parameters<typeof origSubmit>[0],
              ctx: Parameters<typeof origSubmit>[1],
            ) => {
              capturedCreateEnv = input.env ? { ...input.env } : undefined;

              return origSubmit(input, ctx);
            },
          },
        };
      },
    };

    const client = await Beachside.connect({
      adapter: spyAdapter,
      config: {},
      credentials: {},
      cloud: {
        token: "bst_optout_token",
        tracesUrl: "http://127.0.0.1:4318/v1/traces",
        fetch: cloudFetch,
        tracer,
        ...(scenario.cloudTrace !== undefined && { trace: scenario.cloudTrace }),
      },
    });

    const box = await client.sandboxes.create({ environment: Image.prepared("alpine") });
    await box.destroy();
    await client.close();
    await tracer.flush();
    tracer.dispose();

    expect(otlp.allSpans(), scenario.label).toHaveLength(0);
    expect(traceTokenMintCalls, scenario.label).toBe(0);
    expect(capturedCreateEnv?.OTEL_EXPORTER_OTLP_ENDPOINT, scenario.label).toBeUndefined();
    expect(capturedCreateEnv?.OTEL_EXPORTER_OTLP_HEADERS, scenario.label).toBeUndefined();
  }
});

test("BuiltInTracer isolates per-trace tokens across sequential runSpan calls when an earlier flush is still slow", async () => {
  const sbxA = "sbx_0000000000000000001a";
  const sbxB = "sbx_0000000000000000002b";

  let releaseFirstPost!: () => void;
  let firstPostBlocked = false;
  const delivered: Array<{ auth: string | null; spans: OtlpSpan[] }> = [];

  const gatedFetch: typeof fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      // SAFETY: This test stub only receives OTLP/HTTP JSON payloads produced by BuiltInTracer.
      const payload = JSON.parse(String(init?.body)) as OtlpExportTraceServiceRequest;
      const spans = payload.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));

      if (!firstPostBlocked) {
        firstPostBlocked = true;
        await new Promise<void>((resolve) => {
          releaseFirstPost = resolve;
        });
      }

      delivered.push({ auth, spans });

      return new Response("{}", { status: 200 });
    },
    { preconnect: () => {} },
  );

  // batchSize: 1 ensures the first span of opA starts an in-flight POST while the second span
  // of opA remains queued when opA's flushTimeoutMs expires and opB begins.
  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bsi_fallback_unused",
    batchSize: 1,
    fetch: gatedFetch,
  });

  await tracer.runSpan(
    "beachside.cli.rm.a",
    { sandboxId: sbxA, token: "bsi_token_A", flushTimeoutMs: 10 },
    async () => {
      await tracer.runSpan("beachside.cli.rm.a.child", {}, async () => {});
    },
  );

  await tracer.runSpan(
    "beachside.cli.rm.b",
    { sandboxId: sbxB, token: "bsi_token_B", flushTimeoutMs: 10 },
    async () => {
      await tracer.runSpan("beachside.cli.rm.b.child", {}, async () => {});
    },
  );

  releaseFirstPost();
  await tracer.flush();
  tracer.dispose();

  const aBatches = delivered.filter((req) => req.auth === "Bearer bsi_token_A");
  const bBatches = delivered.filter((req) => req.auth === "Bearer bsi_token_B");

  const otherBatches = delivered.filter(
    (req) => req.auth !== "Bearer bsi_token_A" && req.auth !== "Bearer bsi_token_B",
  );

  expect(otherBatches).toHaveLength(0);

  const aSpans = aBatches.flatMap((req) => req.spans);
  const bSpans = bBatches.flatMap((req) => req.spans);

  expect(aSpans.map((s) => s.name).sort()).toEqual([
    "beachside.cli.rm.a",
    "beachside.cli.rm.a.child",
  ]);
  expect(bSpans.map((s) => s.name).sort()).toEqual([
    "beachside.cli.rm.b",
    "beachside.cli.rm.b.child",
  ]);

  for (const span of aSpans) expect(attrValue(span, "beachside.sandbox.id")).toBe(sbxA);

  for (const span of bSpans) expect(attrValue(span, "beachside.sandbox.id")).toBe(sbxB);
});

test("BuiltInTracer isolates sandboxId, stampSandboxId, and token across concurrent runSpan calls", async () => {
  const sbxA = "sbx_000000000000000001aa";
  const sbxB = "sbx_000000000000000002bb";
  const otlp = createOtlpStub();

  const tracer = new BuiltInTracer({
    url: "http://127.0.0.1:4318/v1/traces",
    token: "bsi_initial_fallback",
    fetch: otlp.fetchStub,
  });

  let traceIdA = "";
  let traceIdB = "";

  await Promise.all([
    tracer.runSpan("beachside.cli.concurrent.a", {}, async (span) => {
      traceIdA = span.spanContext().traceId;
      await tracer.runSpan("beachside.cli.concurrent.a.early", {}, async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      tracer.stampSandboxId(sbxA);
      tracer.setToken("bsi_concurrent_A");
      await tracer.runSpan("beachside.cli.concurrent.a.late", {}, async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }),
    tracer.runSpan(
      "beachside.cli.concurrent.b",
      { sandboxId: sbxB, token: "bsi_concurrent_B" },
      async (span) => {
        traceIdB = span.spanContext().traceId;
        await new Promise((resolve) => setTimeout(resolve, 5));
        await tracer.runSpan("beachside.cli.concurrent.b.child", {}, async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
        });
      },
    ),
  ]);

  await tracer.flush();
  tracer.dispose();

  expect(traceIdA).not.toBe(traceIdB);

  for (const req of otlp.requests) {
    const auth = req.headers.get("authorization");

    const spans = req.payload.resourceSpans.flatMap((rs) =>
      rs.scopeSpans.flatMap((ss) => ss.spans),
    );

    if (auth === "Bearer bsi_concurrent_A") {
      for (const s of spans) {
        expect(s.traceId).toBe(traceIdA);
        expect(attrValue(s, "beachside.sandbox.id")).toBe(sbxA);
      }
    } else if (auth === "Bearer bsi_concurrent_B") {
      for (const s of spans) {
        expect(s.traceId).toBe(traceIdB);
        expect(attrValue(s, "beachside.sandbox.id")).toBe(sbxB);
      }
    } else {
      throw new Error(`Unexpected authorization header: ${auth}`);
    }
  }

  const all = otlp.allSpans();
  expect(all.filter((s) => s.traceId === traceIdA)).toHaveLength(3);
  expect(all.filter((s) => s.traceId === traceIdB)).toHaveLength(2);
});

test("BuiltInTracer.flush() awaits a chained batch started while an earlier batch is in-flight", async () => {
  let postCount = 0;
  let releaseBatch1!: () => void;
  let releaseBatch2!: () => void;
  let batch1Started!: () => void;
  let batch2Started!: () => void;
  let batch2Completed = false;

  const waitBatch1Started = new Promise<void>((resolve) => {
    batch1Started = resolve;
  });

  const waitBatch2Started = new Promise<void>((resolve) => {
    batch2Started = resolve;
  });

  const slowFetch: typeof fetch = Object.assign(
    async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
      postCount++;

      if (postCount === 1) {
        batch1Started();
        await new Promise<void>((resolve) => {
          releaseBatch1 = resolve;
        });

        return new Response(null, { status: 200 });
      }

      batch2Started();
      await new Promise<void>((resolve) => {
        releaseBatch2 = resolve;
      });
      batch2Completed = true;

      return new Response(null, { status: 200 });
    },
    { preconnect: () => {} },
  );

  const tracer = new BuiltInTracer({
    url: "https://otlp.beachside.sh/v1/traces",
    token: "bsi_chained_flush",
    fetch: slowFetch,
    flushIntervalMs: 60_000,
  });

  // Start Batch 1 (with a scoped token so drain() pops synchronously without awaiting ensureToken)
  // and hold its POST open.
  const run1 = tracer.runSpan("batch.1", { token: "bsi_chained_flush", flushTimeoutMs: 0 }, () => {
    // span recorded on exit
  });

  await waitBatch1Started;

  // Release Batch 1 so its drain() exits its while loop, then enqueue Batch 2 (without awaiting
  // runSpan) and call flush() while Batch 1 is still in-flight so Batch 1's completion handler
  // synchronously chains Batch 2 and empties this.queue before flush2's .then() runs.
  let flush2Resolved = false;

  releaseBatch1();
  await Promise.resolve();
  await Promise.resolve();

  const run2 = tracer.runSpan("batch.2", { token: "bsi_chained_flush", flushTimeoutMs: 0 }, () => {
    // span recorded on exit
  });

  const flush2 = tracer.flush().then(() => {
    flush2Resolved = true;
  });

  await waitBatch2Started;
  await Promise.resolve();
  await Promise.resolve();

  // Batch 2 is still in-flight: flush2 must NOT have resolved prematurely.
  expect(batch2Completed).toBe(false);
  expect(flush2Resolved).toBe(false);

  releaseBatch2();
  await Promise.all([run1, run2, flush2]);

  expect(postCount).toBe(2);
  expect(batch2Completed).toBe(true);
  expect(flush2Resolved).toBe(true);
  tracer.dispose();
});
