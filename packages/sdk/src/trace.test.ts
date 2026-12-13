import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { z } from "zod";
import { defineAdapter, sandboxReference } from "@beachside/adapter";
import { Beachside, Image } from "./index";
import { BuiltInTracer } from "./builtin-tracer";
import { readCliCloudSession } from "./cloud-sync";
import { StateClient } from "./reporting";
import {
  DEFAULT_CLOUD_URL,
  DEFAULT_OTLP_ENDPOINT,
  applyGuestTraceEnv,
  buildTraceEnv,
  clampTraceTtlSeconds,
  disableTraceEnv,
  formatTraceStatus,
  formatTraceUrl,
  generateTraceParent,
  mergeTraceEnv,
  resolveTraceEndpoints,
  resolveTracePolicy,
  restrictedNetworkWarning,
} from "./trace";

const orgToken = `bst_${"a".repeat(40)}`;
const ingestToken = `bsi_${"t".repeat(40)}`;
const traceparentPattern = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;

type Captured = {
  createEnv?: Record<string, string>;
  execEnv?: Record<string, string>;
  streamEnv?: Record<string, string>;
  terminalEnv?: Record<string, string>;
  restoreEnv?: Record<string, string>;
};

function makeAdapter(
  captured: Captured,
  options: { createEnv?: boolean; restoreEnv?: boolean; defaultNetwork?: string } = {},
) {
  const scope = { authority: { kind: "account", id: "one" }, partition: { region: "us-1" } };

  return defineAdapter({
    name: "fake",
    config: z.looseObject({}),
    credentials: z.strictObject({}),
    async connect() {
      return {
        scope,
        defaultImage: { kind: "prepared" as const, value: "base" },
        ...(options.defaultNetwork && { defaultNetworkPolicy: options.defaultNetwork }),
        supports: {
          images: ["prepared" as const],
          network: ["internet", "blocked", "allow"],
          lifetime: { minSeconds: 60, maxSeconds: 200_000 },
          ...(options.createEnv !== false && { createEnv: true }),
          exec: { commands: ["argv" as const, "shell" as const], maxOutputBytes: 1_048_576 },
        },
        sandboxFork: {
          capabilities: {
            preserve: "filesystem" as const,
            interruption: "none" as const,
            execution: "fresh" as const,
            independentLifecycle: true,
            options: {},
          },
          async submit(_input, ctx) {
            const id = "box-fork-1";

            return {
              id,
              reference: sandboxReference("fake", scope, id, {
                operation: ctx.operationId,
                submission: ctx.submissionId,
              }),
              state: "running" as const,
            };
          },
        },
        ...(options.restoreEnv !== undefined && {
          snapshotRestore: {
            mountInput: "specs" as const,
            options: { env: options.restoreEnv, labels: true },
            async submit(input, ctx) {
              captured.restoreEnv = input.request.env ? { ...input.request.env } : undefined;
              const id = "box-restored-1";

              return {
                id,
                reference: sandboxReference("fake", scope, id, {
                  operation: ctx.operationId,
                  submission: ctx.submissionId,
                }),
                state: "running" as const,
              };
            },
          },
        }),
        async create(input, ctx) {
          captured.createEnv = input.env ? { ...input.env } : undefined;
          const id = "box-1";

          return {
            id,
            reference: sandboxReference("fake", scope, id, {
              operation: ctx.operationId,
              submission: ctx.submissionId,
            }),
            state: "running" as const,
          };
        },
        async destroy() {
          return { computeStopped: true, retainedResources: [] };
        },
        async reopen(reference) {
          return {
            id: reference.nativeId,
            reference,
            state: "running" as const,
          };
        },
        async snapshotInspect(reference) {
          return {
            reference,
            preserve: "filesystem" as const,
            restoreExecution: "fresh" as const,
            consistency: "crash-consistent" as const,
            source: null,
            state: "ready" as const,
            createdAt: null,
            expiration: "unknown" as const,
            excludedPaths: null,
            mounts: [],
            mountHandling: "none" as const,
            restore: {
              networkPolicies: ["internet", "blocked", "allow"],
              resources: false,
              mounts: false,
              independentLifecycle: true,
            },
            dependencies: [],
            nativeDependencies: null,
          };
        },
        async exec(input) {
          captured.execEnv = input.env ? { ...input.env } : undefined;

          return {
            exitCode: 0,
            stdout: new TextEncoder().encode("ok\n"),
            stderr: new Uint8Array(),
            truncated: false,
          };
        },
        processes: {
          supports: {
            commands: ["argv" as const, "shell" as const],
            output: { modes: ["stream" as const], formats: ["bytes" as const] },
            stdin: "bytes" as const,
            execCapture: "bytes" as const,
            sustainedOutput: true,
            binaryOutput: true,
            terminal: { resize: true },
          },
          async start(input) {
            if (input.terminal) {
              captured.terminalEnv = input.env ? { ...input.env } : undefined;
            } else {
              captured.streamEnv = input.env ? { ...input.env } : undefined;
            }

            return {
              id: "proc-1",
              output: async function* () {
                yield { stream: "stdout" as const, bytes: new TextEncoder().encode("streamed\n") };
              },
              outputDone: Promise.resolve(),
              detachOutput: async () => undefined,
              wait: async () => ({
                exitCode: 0,
                outputComplete: true,
              }),
              capture: Promise.resolve({
                exitCode: 0,
                stdout: new TextEncoder().encode("streamed\n"),
                stderr: new Uint8Array(),
                truncated: false,
              }),
              write: async () => undefined,
              closeStdin: async () => undefined,
              resize: async () => undefined,
              detach: async () => undefined,
              status: async () => ({ state: "exited" as const, exitCode: 0 }),
              terminate: async () => undefined,
            };
          },
        },
      };
    },
  });
}

function fakeCloud(
  options: {
    mintStatus?: number;
    traceDefault?: boolean;
    fleetSandboxes?: unknown[];
    fleetStatus?: number;
  } = {},
) {
  const mintBodies: Array<{ sandboxId?: string; ttlSeconds?: number }> = [];
  const fleetQueries: Array<string | null> = [];
  let mintCount = 0;
  let stateCreateCount = 0;
  let stateSeq = 0;
  const stateRows = new Map<string, { id: string; record: unknown; version: string }>();

  const customFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);

    if (url.pathname.endsWith("/v1/traces")) {
      return Response.json({}, { status: 200 });
    }

    if (url.pathname === "/api/token")
      return Response.json({
        org: { id: "org_test", slug: "test-org", name: "Test Org" },
        role: "developer",
        name: "ci",
        ...(options.traceDefault !== undefined && { traceDefault: options.traceDefault }),
      });

    if (url.pathname === "/api/orgs/org_test/fleet") {
      fleetQueries.push(url.searchParams.get("q"));

      if (options.fleetStatus && options.fleetStatus >= 400) {
        return Response.json(
          { error: { code: "unavailable", message: "Fleet unavailable." } },
          { status: options.fleetStatus },
        );
      }

      const sandboxes = options.fleetSandboxes ?? [];

      return Response.json({
        sandboxes,
        total: sandboxes.length,
        pageSize: 100,
        nextCursor: null,
      });
    }

    if (url.pathname === "/api/orgs/org_test/traces/tokens" && init?.method === "POST") {
      mintCount++;
      const parsed = init.body ? JSON.parse(String(init.body)) : {};
      mintBodies.push(parsed);

      if (options.mintStatus && options.mintStatus >= 400)
        return Response.json(
          { error: { code: "forbidden", message: "Mint refused." } },
          { status: options.mintStatus },
        );

      return Response.json(
        {
          id: `trc_${mintCount}`,
          token: parsed.sandboxId ? `bsi_${parsed.sandboxId}_${mintCount}` : ingestToken,
          sandboxId: parsed.sandboxId ?? null,
          expiresAt: "2030-01-01T00:00:00.000Z",
        },
        { status: 201 },
      );
    }

    if (url.pathname.startsWith("/api/orgs/org_test/state/")) {
      const method = init?.method ?? "GET";

      if (method === "GET") {
        const existing = stateRows.get(url.pathname);

        if (!existing)
          return Response.json(
            { error: { code: "not_found", message: "Not found" } },
            { status: 404 },
          );

        return Response.json(existing);
      }

      if (method === "DELETE") {
        stateRows.delete(url.pathname);

        return new Response(null, { status: 204 });
      }

      const isCreate = method === "PUT" && new Headers(init?.headers).get("if-none-match") === "*";

      if (isCreate) stateCreateCount++;
      stateSeq++;
      const existing = stateRows.get(url.pathname);

      const id =
        existing?.id ?? `sbx_cloud_${String(Math.max(1, stateCreateCount)).padStart(14, "0")}`;

      const version = String(stateSeq);
      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (body.record) stateRows.set(url.pathname, { id, record: body.record, version });

      return Response.json({ id, version });
    }

    return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
  };

  return { fetch: customFetch, mintBodies, fleetQueries, getMintCount: () => mintCount };
}

test("generateTraceParent produces a valid non-zero W3C traceparent", () => {
  const value = generateTraceParent();
  expect(value).toMatch(traceparentPattern);
  const [, traceId, spanId] = value.split("-");
  expect(traceId).not.toBe("0".repeat(32));
  expect(spanId).not.toBe("0".repeat(16));
});

test("restrictedNetworkWarning warns for blocked and custom policies, not internet", () => {
  expect(restrictedNetworkWarning(undefined)).toBeUndefined();
  expect(restrictedNetworkWarning("internet")).toBeUndefined();
  expect(restrictedNetworkWarning("blocked")).toContain("otlp.beachside.sh");
  expect(restrictedNetworkWarning("allow")).toContain("otlp.beachside.sh");
});

test("create({ trace: true }) mints ingest token and injects three OTLP env vars without org token", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();
  const warnings: string[] = [];

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
      onTraceWarning: (message) => warnings.push(message),
    },
  });

  try {
    await client.sandboxes.create({
      environment: Image.prepared("base"),
      network: "internet",
      lifecycle: { lifetimeSeconds: 1800 },
      trace: true,
    });
  } finally {
    await client.close();
  }

  expect(warnings).toEqual([]);
  const sandboxMints = cloud.mintBodies.filter((body) => body.sandboxId !== undefined);
  expect(sandboxMints).toHaveLength(1);
  expect(sandboxMints[0]).toMatchObject({ ttlSeconds: 1800 });
  expect(captured.createEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
  expect(captured.createEnv?.OTEL_EXPORTER_OTLP_HEADERS).toBe(
    `Authorization=Bearer bsi_sbx_cloud_00000000000001_1`,
  );
  expect(captured.createEnv?.OTEL_EXPORTER_OTLP_PROTOCOL).toBe("http/protobuf");
  expect(captured.createEnv?.OTEL_SERVICE_NAME).toBe("beachside-sandbox");
  expect(captured.createEnv?.OTEL_RESOURCE_ATTRIBUTES).toBe(
    "beachside.sandbox.id=sbx_cloud_00000000000001",
  );
  expect(captured.createEnv?.TRACEPARENT).toBeUndefined();
  expect(JSON.stringify(captured.createEnv)).not.toContain(orgToken);
});

test("exec({ trace: true }) injects three OTLP env vars once on buffered and streaming paths", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
    },
  });

  try {
    const box = await client.sandboxes.create({ network: "internet" });
    await box.exec({ command: { kind: "argv", argv: ["echo", "hi"] }, trace: true });

    expect(cloud.getMintCount()).toBe(1);
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_HEADERS).toBe(
      `Authorization=Bearer bsi_sbx_cloud_00000000000001_1`,
    );
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_PROTOCOL).toBe("http/protobuf");
    expect(captured.execEnv?.OTEL_SERVICE_NAME).toBe("beachside-sandbox");
    expect(captured.execEnv?.OTEL_RESOURCE_ATTRIBUTES).toBe(
      "beachside.sandbox.id=sbx_cloud_00000000000001",
    );
    expect(captured.execEnv?.TRACEPARENT).toMatch(traceparentPattern);
    expect(JSON.stringify(captured.execEnv)).not.toContain(orgToken);

    await box.exec(
      { command: { kind: "argv", argv: ["echo", "stream"] }, trace: true },
      { onOutput: () => undefined },
    );

    // The cached sandbox-scoped ingest token is reused across execs, while each exec gets a fresh TRACEPARENT.
    expect(cloud.getMintCount()).toBe(1);
    expect(captured.streamEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.streamEnv?.OTEL_EXPORTER_OTLP_HEADERS).toBe(
      `Authorization=Bearer bsi_sbx_cloud_00000000000001_1`,
    );
    expect(captured.streamEnv?.OTEL_RESOURCE_ATTRIBUTES).toBe(
      "beachside.sandbox.id=sbx_cloud_00000000000001",
    );
    expect(captured.streamEnv?.TRACEPARENT).toMatch(traceparentPattern);
    expect(captured.streamEnv?.TRACEPARENT).not.toBe(captured.execEnv?.TRACEPARENT);
  } finally {
    await client.close();
  }
});

test("mint failure falls back untraced with a warning on create and exec", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud({ mintStatus: 403 });
  const warnings: string[] = [];

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
      onTraceWarning: (message) => warnings.push(message),
    },
  });

  try {
    const box = await client.sandboxes.create({ network: "internet", trace: true });
    expect(captured.createEnv).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("could not mint trace ingest token");

    await box.exec({ command: { kind: "argv", argv: ["echo", "hi"] }, trace: true });
    expect(captured.execEnv).toBeUndefined();
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("could not mint trace ingest token");
  } finally {
    await client.close();
  }
});

test("create({ trace: true, network: 'blocked' }) warns that agent spans will be lost", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();
  const warnings: string[] = [];

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
      onTraceWarning: (message) => warnings.push(message),
    },
  });

  try {
    await client.sandboxes.create({ network: "blocked", trace: true });
  } finally {
    await client.close();
  }

  expect(warnings.some((warning) => warning.includes("otlp.beachside.sh"))).toBe(true);
  expect(captured.createEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
});

test("default-on Cloud tracing injects guest OTLP env on create and exec argv shorthand, and honors trace: false and org traceDefault: false", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();
  const warnings: string[] = [];

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
      onTraceWarning: (message) => warnings.push(message),
    },
  });

  try {
    // Plain create() without trace: true still injects guest OTLP env automatically, without permanent TRACEPARENT.
    const box = await client.sandboxes.create({ network: "internet" });
    expect(captured.createEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.createEnv?.OTEL_EXPORTER_OTLP_HEADERS).toBe(
      `Authorization=Bearer bsi_sbx_cloud_00000000000001_1`,
    );
    expect(captured.createEnv?.OTEL_EXPORTER_OTLP_PROTOCOL).toBe("http/protobuf");
    expect(captured.createEnv?.OTEL_SERVICE_NAME).toBe("beachside-sandbox");
    expect(captured.createEnv?.OTEL_RESOURCE_ATTRIBUTES).toBe(
      "beachside.sandbox.id=sbx_cloud_00000000000001",
    );
    expect(captured.createEnv?.TRACEPARENT).toBeUndefined();

    // Argv shorthand exec(["echo", "hi"]) also injects guest OTLP env with per-call TRACEPARENT.
    await box.exec(["echo", "hi"]);
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.execEnv?.OTEL_RESOURCE_ATTRIBUTES).toBe(
      "beachside.sandbox.id=sbx_cloud_00000000000001",
    );
    expect(captured.execEnv?.TRACEPARENT).toMatch(traceparentPattern);

    // trace: false on exec scrubs OTLP env vars while preserving unrelated OTEL_RESOURCE_ATTRIBUTES.
    await box.exec({
      command: { kind: "argv", argv: ["echo", "quiet"] },
      env: { OTEL_RESOURCE_ATTRIBUTES: "deployment.environment=staging" },
      trace: false,
    });
    expect(captured.execEnv?.OTEL_SDK_DISABLED).toBe("true");
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("");
    expect(captured.execEnv?.TRACEPARENT).toBe("");
    expect(captured.execEnv?.OTEL_RESOURCE_ATTRIBUTES).toBe("deployment.environment=staging");

    // Blocked network on default-on create skips guest env silently without warning.
    captured.createEnv = undefined;
    await client.sandboxes.create({ network: "blocked" });
    expect(captured.createEnv).toBeUndefined();
    expect(warnings).toEqual([]);
  } finally {
    await client.close();
  }

  // Org-level Defaults.trace = false suppresses default-on guest trace injection.
  const disabledCaptured: Captured = {};
  const disabledCloud = fakeCloud({ traceDefault: false });

  const disabledClient = await Beachside.connect({
    adapter: makeAdapter(disabledCaptured),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: disabledCloud.fetch,
      retries: 0,
    },
  });

  try {
    const box = await disabledClient.sandboxes.create({ network: "internet" });
    await box.exec(["echo", "hi"]);
    expect(disabledCaptured.createEnv).toBeUndefined();
    expect(disabledCaptured.execEnv).toBeUndefined();
    expect(disabledCloud.getMintCount()).toBe(0);
  } finally {
    await disabledClient.close();
  }
});

test("clampTraceTtlSeconds clamps <=86400 and omits >86400 or undefined for 7-day server ceiling", () => {
  expect(clampTraceTtlSeconds(undefined)).toBeUndefined();
  expect(clampTraceTtlSeconds(Number.NaN)).toBeUndefined();
  expect(clampTraceTtlSeconds(10)).toBe(60);
  expect(clampTraceTtlSeconds(1800)).toBe(1800);
  expect(clampTraceTtlSeconds(86_400)).toBe(86_400);
  expect(clampTraceTtlSeconds(86_401)).toBeUndefined();
  expect(clampTraceTtlSeconds(7 * 86_400)).toBeUndefined();
});

test("resolveTraceEndpoints treats loopback cloud.url like self-hosted when no tracesUrl is set", () => {
  expect(resolveTraceEndpoints({ cloudUrl: "http://localhost:5173" })).toBeNull();
  expect(resolveTraceEndpoints({ cloudUrl: "http://127.0.0.1:8787" })).toBeNull();
  expect(
    resolveTraceEndpoints({
      cloudUrl: "http://localhost:5173",
      tracesUrl: "http://127.0.0.1:4318",
    }),
  ).toEqual({
    tracesUrl: "http://127.0.0.1:4318/v1/traces",
    baseEndpoint: "http://127.0.0.1:4318",
  });
});

test("restrictedNetworkWarning honors allowlist matching target OTLP hostname", () => {
  expect(restrictedNetworkWarning("allow", { allowlist: ["otlp.beachside.sh"] })).toBeUndefined();
  expect(restrictedNetworkWarning("allow", { allowlist: ["*.beachside.sh"] })).toBeUndefined();
  expect(restrictedNetworkWarning("allow", { allowlist: ["github.com"] })).toContain(
    "otlp.beachside.sh",
  );
  expect(
    restrictedNetworkWarning("allow", {
      allowlist: ["otlp.custom.example"],
      tracesUrl: "https://otlp.custom.example/v1/traces",
    }),
  ).toBeUndefined();
  expect(restrictedNetworkWarning("blocked", { allowlist: ["otlp.beachside.sh"] })).toContain(
    "otlp.beachside.sh",
  );
});

test("create passes adapter default lifetime TTL and omits TTL > 86400", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: { lifecycle: { lifetimeSeconds: 1800 } },
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
    },
  });

  try {
    // Uses adapter-level default lifetime when per-create lifecycle is omitted.
    await client.sandboxes.create({ network: "internet" });
    expect(cloud.mintBodies[0]).toMatchObject({ ttlSeconds: 1800 });

    // Per-create lifetime > 86400 omits ttlSeconds so the server applies its 7-day ceiling.
    await client.sandboxes.create({
      network: "internet",
      lifecycle: { lifetimeSeconds: 172_800 },
    });
    expect(cloud.mintBodies[1]?.ttlSeconds).toBeUndefined();
    expect(cloud.mintBodies[1]?.sandboxId).toBeDefined();
  } finally {
    await client.close();
  }
});

test("auto mode allows guest tracing on restricted network when allowlist permits OTLP host", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();

  const client = await Beachside.connect({
    adapter: makeAdapter(captured, { defaultNetwork: "allow" }),
    config: { network: { allow: ["*.beachside.sh"] } },
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
    },
  });

  try {
    await client.sandboxes.create({ network: "allow" });
    expect(captured.createEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
  } finally {
    await client.close();
  }
});

test("processes.start and terminals.start inject guest OTLP env and honor trace: false", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
    },
  });

  try {
    const box = await client.sandboxes.create({ network: "internet" });

    // Default-on process start injects trace env.
    const proc = await box.processes.start({ command: { kind: "argv", argv: ["echo", "hi"] } });
    await proc.wait();
    expect(captured.streamEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.streamEnv?.OTEL_EXPORTER_OTLP_PROTOCOL).toBe("http/protobuf");
    expect(captured.streamEnv?.OTEL_SERVICE_NAME).toBe("beachside-sandbox");
    expect(captured.streamEnv?.TRACEPARENT).toMatch(traceparentPattern);

    // trace: false scrubs trace env on processes.start.
    const quietProc = await box.processes.start({
      command: { kind: "argv", argv: ["echo", "quiet"] },
      trace: false,
    });

    await quietProc.wait();
    expect(captured.streamEnv?.OTEL_SDK_DISABLED).toBe("true");
    expect(captured.streamEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("");

    // Default-on terminal start injects trace env.
    const term = await box.terminals.start({
      command: { kind: "argv", argv: ["sh"] },
      columns: 80,
      rows: 24,
    });

    await term.wait();
    expect(captured.terminalEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.terminalEnv?.TRACEPARENT).toMatch(traceparentPattern);

    // trace: false scrubs trace env on terminals.start.
    const quietTerm = await box.terminals.start({
      command: { kind: "argv", argv: ["sh"] },
      columns: 80,
      rows: 24,
      trace: false,
    });

    await quietTerm.wait();
    expect(captured.terminalEnv?.OTEL_SDK_DISABLED).toBe("true");
    expect(captured.terminalEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("");
  } finally {
    await client.close();
  }
});

test("implicit tracing never overwrites caller BYO OTLP env on create, exec, and processes.start; explicit trace: true overrides while preserving protocol/service name", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
    },
  });

  try {
    // Implicit create with BYO OTEL_EXPORTER_OTLP_ENDPOINT: do NOT inject Beachside headers!
    const box = await client.sandboxes.create({
      network: "internet",
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://my-otel.example" },
    });

    expect(captured.createEnv).toEqual({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://my-otel.example",
    });

    // Implicit exec with BYO OTEL_EXPORTER_OTLP_HEADERS: do NOT inject Beachside endpoint!
    await box.exec({
      command: { kind: "argv", argv: ["echo", "byo"] },
      env: { OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=secret" },
    });
    expect(captured.execEnv).toEqual({
      OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=secret",
    });

    // Implicit processes.start with BYO endpoint: untouched.
    const proc = await box.processes.start({
      command: { kind: "argv", argv: ["echo", "byo-proc"] },
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://my-otel.example" },
    });

    await proc.wait();
    expect(captured.streamEnv).toEqual({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://my-otel.example",
    });

    // Implicit exec with per-signal BYO OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: untouched.
    await box.exec({
      command: { kind: "argv", argv: ["echo", "byo-signal"] },
      env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://my-otel.example/v1/traces" },
    });
    expect(captured.execEnv).toEqual({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://my-otel.example/v1/traces",
    });

    // Explicit trace: true overrides endpoint/headers/protocol, clears per-signal _TRACES_* overrides,
    // and preserves caller OTEL_SERVICE_NAME.
    await box.exec({
      command: { kind: "argv", argv: ["echo", "explicit"] },
      trace: true,
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://my-otel.example",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://my-otel.example/v1/traces",
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-api-key=secret",
        OTEL_EXPORTER_OTLP_PROTOCOL: "grpc",
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "grpc",
        OTEL_SERVICE_NAME: "my-agent",
      },
    });
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_HEADERS).toContain("Authorization=Bearer ");
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_PROTOCOL).toBe("http/protobuf");
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBeUndefined();
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_TRACES_HEADERS).toBeUndefined();
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL).toBeUndefined();
    expect(captured.execEnv?.OTEL_SERVICE_NAME).toBe("my-agent");
  } finally {
    await client.close();
  }
});

test("fork and restore mint fresh sandbox-scoped trace tokens for the new sandbox", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();

  const client = await Beachside.connect({
    adapter: makeAdapter(captured, { restoreEnv: true }),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
    },
  });

  try {
    const parent = await client.sandboxes.create({ network: "internet" });
    const parentToken = captured.createEnv?.OTEL_EXPORTER_OTLP_HEADERS;

    const forked = await parent.fork();
    await forked.exec(["echo", "in-fork"]);
    const forkToken = captured.execEnv?.OTEL_EXPORTER_OTLP_HEADERS;
    expect(forkToken).toBeDefined();
    expect(forkToken).not.toBe(parentToken);

    const snapRef = {
      version: 1 as const,
      kind: "snapshot" as const,
      provider: "fake",
      scope: { authority: { kind: "account", id: "one" }, partition: { region: "us-1" } },
      nativeId: "snap-1",
      ownership: "verified-created" as const,
    };

    const snap = await client.snapshots.get(snapRef);
    const restored = await snap.restore({ network: "internet" });
    expect(captured.restoreEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.restoreEnv?.OTEL_EXPORTER_OTLP_HEADERS).toBeDefined();
    expect(captured.restoreEnv?.OTEL_EXPORTER_OTLP_HEADERS).not.toBe(parentToken);
    expect(captured.restoreEnv?.OTEL_EXPORTER_OTLP_HEADERS).not.toBe(forkToken);
    expect(restored.id).toBe("box-restored-1");
  } finally {
    await client.close();
  }
});

test("sandboxes.get resolves reopened sandbox Cloud id via fleet API and fails open when unavailable", async () => {
  const scope = { authority: { kind: "account", id: "one" }, partition: { region: "us-1" } };

  const ref = {
    version: 1 as const,
    kind: "sandbox" as const,
    provider: "fake",
    scope,
    nativeId: "box-reopen-1",
    ownership: "verified-created" as const,
  };

  const reopenedCloudId = "sbx_reopened1234567890";
  const captured: Captured = {};

  const cloud = fakeCloud({
    fleetSandboxes: [
      {
        id: reopenedCloudId,
        ref: "sbx_client_ref_1",
        name: "reopened-box",
        provider: "fake",
        status: "running",
        user: { id: "usr_1", name: "dev" },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
        archivedAt: null,
        reference: ref,
      },
    ],
  });

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
    },
  });

  try {
    const box = await client.sandboxes.get(ref);
    await box.exec(["echo", "reopened"]);

    expect(cloud.fleetQueries).toEqual(["fake"]);
    const sandboxMint = cloud.mintBodies.find((b) => b.sandboxId === reopenedCloudId);
    expect(sandboxMint).toBeDefined();
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_HEADERS).toContain(reopenedCloudId);
  } finally {
    await client.close();
  }

  // Repeated sandboxes.get for an unrecorded reference caches the miss so fleet is queried once.
  const emptyCloud = fakeCloud({ fleetSandboxes: [] });

  const emptyClient = await Beachside.connect({
    adapter: makeAdapter({}),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: emptyCloud.fetch,
      retries: 0,
    },
  });

  try {
    await emptyClient.sandboxes.get(ref);
    await emptyClient.sandboxes.get(ref);
    expect(emptyCloud.fleetQueries).toEqual(["fake"]);
  } finally {
    await emptyClient.close();
  }

  // Fleet lookup failure must fail open and never break sandboxes.get.
  const failingCloud = fakeCloud({ fleetStatus: 500 });

  const failingClient = await Beachside.connect({
    adapter: makeAdapter({}),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: failingCloud.fetch,
      retries: 0,
    },
  });

  try {
    const box = await failingClient.sandboxes.get(ref);
    expect(box.id).toBe("box-reopen-1");
  } finally {
    await failingClient.close();
  }
});

test("mergeTraceEnv merges OTEL_RESOURCE_ATTRIBUTES without duplicating beachside.sandbox.id, and restore omits TRACEPARENT", async () => {
  const sandboxWide = buildTraceEnv(
    ingestToken,
    undefined,
    DEFAULT_OTLP_ENDPOINT,
    undefined,
    "sbx_123",
  );

  expect(sandboxWide.TRACEPARENT).toBeUndefined();
  expect(sandboxWide.OTEL_RESOURCE_ATTRIBUTES).toBe("beachside.sandbox.id=sbx_123");

  // Appends beachside.sandbox.id to caller OTEL_RESOURCE_ATTRIBUTES in both implicit and explicit modes.
  for (const explicit of [false, true]) {
    const merged = mergeTraceEnv(
      { OTEL_RESOURCE_ATTRIBUTES: "deployment.environment=prod,service.namespace=agents" },
      sandboxWide,
      explicit,
    );

    expect(merged.OTEL_RESOURCE_ATTRIBUTES).toBe(
      "deployment.environment=prod,service.namespace=agents,beachside.sandbox.id=sbx_123",
    );
    expect(merged.TRACEPARENT).toBeUndefined();

    // Does not duplicate beachside.sandbox.id if caller already set it.
    const deduped = mergeTraceEnv(
      { OTEL_RESOURCE_ATTRIBUTES: "env=prod, beachside.sandbox.id=sbx_custom" },
      sandboxWide,
      explicit,
    );

    expect(deduped.OTEL_RESOURCE_ATTRIBUTES).toBe("env=prod,beachside.sandbox.id=sbx_custom");
  }

  // Restore injects sandbox-wide OTEL_RESOURCE_ATTRIBUTES (merged with caller attrs) without TRACEPARENT.
  const captured: Captured = {};
  const cloud = fakeCloud();

  const client = await Beachside.connect({
    adapter: makeAdapter(captured, { restoreEnv: true }),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
    },
  });

  try {
    const snapRef = {
      version: 1 as const,
      kind: "snapshot" as const,
      provider: "fake",
      scope: { authority: { kind: "account" as const, id: "one" }, partition: { region: "us-1" } },
      nativeId: "snap-1",
      ownership: "verified-created" as const,
    };

    const snap = await client.snapshots.get(snapRef);

    await snap.restore({
      env: { OTEL_RESOURCE_ATTRIBUTES: "team=platform" },
    });
  } finally {
    await client.close();
  }

  expect(captured.restoreEnv?.TRACEPARENT).toBeUndefined();
  expect(captured.restoreEnv?.OTEL_RESOURCE_ATTRIBUTES).toBe(
    "team=platform,beachside.sandbox.id=sbx_cloud_00000000000001",
  );
});

test("exec and processes.start honor sandbox-level BYO OTel, create({ trace: false }), and network: blocked", async () => {
  // 1. Sandbox created with BYO OTel env: implicit exec() does not hijack or inject Cloud OTLP env.
  {
    const captured: Captured = {};
    const cloud = fakeCloud();

    const client = await Beachside.connect({
      adapter: makeAdapter(captured),
      config: {},
      credentials: {},
      cloud: { url: DEFAULT_CLOUD_URL, token: orgToken, fetch: cloud.fetch, retries: 0 },
    });

    try {
      const box = await client.sandboxes.create({
        network: "internet",
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://byo.example.com" },
      });

      expect(cloud.getMintCount()).toBe(0);

      await box.exec(["echo", "implicit"]);
      expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
      expect(cloud.getMintCount()).toBe(0);

      // Explicit trace: true on exec still overrides.
      await box.exec({ command: { kind: "argv", argv: ["echo", "explicit"] }, trace: true });
      expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
      expect(cloud.getMintCount()).toBe(1);
    } finally {
      await client.close();
    }
  }

  // 2. Sandbox created with trace: false: implicit exec() and processes.start() stay untraced.
  {
    const captured: Captured = {};
    const cloud = fakeCloud();

    const client = await Beachside.connect({
      adapter: makeAdapter(captured),
      config: {},
      credentials: {},
      cloud: { url: DEFAULT_CLOUD_URL, token: orgToken, fetch: cloud.fetch, retries: 0 },
    });

    try {
      const box = await client.sandboxes.create({ network: "internet", trace: false });
      expect(cloud.getMintCount()).toBe(0);

      await box.exec(["echo", "after-create-no-trace"]);
      expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();

      const proc = await box.processes.start({ command: { kind: "argv", argv: ["echo", "proc"] } });
      await proc.wait();
      expect(captured.streamEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
      expect(cloud.getMintCount()).toBe(0);
    } finally {
      await client.close();
    }
  }

  // 3. Sandbox created with network: "blocked": implicit exec() suppresses auto-trace; explicit trace: true warns.
  {
    const captured: Captured = {};
    const cloud = fakeCloud();
    const warnings: string[] = [];

    const client = await Beachside.connect({
      adapter: makeAdapter(captured),
      config: {},
      credentials: {},
      cloud: {
        url: DEFAULT_CLOUD_URL,
        token: orgToken,
        fetch: cloud.fetch,
        retries: 0,
        onTraceWarning: (msg) => warnings.push(msg),
      },
    });

    try {
      const box = await client.sandboxes.create({ network: "blocked" });
      expect(cloud.getMintCount()).toBe(0);

      await box.exec(["echo", "blocked-implicit"]);
      expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
      expect(cloud.getMintCount()).toBe(0);
      expect(warnings).toHaveLength(0);

      await box.exec({
        command: { kind: "argv", argv: ["echo", "blocked-explicit"] },
        trace: true,
      });
      expect(warnings.some((w) => w.includes("network is blocked"))).toBe(true);
    } finally {
      await client.close();
    }
  }
});

test("sandbox.fork({ trace: true }) warns and does not mint an unused token before submitFork", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();
  const warnings: string[] = [];

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
      onTraceWarning: (msg) => warnings.push(msg),
    },
  });

  try {
    const parent = await client.sandboxes.create({ network: "internet" });
    const mintsAfterCreate = cloud.getMintCount();

    await parent.fork({ trace: true });
    expect(cloud.getMintCount()).toBe(mintsAfterCreate);
    expect(warnings.some((w) => w.includes("fork cannot replace sandbox-wide env"))).toBe(true);
  } finally {
    await client.close();
  }
});

test("BuiltInTracer.postBatch rejects HTTP redirects without following them", async () => {
  let redirectedHits = 0;
  const warnings: string[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);

      if (pathname === "/redirected") {
        redirectedHits += 1;

        return new Response(null, { status: 200 });
      }

      return new Response(null, {
        status: 302,
        headers: { location: `http://127.0.0.1:${server.port}/redirected` },
      });
    },
  });

  try {
    const tracer = new BuiltInTracer({
      url: `${server.url.origin}/v1/traces`,
      token: ingestToken,
      onWarning: (msg) => warnings.push(msg),
    });

    const span = tracer.startSpan("test.redirect");
    span.end();
    await tracer.flush();

    expect(redirectedHits).toBe(0);
    expect(warnings.length).toBeGreaterThan(0);
  } finally {
    server.stop(true);
  }
});

test("snapshot.restore honors trace: false and BYO OTel on subsequent implicit exec", async () => {
  const snapRef = {
    version: 1 as const,
    kind: "snapshot" as const,
    provider: "fake",
    scope: { authority: { kind: "account" as const, id: "one" }, partition: { region: "us-1" } },
    nativeId: "snap-1",
    ownership: "verified-created" as const,
  };

  // 1. restore({ trace: false }): implicit exec() stays untraced and mints no tokens.
  {
    const captured: Captured = {};
    const cloud = fakeCloud();

    const client = await Beachside.connect({
      adapter: makeAdapter(captured, { restoreEnv: true }),
      config: {},
      credentials: {},
      cloud: { url: DEFAULT_CLOUD_URL, token: orgToken, fetch: cloud.fetch, retries: 0 },
    });

    try {
      const snap = await client.snapshots.get(snapRef);
      const restored = await snap.restore({ network: "internet", trace: false });
      expect(cloud.getMintCount()).toBe(0);

      await restored.exec(["echo", "after-restore-no-trace"]);
      expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
      expect(cloud.getMintCount()).toBe(0);
    } finally {
      await client.close();
    }
  }

  // 2. restore({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: ... } }): implicit exec() backs off; explicit trace: true overrides.
  {
    const captured: Captured = {};
    const cloud = fakeCloud();

    const client = await Beachside.connect({
      adapter: makeAdapter(captured, { restoreEnv: true }),
      config: {},
      credentials: {},
      cloud: { url: DEFAULT_CLOUD_URL, token: orgToken, fetch: cloud.fetch, retries: 0 },
    });

    try {
      const snap = await client.snapshots.get(snapRef);

      const restored = await snap.restore({
        network: "internet",
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://byo.example.com" },
      });

      expect(cloud.getMintCount()).toBe(0);

      await restored.exec(["echo", "after-restore-byo"]);
      expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
      expect(cloud.getMintCount()).toBe(0);

      await restored.exec({ command: { kind: "argv", argv: ["echo", "explicit"] }, trace: true });
      expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
      expect(cloud.getMintCount()).toBe(1);
    } finally {
      await client.close();
    }
  }
});

test("snapshot.submitRestore applies trace: true, warns when restore env is unsupported, and rejects non-boolean trace", async () => {
  const snapRef = {
    version: 1 as const,
    kind: "snapshot" as const,
    provider: "fake",
    scope: { authority: { kind: "account" as const, id: "one" }, partition: { region: "us-1" } },
    nativeId: "snap-1",
    ownership: "verified-created" as const,
  };

  // 1. Provider supporting restoreEnv: trace: true injects OTLP env; trace: false skips; non-boolean rejects.
  {
    const captured: Captured = {};
    const cloud = fakeCloud();

    const client = await Beachside.connect({
      adapter: makeAdapter(captured, { restoreEnv: true }),
      config: {},
      credentials: {},
      cloud: { url: DEFAULT_CLOUD_URL, token: orgToken, fetch: cloud.fetch, retries: 0 },
    });

    try {
      const snap = await client.snapshots.get(snapRef);

      const opFalse = await snap.submitRestore({ network: "internet", trace: false });
      const restoredFalse = await opFalse.wait();
      expect(restoredFalse.id).toBe("box-restored-1");
      expect(captured.restoreEnv).toBeUndefined();
      expect(cloud.getMintCount()).toBe(0);

      const opTrue = await snap.submitRestore({ network: "internet", trace: true });
      const restoredTrue = await opTrue.wait();
      expect(restoredTrue.id).toBe("box-restored-1");
      expect(captured.restoreEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
      expect(captured.restoreEnv?.OTEL_EXPORTER_OTLP_HEADERS).toBeDefined();
      expect(cloud.getMintCount()).toBe(1);

      const invalidRequest: Parameters<typeof snap.submitRestore>[0] = JSON.parse(
        JSON.stringify({ network: "internet", trace: "yes" }),
      );

      await expect(snap.submitRestore(invalidRequest)).rejects.toThrow("Invalid restore request");
    } finally {
      await client.close();
    }
  }

  // 2. Provider without restoreEnv: trace: true warns via onTraceWarning and does not inject env or mint.
  {
    const captured: Captured = {};
    const cloud = fakeCloud();
    const warnings: string[] = [];

    const client = await Beachside.connect({
      adapter: makeAdapter(captured, { restoreEnv: false }),
      config: {},
      credentials: {},
      cloud: {
        url: DEFAULT_CLOUD_URL,
        token: orgToken,
        fetch: cloud.fetch,
        retries: 0,
        onTraceWarning: (msg) => warnings.push(msg),
      },
    });

    try {
      const snap = await client.snapshots.get(snapRef);
      const op = await snap.submitRestore({ network: "internet", trace: true });
      const restored = await op.wait();
      expect(restored.id).toBe("box-restored-1");
      expect(captured.restoreEnv).toBeUndefined();
      expect(cloud.getMintCount()).toBe(0);
      expect(warnings).toEqual([
        "Tracing env skipped on restore: this provider does not support restore-time env; pass trace: true on exec() instead.",
      ]);
    } finally {
      await client.close();
    }
  }
});

test("snapshot.restore skips resolveTraceEnv when restore env is unsupported", async () => {
  const snapRef = {
    version: 1 as const,
    kind: "snapshot" as const,
    provider: "fake",
    scope: { authority: { kind: "account" as const, id: "one" }, partition: { region: "us-1" } },
    nativeId: "snap-1",
    ownership: "verified-created" as const,
  };

  // 1. Implicit default-on tracing: does not mint or emit restricted-network warnings.
  {
    const captured: Captured = {};
    const cloud = fakeCloud();
    const warnings: string[] = [];

    const client = await Beachside.connect({
      adapter: makeAdapter(captured, { restoreEnv: false }),
      config: {},
      credentials: {},
      cloud: {
        url: DEFAULT_CLOUD_URL,
        token: orgToken,
        fetch: cloud.fetch,
        retries: 0,
        onTraceWarning: (msg) => warnings.push(msg),
      },
    });

    try {
      const snap = await client.snapshots.get(snapRef);

      // recordedStartup: "skip" prevents applySetup's readSetupState() exec from auto-minting on internet.
      const restoredInternet = await snap.restore({
        network: "internet",
        recordedStartup: "skip",
      });

      expect(restoredInternet.id).toBe("box-restored-1");
      expect(captured.restoreEnv).toBeUndefined();
      expect(cloud.getMintCount()).toBe(0);
      expect(warnings).toEqual([]);
    } finally {
      await client.close();
    }
  }

  // 2. Explicit trace: true: does not mint, warns that restore-time env is unsupported, and omits restricted-network warning.
  {
    const captured: Captured = {};
    const cloud = fakeCloud();
    const warnings: string[] = [];

    const client = await Beachside.connect({
      adapter: makeAdapter(captured, { restoreEnv: false }),
      config: {},
      credentials: {},
      cloud: {
        url: DEFAULT_CLOUD_URL,
        token: orgToken,
        fetch: cloud.fetch,
        retries: 0,
        onTraceWarning: (msg) => warnings.push(msg),
      },
    });

    try {
      const snap = await client.snapshots.get(snapRef);

      const restoredInternet = await snap.restore({
        network: "internet",
        trace: true,
        recordedStartup: "skip",
      });

      expect(restoredInternet.id).toBe("box-restored-1");
      expect(captured.restoreEnv).toBeUndefined();
      expect(cloud.getMintCount()).toBe(0);
      expect(warnings).toEqual([
        "Tracing env skipped on restore: this provider does not support restore-time env; pass trace: true on exec() instead.",
      ]);

      warnings.length = 0;

      const restoredBlocked = await snap.restore({
        network: "blocked",
        trace: true,
        recordedStartup: "skip",
      });

      expect(restoredBlocked.id).toBe("box-restored-1");
      expect(captured.restoreEnv).toBeUndefined();
      expect(cloud.getMintCount()).toBe(0);
      expect(warnings).toEqual([
        "Tracing env skipped on restore: this provider does not support restore-time env; pass trace: true on exec() instead.",
      ]);
    } finally {
      await client.close();
    }
  }
});

test("resolveTracePolicy enforces unified precedence and status formatting for SDK and CLI", () => {
  // Local state store beats everything.
  expect(
    resolveTracePolicy({
      localState: true,
      flag: true,
      env: { BEACHSIDE_TRACES: "1" },
      signedIn: true,
    }),
  ).toMatchObject({ enabled: false, source: "local_state", reason: "local state store" });

  // Reporting off beats flag and env.
  expect(
    resolveTracePolicy({
      env: { BEACHSIDE_CLOUD_REPORTING: "0", BEACHSIDE_TRACES: "1" },
      flag: true,
      signedIn: true,
    }),
  ).toMatchObject({
    enabled: false,
    source: "reporting_off",
    reason: "BEACHSIDE_CLOUD_REPORTING=0",
  });

  expect(
    resolveTracePolicy({
      configReporting: false,
      flag: true,
      signedIn: true,
    }),
  ).toMatchObject({ enabled: false, source: "reporting_off", reason: "cloud.reporting=false" });

  // flag > env > profile > config > orgDefault > signed_out.
  expect(
    resolveTracePolicy({
      flag: false,
      env: { BEACHSIDE_TRACES: "1" },
      profileTrace: true,
      configTrace: true,
      orgDefault: true,
      signedIn: true,
    }),
  ).toMatchObject({ enabled: false, explicit: false, source: "flag", reason: "--no-trace" });

  expect(
    resolveTracePolicy({
      env: { BEACHSIDE_TRACES: "1" },
      profileTrace: false,
      configTrace: false,
      orgDefault: false,
      signedIn: true,
    }),
  ).toMatchObject({ enabled: true, explicit: true, source: "env", reason: "BEACHSIDE_TRACES" });

  expect(
    resolveTracePolicy({
      profileTrace: false,
      profileName: "dev",
      configTrace: true,
      orgDefault: true,
      signedIn: true,
    }),
  ).toMatchObject({ enabled: false, source: "profile", reason: "profile dev" });

  expect(
    resolveTracePolicy({
      configTrace: false,
      orgDefault: true,
      signedIn: true,
    }),
  ).toMatchObject({ enabled: false, source: "config", reason: "beachside.json" });

  expect(
    resolveTracePolicy({
      orgDefault: null,
      signedIn: true,
      userOtelEnv: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://byo.example" },
    }),
  ).toMatchObject({
    enabled: true,
    explicit: false,
    source: "org_default",
    customOtelBackoff: true,
    endpoint: `${DEFAULT_OTLP_ENDPOINT}/v1/traces`,
    host: "otlp.beachside.sh",
  });

  // Explicit tracing does not back off for BYO OTel env.
  expect(
    resolveTracePolicy({
      flag: true,
      signedIn: true,
      userOtelEnv: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://byo.example" },
    }),
  ).toMatchObject({ enabled: true, explicit: true, customOtelBackoff: false });

  expect(formatTraceUrl("https://cloud.beachsidecompute.com/", "my-org", "abc123")).toBe(
    "https://cloud.beachsidecompute.com/my-org/operations/traces/abc123",
  );

  expect(
    formatTraceStatus(
      {
        enabled: true,
        source: "org_default",
        reason: "org default",
        endpoint: `${DEFAULT_OTLP_ENDPOINT}/v1/traces`,
        host: "otlp.beachside.sh",
        reachable: true,
      },
      "doctor",
    ),
  ).toBe("traces       on (org default) · otlp.beachside.sh (reachable)");

  expect(disableTraceEnv({ KEEP: "1", OTEL_EXPORTER_OTLP_ENDPOINT: "https://old" })).toEqual({
    KEEP: "1",
    OTEL_SDK_DISABLED: "true",
    OTEL_EXPORTER_OTLP_ENDPOINT: "",
    OTEL_EXPORTER_OTLP_HEADERS: "",
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "",
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: "",
    TRACEPARENT: "",
  });

  const traceEnv = buildTraceEnv(ingestToken, undefined, DEFAULT_OTLP_ENDPOINT);

  expect(
    applyGuestTraceEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://byo" }, traceEnv, {
      explicit: false,
    }),
  ).toEqual({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://byo" });

  expect(
    applyGuestTraceEnv({ FOO: "bar" }, traceEnv, { explicit: false, sandboxHasCustomOtel: true }),
  ).toEqual({ FOO: "bar" });
});

test("cloud: { sync: false } decouples Cloud state sync from Cloud tracing", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();
  const statePaths: string[] = [];

  const wrappedFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.pathname.includes("/state/"))
        statePaths.push(`${init?.method ?? "GET"} ${url.pathname}`);

      return cloud.fetch(input, init);
    },
    { preconnect: () => {} },
  );

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      sync: false,
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: wrappedFetch,
      retries: 0,
    },
  });

  try {
    const box = await client.sandboxes.create({});
    await box.exec(["echo", "hi"]);
    await box.destroy();

    // Cloud state sync is OFF: no register/settle/delete writes to /state/.
    expect(statePaths).toEqual([]);
    // Cloud tracing is ON: guest OTLP env was minted and injected.
    expect(captured.createEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.createEnv?.OTEL_EXPORTER_OTLP_HEADERS).toBe(
      `Authorization=Bearer ${ingestToken}`,
    );
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(cloud.getMintCount()).toBeGreaterThanOrEqual(1);
  } finally {
    await client.close();
  }
});

test("cloud: { sync: false, client } uses injected StateClient and knownSandboxes / sandboxes.get({ cloud }) skip /fleet", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();

  const stateClient = new StateClient({
    url: DEFAULT_CLOUD_URL,
    org: "org_test",
    token: () => orgToken,
    fetch: cloud.fetch,
    retry: { attempts: 1 },
  });

  const knownRef = sandboxReference(
    "fake",
    { authority: { kind: "account", id: "one" }, partition: { region: "us-1" } },
    "box-known-1",
    { operation: "op_test", submission: "sub_test" },
  );

  const hintedRef = sandboxReference(
    "fake",
    { authority: { kind: "account", id: "one" }, partition: { region: "us-1" } },
    "box-hinted-2",
    { operation: "op_test", submission: "sub_test" },
  );

  const skippedRef = sandboxReference(
    "fake",
    { authority: { kind: "account", id: "one" }, partition: { region: "us-1" } },
    "box-orphan-3",
    { operation: "op_test", submission: "sub_test" },
  );

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      sync: false,
      client: stateClient,
      orgTraceDefault: true,
      knownSandboxes: [
        {
          reference: knownRef,
          cloudId: "sbx_00000000000000000101",
          name: "known-box",
          customOtel: true,
        },
      ],
    },
  });

  try {
    // 1. Pre-seeded via knownSandboxes: no /fleet scan, customOtel suppresses implicit exec trace env.
    const box1 = await client.sandboxes.get(knownRef);
    await box1.exec(["echo", "hello"]);
    expect(cloud.fleetQueries).toEqual([]);
    expect(captured.execEnv).toBeUndefined();

    // 2. Per-call cloud hint on sandboxes.get: no /fleet scan, mints with known sandboxId.
    const box2 = await client.sandboxes.get(hintedRef, {
      cloud: { id: "sbx_00000000000000000202", name: "hinted-box" },
    });

    await box2.exec(["echo", "world"]);
    expect(cloud.fleetQueries).toEqual([]);
    expect(cloud.mintBodies.some((body) => body.sandboxId === "sbx_00000000000000000202")).toBe(
      true,
    );

    // 3. Explicit cloud: false on sandboxes.get: skips /fleet scan for untracked sandbox.
    await client.sandboxes.get(skippedRef, { cloud: false });
    expect(cloud.fleetQueries).toEqual([]);
  } finally {
    await client.close();
  }
});

test("readCliCloudSession reads top-level trace from beachside.json so SDK honors config trace: false", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "beachside-sdk-cli-config-"));
  const configPath = join(tempDir, "beachside.json");

  try {
    await writeFile(
      configPath,
      JSON.stringify({
        trace: false,
        cloud: {
          url: DEFAULT_CLOUD_URL,
          token: orgToken,
          org: "org_test",
        },
      }),
    );

    const session = await readCliCloudSession(undefined, {
      BEACHSIDE_CONFIG: configPath,
      HOME: tempDir,
    });

    expect(session).toEqual({
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      org: "org_test",
      trace: false,
    });

    // When beachside.json has trace: false, SDK connect using that CLI session does not auto-trace.
    const prevConfig = process.env.BEACHSIDE_CONFIG;
    const prevToken = process.env.BEACHSIDE_TOKEN;
    const prevTraces = process.env.BEACHSIDE_TRACES;
    const prevCi = process.env.CI;
    const prevGha = process.env.GITHUB_ACTIONS;

    try {
      process.env.BEACHSIDE_CONFIG = configPath;
      delete process.env.BEACHSIDE_TOKEN;
      delete process.env.BEACHSIDE_TRACES;
      delete process.env.CI;
      delete process.env.GITHUB_ACTIONS;

      const captured: Captured = {};
      const cloud = fakeCloud();

      const client = await Beachside.connect({
        adapter: makeAdapter(captured),
        config: {},
        credentials: {},
        cloud: { fetch: cloud.fetch, retries: 0 },
      });

      try {
        const box = await client.sandboxes.create({});
        await box.exec(["echo", "untraced"]);
        expect(captured.createEnv).toBeUndefined();
        expect(captured.execEnv).toBeUndefined();
        expect(cloud.getMintCount()).toBe(0);
      } finally {
        await client.close();
      }
    } finally {
      if (prevConfig === undefined) delete process.env.BEACHSIDE_CONFIG;
      else process.env.BEACHSIDE_CONFIG = prevConfig;

      if (prevToken === undefined) delete process.env.BEACHSIDE_TOKEN;
      else process.env.BEACHSIDE_TOKEN = prevToken;

      if (prevTraces === undefined) delete process.env.BEACHSIDE_TRACES;
      else process.env.BEACHSIDE_TRACES = prevTraces;

      if (prevCi === undefined) delete process.env.CI;
      else process.env.CI = prevCi;

      if (prevGha === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = prevGha;
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("cloud.onTraceToken fires on mint and runSetup forwards per-call trace override", async () => {
  const captured: Captured = {};
  const cloud = fakeCloud();
  const observedTokens: string[] = [];

  const client = await Beachside.connect({
    adapter: makeAdapter(captured),
    config: {},
    credentials: {},
    cloud: {
      sync: false,
      url: DEFAULT_CLOUD_URL,
      token: orgToken,
      fetch: cloud.fetch,
      retries: 0,
      onTraceToken: (token) => observedTokens.push(token),
    },
  });

  try {
    const box = await client.sandboxes.create({ trace: false });
    expect(observedTokens).toEqual([]);

    // Explicit trace: true on runSetup overrides create({ trace: false }) and fires onTraceToken.
    await box.runSetup({ setup: ["echo traced"], record: false, trace: true });
    expect(observedTokens).toContain(ingestToken);
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_HEADERS).toBe(
      `Authorization=Bearer ${ingestToken}`,
    );

    // Explicit trace: false on runSetup injects disableTraceEnv.
    await box.runSetup({ setup: ["echo untraced"], record: false, trace: false });
    expect(captured.execEnv?.OTEL_SDK_DISABLED).toBe("true");
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("");
  } finally {
    await client.close();
  }
});
