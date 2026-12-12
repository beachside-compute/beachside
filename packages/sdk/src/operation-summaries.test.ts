import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { AdapterError, defineAdapter } from "@beachside/adapter";
import { z } from "zod";
import { Beachside, Image } from "./index";
import {
  DEFAULT_SUMMARY_FLUSH_COUNT,
  DEFAULT_SUMMARY_FLUSH_INTERVAL_MS,
  MAX_OPERATION_DURATION_MS,
  MAX_SUMMARY_BATCH_BYTES,
  MAX_SUMMARY_BATCH_ITEMS,
  OperationSummaryBatcher,
  buildOperationSummary,
  isOperationSummariesEnabled,
  sanitizeRegion,
  withOperationContext,
  type OperationSummary,
} from "./operation-summaries";
import packageMetadata from "../package.json";

const savedEnv: Record<string, string | undefined> = {};

function setEnv(overrides: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(overrides)) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];

    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }

  trace.disable();
});

type CapturedOperationsPost = {
  url: string;
  method: string;
  auth: string | null;
  body: { operations: OperationSummary[] };
  rawBody: string;
};

function createCloudStub(
  options: {
    operationsStatus?: number;
    operationsHandler?: (
      req: Request,
      body: { operations: OperationSummary[] },
    ) => Response | Promise<Response>;
  } = {},
) {
  const operationPosts: CapturedOperationsPost[] = [];
  const stateWrites: Array<{ method: string; path: string }> = [];
  const stateRows = new Map<string, { id: string; record: unknown; version: string }>();
  let nextSandboxNum = 1;

  const fetchStub: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const pathname = url.pathname;
      const method = request.method.toUpperCase();

      if (pathname === "/api/token") {
        return Response.json({
          org: { id: "org_summary_test", slug: "summary-org", name: "Summary Org" },
          role: "developer",
          name: "sdk-test",
          traceDefault: false,
        });
      }

      if (pathname === "/api/orgs/org_summary_test/operations" && method === "POST") {
        const rawBody = await request.text();
        // SAFETY: Test stub receives JSON produced by StateClient.postOperations.
        const body = JSON.parse(rawBody) as { operations: OperationSummary[] };

        operationPosts.push({
          url: request.url,
          method,
          auth: request.headers.get("authorization"),
          body,
          rawBody,
        });

        if (options.operationsHandler) return options.operationsHandler(request, body);

        return new Response(null, { status: options.operationsStatus ?? 202 });
      }

      if (pathname.startsWith("/api/orgs/org_summary_test/state/")) {
        stateWrites.push({ method, path: pathname });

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

        const existing = stateRows.get(pathname);
        const id = existing?.id ?? `sbx_${String(nextSandboxNum++).padStart(20, "0")}`;
        const version = `v${stateWrites.length}`;

        if (parsed.success) stateRows.set(pathname, { id, record: parsed.data.record, version });

        return Response.json({ id, version }, { status: existing ? 200 : 201 });
      }

      return new Response(null, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  return {
    fetchStub,
    operationPosts,
    stateWrites,
    allOperations: () => operationPosts.flatMap((post) => post.body.operations),
  };
}

function makeTestAdapter(
  options: {
    name?: string;
    region?: string;
    vcpus?: number;
    memoryMiB?: number;
    failExecWith?: () => Error;
    unknownCreate?: boolean;
  } = {},
) {
  const providerName = options.name ?? "e2b";
  const partition: Record<string, string> = options.region ? { region: options.region } : {};

  return defineAdapter({
    name: providerName,
    config: z.object({
      region: z.string().optional(),
      resources: z.object({ vcpus: z.number(), memoryMiB: z.number() }).partial().optional(),
    }),
    credentials: z.object({}),
    async connect() {
      const scope = {
        authority: { kind: "account" as const, id: "acct_1" },
        partition,
      };

      const files = new Map<string, Uint8Array>();

      return {
        scope,
        supports: {
          images: ["oci", "prepared"],
          network: ["internet"],
          createEnv: true,
          fileWrite: { noClobber: true, overwrite: true },
          exec: { commands: ["argv", "shell"], maxOutputBytes: 1024 * 1024 },
        },
        async create() {
          if (options.unknownCreate) {
            throw new Error("transport response lost after submit");
          }

          return {
            id: "native_sbx_1",
            state: "running" as const,
            reference: {
              version: 1 as const,
              kind: "sandbox" as const,
              provider: providerName,
              scope,
              nativeId: "native_sbx_1",
              ownership: "verified-created" as const,
            },
          };
        },
        async inspect() {
          return {
            id: "native_sbx_1",
            state: "running" as const,
            resources:
              options.vcpus !== undefined && options.memoryMiB !== undefined
                ? {
                    status: "known" as const,
                    value: { vcpus: options.vcpus, memoryMiB: options.memoryMiB },
                  }
                : { status: "unknown" as const, reason: "fixture" },
          };
        },
        exec: {
          async prepare(input) {
            if (options.failExecWith) throw options.failExecWith();

            return input;
          },
          async submit() {
            return {
              exitCode: 0,
              stdout: new TextEncoder().encode("secret-stdout-canary"),
              stderr: new Uint8Array(),
              truncated: false,
            };
          },
        },
        files: {
          maxBytes: 1024 * 1024,
          async read(input) {
            return files.get(input.path) ?? new TextEncoder().encode("file-secret-canary");
          },
          async write(input) {
            files.set(input.path, input.bytes);

            return { bytesWritten: input.bytes.length };
          },
        },
        async destroy() {
          return { computeStopped: true as const, retainedResources: [] };
        },
        async close() {},
      };
    },
  });
}

test("buildOperationSummary enforces bounded allowlists and strips sensitive values", () => {
  const summary = buildOperationSummary({
    at: "2026-12-12T00:00:00.000Z",
    name: "beachside.unknown.command /etc/passwd",
    type: "arbitrary_type",
    mode: "weird",
    provider: "my-private-internal-provider",
    region: "https://evil.example.com/secret",
    vcpus: -2,
    memoryMiB: 100.5,
    outcome: "error",
    errorCode: "RAW_PROVIDER_SECRET_ERROR",
    durationMs: 12.3456,
    phases: { prepare: 1.234, submit: -5, wait: Number.NaN, observe: 2.5 },
    sandbox: "native_provider_id_not_sbx",
    setupCache: "hit",
    client: { kind: "sdk", version: "bad version with spaces" },
  });

  expect(summary).toEqual({
    at: "2026-12-12T00:00:00.000Z",
    name: "other",
    type: "other",
    mode: "direct",
    provider: "custom",
    outcome: "error",
    errorCode: "INTERNAL",
    durationMs: 12.35,
    phases: { prepare: 1.23, observe: 2.5 },
    client: { kind: "sdk", version: packageMetadata.version },
  });

  // setupCache is only allowed on create (or explicit snapshot.restore)
  const execSummary = buildOperationSummary({
    at: "2026-12-12T00:00:00.000Z",
    name: "beachside.exec",
    type: "exec",
    provider: "e2b",
    region: "us-east-1",
    vcpus: 4,
    memoryMiB: 4096,
    outcome: "success",
    durationMs: 42,
    phases: { submit: 40 },
    sandbox: "sbx_0123456789abcdefghij",
    setupCache: "hit",
    client: { kind: "cli", version: "0.32.3" },
  });

  expect(execSummary.setupCache).toBeUndefined();
  expect(execSummary.provider).toBe("e2b");
  expect(execSummary.region).toBe("us-east-1");
  expect(execSummary.vcpus).toBe(4);
  expect(execSummary.memoryMiB).toBe(4096);
  expect(execSummary.sandbox).toBe("sbx_0123456789abcdefghij");
  expect(execSummary.client).toEqual({ kind: "cli", version: "0.32.3" });

  // Tightened region validation rejects spaces, paths, query strings, leading punctuation, and >64 chars
  for (const invalidRegion of [
    "us east 1",
    "us-east-1/extra",
    "us-east-1?foo=bar",
    "region=us-east-1",
    "-us-east-1",
    ".us-east-1",
    "a".repeat(65),
  ]) {
    expect(sanitizeRegion(invalidRegion)).toBeUndefined();
    expect(
      buildOperationSummary({
        name: "beachside.exec",
        provider: "e2b",
        region: invalidRegion,
        outcome: "success",
        durationMs: 1,
      }).region,
    ).toBeUndefined();
  }

  for (const validRegion of ["us-east-1", "eu_west.1", "iad", "a".repeat(64)]) {
    expect(sanitizeRegion(validRegion)).toBe(validRegion);
  }

  // Clamps durationMs and phase durations to 24h (86_400_000 ms)
  const clamped = buildOperationSummary({
    at: "not-a-valid-timestamp",
    name: "beachside.exec",
    provider: "e2b",
    outcome: "success",
    durationMs: MAX_OPERATION_DURATION_MS + 123_456,
    phases: {
      prepare: MAX_OPERATION_DURATION_MS + 1,
      submit: MAX_OPERATION_DURATION_MS + 50,
      wait: MAX_OPERATION_DURATION_MS * 2,
      observe: MAX_OPERATION_DURATION_MS + 999,
    },
  });

  expect(clamped.durationMs).toBe(MAX_OPERATION_DURATION_MS);
  expect(clamped.phases).toEqual({
    prepare: MAX_OPERATION_DURATION_MS,
    submit: MAX_OPERATION_DURATION_MS,
    wait: MAX_OPERATION_DURATION_MS,
    observe: MAX_OPERATION_DURATION_MS,
  });
  expect(Number.isNaN(Date.parse(clamped.at))).toBe(false);
});

test("OperationSummaryBatcher defaults match spec (100 items, 10s interval, 500 max, 256 KiB)", () => {
  expect(DEFAULT_SUMMARY_FLUSH_COUNT).toBe(100);
  expect(DEFAULT_SUMMARY_FLUSH_INTERVAL_MS).toBe(10_000);
  expect(MAX_SUMMARY_BATCH_ITEMS).toBe(500);
  expect(MAX_SUMMARY_BATCH_BYTES).toBe(256 * 1024);
});

test("OperationSummaryBatcher flushes at threshold, on timer, and on dispose/exit, splitting by item and byte limits", async () => {
  const sentBatches: OperationSummary[][] = [];

  const batcher = new OperationSummaryBatcher({
    flushCount: 3,
    flushIntervalMs: 30,
    send: async (ops) => {
      sentBatches.push([...ops]);
    },
  });

  // 2 items stay queued until timer fires
  batcher.record({ name: "beachside.exec", provider: "e2b", outcome: "success", durationMs: 10 });
  batcher.record({ name: "beachside.exec", provider: "e2b", outcome: "success", durationMs: 11 });
  expect(batcher.pendingCount).toBe(2);
  expect(sentBatches).toHaveLength(0);

  // 3rd item hits flushCount=3 -> immediate flush
  batcher.record({ name: "beachside.exec", provider: "e2b", outcome: "success", durationMs: 12 });
  await batcher.flush();
  expect(sentBatches).toHaveLength(1);
  expect(sentBatches[0]).toHaveLength(3);
  expect(batcher.pendingCount).toBe(0);

  // 1 item flushes via periodic timer
  batcher.record({
    name: "beachside.file.read",
    provider: "e2b",
    outcome: "success",
    durationMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(sentBatches).toHaveLength(2);
  expect(sentBatches[1]).toHaveLength(1);

  // Byte-cap splitting: small maxBatchBytes splits into multiple batches
  const byteBatches: OperationSummary[][] = [];

  const byteBatcher = new OperationSummaryBatcher({
    flushCount: 500,
    flushIntervalMs: 60_000,
    maxBatchBytes: 1024,
    send: async (ops) => {
      byteBatches.push([...ops]);
    },
  });

  for (let i = 0; i < 12; i++) {
    byteBatcher.record({
      name: "beachside.sandbox.create",
      type: "create",
      provider: "e2b",
      region: "us-east-1",
      vcpus: 2,
      memoryMiB: 2048,
      outcome: "success",
      durationMs: 100 + i,
      phases: { prepare: 1, submit: 50, wait: 49 },
      sandbox: "sbx_0123456789abcdefghij",
      setupCache: "none",
    });
  }

  await byteBatcher.flush();
  expect(byteBatches.length).toBeGreaterThan(1);
  expect(byteBatches.flat()).toHaveLength(12);

  for (const batch of byteBatches) {
    expect(
      new TextEncoder().encode(JSON.stringify({ operations: batch })).byteLength,
    ).toBeLessThanOrEqual(1024);
  }

  // flushOnExit drains remaining items cleanly
  const exitBatches: OperationSummary[][] = [];

  const exitBatcher = new OperationSummaryBatcher({
    flushCount: 100,
    flushIntervalMs: 60_000,
    send: async (ops) => {
      exitBatches.push([...ops]);
    },
  });

  exitBatcher.record({
    name: "beachside.sandbox.destroy",
    provider: "e2b",
    outcome: "success",
    durationMs: 25,
  });
  exitBatcher.flushOnExit();
  await exitBatcher.flush();
  expect(exitBatches).toHaveLength(1);
  expect(exitBatches[0]).toHaveLength(1);
});

test("OperationSummaryBatcher is fire-and-forget: never retries, never throws, and flushBounded never hangs", async () => {
  let attempts = 0;

  const failingBatcher = new OperationSummaryBatcher({
    flushCount: 100,
    flushIntervalMs: 60_000,
    send: async () => {
      attempts++;
      throw new Error("simulated network outage");
    },
  });

  failingBatcher.record({
    name: "beachside.exec",
    provider: "e2b",
    outcome: "success",
    durationMs: 10,
  });

  await failingBatcher.flush();
  expect(attempts).toBe(1);
  expect(failingBatcher.pendingCount).toBe(0);

  // Stalled sender is bounded by flushBounded
  const stalledBatcher = new OperationSummaryBatcher({
    flushCount: 100,
    flushIntervalMs: 60_000,
    send: () => new Promise(() => {}),
  });

  stalledBatcher.record({
    name: "beachside.exec",
    provider: "e2b",
    outcome: "success",
    durationMs: 10,
  });

  const start = performance.now();
  await stalledBatcher.flushBounded(40);
  expect(performance.now() - start).toBeLessThan(300);
});

test("OperationSummaryBatcher flushBounded abort drops remaining batches and dispose launches zero new fetches", async () => {
  // Case 1: send rejects when signal aborts, with >1 batch queued (exceeds maxBatchBytes)
  let sendCalls = 0;

  const multiBatcher = new OperationSummaryBatcher({
    flushCount: 500,
    flushIntervalMs: 60_000,
    maxBatchBytes: 1024,
    send: (_ops, opts) => {
      sendCalls++;

      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  });

  for (let i = 0; i < 20; i++) {
    multiBatcher.record({
      name: "beachside.sandbox.create",
      type: "create",
      provider: "e2b",
      region: "us-east-1",
      outcome: "success",
      durationMs: 10 + i,
      sandbox: "sbx_0123456789abcdefghij",
    });
  }

  expect(multiBatcher.pendingCount).toBe(20);
  await multiBatcher.flushBounded(50);
  multiBatcher.dispose();

  // Give microtasks/timers a chance to fire if anything wrongly re-entered flush()
  await new Promise((resolve) => setTimeout(resolve, 40));

  expect(sendCalls).toBe(1);
  expect(multiBatcher.pendingCount).toBe(0);

  // Case 2: send ignores abort signal (never settles), with >1 batch queued
  let hangingCalls = 0;

  const hangingBatcher = new OperationSummaryBatcher({
    flushCount: 500,
    flushIntervalMs: 60_000,
    maxBatchBytes: 1024,
    send: () => {
      hangingCalls++;

      return new Promise(() => {});
    },
  });

  for (let i = 0; i < 20; i++) {
    hangingBatcher.record({
      name: "beachside.sandbox.create",
      type: "create",
      provider: "e2b",
      region: "us-east-1",
      outcome: "success",
      durationMs: 10 + i,
      sandbox: "sbx_0123456789abcdefghij",
    });
  }

  await hangingBatcher.flushBounded(50);
  hangingBatcher.dispose();
  await new Promise((resolve) => setTimeout(resolve, 40));

  expect(hangingCalls).toBe(1);
  expect(hangingBatcher.pendingCount).toBe(0);
});

test("isOperationSummariesEnabled honors cloud options and env vars", () => {
  expect(isOperationSummariesEnabled(undefined, {})).toBe(true);
  expect(isOperationSummariesEnabled(true, {})).toBe(true);
  expect(isOperationSummariesEnabled(false, {})).toBe(false);
  expect(isOperationSummariesEnabled({ operations: false }, {})).toBe(false);
  expect(isOperationSummariesEnabled(undefined, { BEACHSIDE_CLOUD_OPERATIONS: "0" })).toBe(false);
  expect(isOperationSummariesEnabled(undefined, { BEACHSIDE_CLOUD_OPERATIONS: "false" })).toBe(
    false,
  );
  expect(
    isOperationSummariesEnabled({ operations: true }, { BEACHSIDE_CLOUD_OPERATIONS: "0" }),
  ).toBe(true);
  expect(
    isOperationSummariesEnabled({ operations: true }, { BEACHSIDE_CLOUD_REPORTING: "0" }),
  ).toBe(false);
  expect(isOperationSummariesEnabled(undefined, {}, { configOperations: false })).toBe(false);
  expect(
    isOperationSummariesEnabled(
      undefined,
      { BEACHSIDE_CLOUD_OPERATIONS: "0" },
      { configOperations: true },
    ),
  ).toBe(false);
  expect(
    isOperationSummariesEnabled(
      undefined,
      { BEACHSIDE_CLOUD_OPERATIONS: "1" },
      { configOperations: false },
    ),
  ).toBe(true);
  expect(
    isOperationSummariesEnabled(
      { operations: true },
      { BEACHSIDE_CLOUD_OPERATIONS: "0" },
      { configOperations: false },
    ),
  ).toBe(true);
});

test("SDK emits bounded operation summaries and span metadata end-to-end, including with BYO OTel and BEACHSIDE_TRACES=0", async () => {
  setEnv({ BEACHSIDE_TRACES: "0" });

  const exporter = new InMemorySpanExporter();

  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });

  const stub = createCloudStub();

  const adapter = makeTestAdapter({
    name: "e2b",
    region: "us-west-2",
    vcpus: 4,
    memoryMiB: 4096,
  });

  const client = await Beachside.connect({
    adapter,
    config: { region: "us-east-1", resources: { vcpus: 2, memoryMiB: 2048 } },
    credentials: {},
    tracing: { tracerProvider: provider },
    cloud: {
      url: "https://cloud.example.test",
      token: "bst_test_token",
      fetch: stub.fetchStub,
    },
  });

  const box = await client.sandboxes.create({ environment: Image.oci("node:22") });
  await box.exec(["echo", "super-secret-command-canary"]);
  await box.writeFile("/tmp/secret-path-canary.txt", new TextEncoder().encode("secret-body"));
  await box.readFile("/tmp/secret-path-canary.txt");
  await box.destroy();
  await client.close();

  const summaries = stub.allOperations();
  const byName = new Map(summaries.map((s) => [s.name, s]));

  // Verify wire contract
  expect(stub.operationPosts.length).toBeGreaterThanOrEqual(1);
  expect(stub.operationPosts[0]!.url).toBe(
    "https://cloud.example.test/api/orgs/org_summary_test/operations",
  );
  expect(stub.operationPosts[0]!.auth).toBe("Bearer bst_test_token");

  // Verify create summary has observed metadata, phases, sandbox id, and setupCache
  const create = byName.get("beachside.sandbox.create");
  expect(create).toBeDefined();
  expect(create!.type).toBe("create");
  expect(create!.mode).toBe("direct");
  expect(create!.provider).toBe("e2b");
  expect(create!.region).toBe("us-west-2");
  expect(create!.vcpus).toBe(4);
  expect(create!.memoryMiB).toBe(4096);
  expect(create!.outcome).toBe("success");
  expect(create!.sandbox).toMatch(/^sbx_[0-9a-zA-Z_-]{16,32}$/);
  expect(create!.setupCache).toBe("none");
  expect(create!.client).toEqual({ kind: "sdk", version: packageMetadata.version });
  expect(create!.phases.prepare).toBeGreaterThanOrEqual(0);
  expect(create!.phases.submit).toBeGreaterThanOrEqual(0);
  expect(create!.phases.wait).toBeGreaterThanOrEqual(0);

  // Verify exec summary inherits sandbox id and observed metadata, and has no setupCache
  const exec = byName.get("beachside.exec");
  expect(exec).toBeDefined();
  expect(exec!.sandbox).toBe(create!.sandbox);
  expect(exec!.region).toBe("us-west-2");
  expect(exec!.vcpus).toBe(4);
  expect(exec!.memoryMiB).toBe(4096);
  expect(exec!.setupCache).toBeUndefined();
  expect(exec!.phases.prepare).toBeGreaterThanOrEqual(0);
  expect(exec!.phases.submit).toBeGreaterThanOrEqual(0);
  expect(exec!.phases.wait).toBeGreaterThanOrEqual(0);

  // Verify file operations and destroy are also reported
  expect(byName.get("beachside.file.write")?.sandbox).toBe(create!.sandbox);
  expect(byName.get("beachside.file.read")?.sandbox).toBe(create!.sandbox);
  expect(byName.get("beachside.sandbox.destroy")?.sandbox).toBe(create!.sandbox);

  // Verify no sensitive data leaked into any summary payload
  const allWireJson = stub.operationPosts.map((p) => p.rawBody).join("\n");
  expect(allWireJson).not.toContain("super-secret-command-canary");
  expect(allWireJson).not.toContain("secret-path-canary");
  expect(allWireJson).not.toContain("secret-stdout-canary");
  expect(allWireJson).not.toContain("file-secret-canary");
  expect(allWireJson).not.toContain("native_sbx_1");

  // Verify Beachside spans also received bounded metadata attributes
  const finishedSpans = exporter.getFinishedSpans();
  const createSpan = finishedSpans.find((s) => s.name === "beachside.sandbox.create");
  expect(createSpan).toBeDefined();
  expect(createSpan!.attributes["beachside.sandbox.id"]).toBe(create!.sandbox);
  expect(createSpan!.attributes["beachside.region"]).toBe("us-west-2");
  expect(createSpan!.attributes["beachside.vcpus"]).toBe(4);
  expect(createSpan!.attributes["beachside.memory_mib"]).toBe(4096);
  expect(createSpan!.attributes["beachside.setup_cache"]).toBe("none");

  const execSpan = finishedSpans.find((s) => s.name === "beachside.exec");
  expect(execSpan).toBeDefined();
  expect(execSpan!.attributes["beachside.sandbox.id"]).toBe(create!.sandbox);
  expect(execSpan!.attributes["beachside.region"]).toBe("us-west-2");
  expect(execSpan!.attributes["beachside.vcpus"]).toBe(4);
  expect(execSpan!.attributes["beachside.memory_mib"]).toBe(4096);
  expect(execSpan!.attributes["beachside.setup_cache"]).toBeUndefined();
});

test("SDK emits summaries even when tracing: false, metrics: false, and BEACHSIDE_TRACES=0", async () => {
  setEnv({ BEACHSIDE_TRACES: "0" });
  const stub = createCloudStub();
  const adapter = makeTestAdapter({ name: "e2b", region: "iad", vcpus: 2, memoryMiB: 1024 });

  const client = await Beachside.connect({
    adapter,
    config: {},
    credentials: {},
    tracing: false,
    metrics: false,
    cloud: {
      url: "https://cloud.example.test",
      token: "bst_test_token",
      fetch: stub.fetchStub,
    },
  });

  const box = await withOperationContext({ setupCache: "miss" }, () =>
    client.sandboxes.create({ environment: Image.oci("node:22") }),
  );

  await box.exec(["echo", "ok"]);
  await client.flush();
  await client.close();

  const summaries = stub.allOperations();
  const create = summaries.find((s) => s.name === "beachside.sandbox.create");
  expect(create).toBeDefined();
  expect(create!.setupCache).toBe("miss");
  expect(create!.sandbox).toMatch(/^sbx_/);
  expect(create!.region).toBe("iad");
  expect(create!.vcpus).toBe(2);
  expect(create!.memoryMiB).toBe(1024);
  expect(create!.phases.prepare).toBeGreaterThanOrEqual(0);
  expect(create!.phases.submit).toBeGreaterThanOrEqual(0);
  expect(create!.phases.wait).toBeGreaterThanOrEqual(0);
});

test("SDK records error, cancelled, and unknown outcomes with allowlisted errorCode", async () => {
  const stub = createCloudStub();

  const adapter = makeTestAdapter({
    name: "e2b",
    failExecWith: () =>
      new AdapterError("RATE_LIMIT", "secret rate limit detail", { effect: "none" }),
  });

  const client = await Beachside.connect({
    adapter,
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.example.test",
      token: "bst_test_token",
      fetch: stub.fetchStub,
    },
  });

  const box = await client.sandboxes.create({ environment: Image.oci("node:22") });

  await expect(box.exec(["echo", "hi"])).rejects.toThrow();

  const controller = new AbortController();
  controller.abort();
  await expect(box.exec(["echo", "aborted"], { signal: controller.signal })).rejects.toThrow();

  await client.close();

  const execSummaries = stub.allOperations().filter((s) => s.name === "beachside.exec");
  expect(execSummaries).toHaveLength(2);
  expect(execSummaries[0]!.outcome).toBe("error");
  expect(execSummaries[0]!.errorCode).toBe("RATE_LIMIT");
  expect(execSummaries[1]!.outcome).toBe("cancelled");
  expect(execSummaries[1]!.errorCode).toBe("WAIT_ABORTED");

  // Unknown outcome
  const unknownStub = createCloudStub();

  const unknownClient = await Beachside.connect({
    adapter: makeTestAdapter({ name: "e2b", unknownCreate: true }),
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.example.test",
      token: "bst_test_token",
      fetch: unknownStub.fetchStub,
    },
  });

  await expect(
    unknownClient.sandboxes.create({ environment: Image.oci("node:22") }),
  ).rejects.toThrow();
  await unknownClient.close();

  const unknownCreate = unknownStub
    .allOperations()
    .find((s) => s.name === "beachside.sandbox.create");

  expect(unknownCreate?.outcome).toBe("unknown");
  expect(unknownCreate?.errorCode).toBe("OUTCOME_UNKNOWN");
});

test("cloud.operations: false and BEACHSIDE_CLOUD_OPERATIONS=0 disable summaries while keeping fleet reporting", async () => {
  const stub1 = createCloudStub();

  const client1 = await Beachside.connect({
    adapter: makeTestAdapter({ name: "e2b" }),
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.example.test",
      token: "bst_test_token",
      operations: false,
      fetch: stub1.fetchStub,
    },
  });

  const box1 = await client1.sandboxes.create({ environment: Image.oci("node:22") });
  await box1.destroy();
  await client1.close();

  expect(stub1.stateWrites.length).toBeGreaterThan(0);
  expect(stub1.operationPosts).toHaveLength(0);

  setEnv({ BEACHSIDE_CLOUD_OPERATIONS: "0" });
  const stub2 = createCloudStub();

  const client2 = await Beachside.connect({
    adapter: makeTestAdapter({ name: "e2b" }),
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.example.test",
      token: "bst_test_token",
      fetch: stub2.fetchStub,
    },
  });

  const box2 = await client2.sandboxes.create({ environment: Image.oci("node:22") });
  await box2.destroy();
  await client2.close();

  expect(stub2.stateWrites.length).toBeGreaterThan(0);
  expect(stub2.operationPosts).toHaveLength(0);
});

test("cloud: false and BEACHSIDE_CLOUD_REPORTING=0 disable summaries completely", async () => {
  const stub = createCloudStub();

  const client1 = await Beachside.connect({
    adapter: makeTestAdapter({ name: "e2b" }),
    config: {},
    credentials: {},
    cloud: false,
  });

  await client1.sandboxes.create({ environment: Image.oci("node:22") });
  await client1.close();
  expect(stub.operationPosts).toHaveLength(0);

  setEnv({ BEACHSIDE_CLOUD_REPORTING: "0" });

  const client2 = await Beachside.connect({
    adapter: makeTestAdapter({ name: "e2b" }),
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.example.test",
      token: "bst_test_token",
      fetch: stub.fetchStub,
    },
  });

  await client2.sandboxes.create({ environment: Image.oci("node:22") });
  await client2.close();
  expect(stub.operationPosts).toHaveLength(0);
  expect(stub.stateWrites).toHaveLength(0);
});

test("POST /operations failures never block, retry, or fail SDK calls", async () => {
  const stub = createCloudStub({
    operationsStatus: 500,
  });

  const client = await Beachside.connect({
    adapter: makeTestAdapter({ name: "e2b" }),
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.example.test",
      token: "bst_test_token",
      fetch: stub.fetchStub,
    },
  });

  const box = await client.sandboxes.create({ environment: Image.oci("node:22") });
  await box.exec(["echo", "ok"]);
  await client.flush();
  await client.close();

  // Exactly 1 POST for the flushed batch (no retries on 500)
  expect(stub.operationPosts).toHaveLength(1);
});

test("SDK honors cloud.operations: false from beachside.json when using CLI login session, and lets BEACHSIDE_CLOUD_OPERATIONS override it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "beachside-sdk-cli-ops-"));
  const configPath = join(dir, "beachside.json");

  try {
    await writeFile(
      configPath,
      JSON.stringify({
        cloud: {
          url: "https://cloud.example.test",
          token: "bst_cli_session_token",
          org: "org_summary_test",
          operations: false,
        },
      }),
    );

    setEnv({
      BEACHSIDE_CONFIG: configPath,
      BEACHSIDE_TOKEN: undefined,
      BEACHSIDE_ORG: undefined,
      BEACHSIDE_CLOUD_URL: undefined,
      BEACHSIDE_CLOUD_OPERATIONS: undefined,
      CI: undefined,
      GITHUB_ACTIONS: undefined,
      ACTIONS_ID_TOKEN_REQUEST_URL: undefined,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined,
    });

    const stub1 = createCloudStub();

    const client1 = await Beachside.connect({
      adapter: makeTestAdapter({ name: "e2b" }),
      config: {},
      credentials: {},
      cloud: { fetch: stub1.fetchStub },
    });

    const box1 = await client1.sandboxes.create({ environment: Image.oci("node:22") });
    await box1.destroy();
    await client1.close();

    expect(stub1.stateWrites.length).toBeGreaterThan(0);
    expect(stub1.operationPosts).toHaveLength(0);

    // BEACHSIDE_CLOUD_OPERATIONS=1 overrides beachside.json cloud.operations: false
    setEnv({ BEACHSIDE_CLOUD_OPERATIONS: "1" });
    const stub2 = createCloudStub();

    const client2 = await Beachside.connect({
      adapter: makeTestAdapter({ name: "e2b" }),
      config: {},
      credentials: {},
      cloud: { fetch: stub2.fetchStub },
    });

    const box2 = await client2.sandboxes.create({ environment: Image.oci("node:22") });
    await box2.destroy();
    await client2.close();

    expect(stub2.stateWrites.length).toBeGreaterThan(0);
    expect(stub2.operationPosts.length).toBeGreaterThan(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
