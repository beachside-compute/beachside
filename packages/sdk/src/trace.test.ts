import { expect, test } from "bun:test";
import { z } from "zod";
import { defineAdapter, sandboxReference } from "@beachside/adapter";
import { Beachside, Image } from "./index";
import {
  DEFAULT_CLOUD_URL,
  DEFAULT_OTLP_ENDPOINT,
  generateTraceParent,
  restrictedNetworkWarning,
} from "./trace";

const orgToken = `bst_${"a".repeat(40)}`;
const ingestToken = `bsi_${"t".repeat(40)}`;
const traceparentPattern = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;

type Captured = {
  createEnv?: Record<string, string>;
  execEnv?: Record<string, string>;
  streamEnv?: Record<string, string>;
};

function makeAdapter(captured: Captured, options: { createEnv?: boolean } = {}) {
  const scope = { authority: { kind: "account", id: "one" }, partition: { region: "us-1" } };

  return defineAdapter({
    name: "fake",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect() {
      return {
        scope,
        defaultImage: { kind: "prepared" as const, value: "base" },
        supports: {
          images: ["prepared" as const],
          network: ["internet", "blocked"],
          lifetime: { minSeconds: 60, maxSeconds: 86_400 },
          ...(options.createEnv !== false && { createEnv: true }),
          exec: { commands: ["argv" as const, "shell" as const], maxOutputBytes: 1_048_576 },
        },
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
            stdin: "closed" as const,
            execCapture: "bytes" as const,
            sustainedOutput: true,
          },
          async start(input) {
            captured.streamEnv = input.env ? { ...input.env } : undefined;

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

function fakeCloud(options: { mintStatus?: number; traceDefault?: boolean } = {}) {
  const mintBodies: unknown[] = [];
  let mintCount = 0;

  const customFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);

    if (url.pathname === "/api/token")
      return Response.json({
        org: { id: "org_test", slug: "test-org", name: "Test Org" },
        role: "developer",
        name: "ci",
        ...(options.traceDefault !== undefined && { traceDefault: options.traceDefault }),
      });

    if (url.pathname === "/api/orgs/org_test/traces/tokens" && init?.method === "POST") {
      mintCount++;
      mintBodies.push(init.body ? JSON.parse(String(init.body)) : null);

      if (options.mintStatus && options.mintStatus >= 400)
        return Response.json(
          { error: { code: "forbidden", message: "Mint refused." } },
          { status: options.mintStatus },
        );

      return Response.json(
        {
          id: `trc_${mintCount}`,
          token: ingestToken,
          sandboxId: "sbx_test",
          expiresAt: "2030-01-01T00:00:00.000Z",
        },
        { status: 201 },
      );
    }

    if (url.pathname.startsWith("/api/orgs/org_test/state/"))
      return Response.json({ id: "sbx_cloud_1", version: "1" });

    return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
  };

  return { fetch: customFetch, mintBodies, getMintCount: () => mintCount };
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
  expect(cloud.getMintCount()).toBe(1);
  expect(cloud.mintBodies[0]).toMatchObject({ ttlSeconds: 1800 });
  expect(captured.createEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
  expect(captured.createEnv?.OTEL_EXPORTER_OTLP_HEADERS).toBe(
    `Authorization=Bearer ${ingestToken}`,
  );
  expect(captured.createEnv?.TRACEPARENT).toMatch(traceparentPattern);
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
      `Authorization=Bearer ${ingestToken}`,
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
      `Authorization=Bearer ${ingestToken}`,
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
    // Plain create() without trace: true still injects guest OTLP env automatically.
    const box = await client.sandboxes.create({ network: "internet" });
    expect(captured.createEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.createEnv?.OTEL_EXPORTER_OTLP_HEADERS).toBe(
      `Authorization=Bearer ${ingestToken}`,
    );
    expect(captured.createEnv?.TRACEPARENT).toMatch(traceparentPattern);

    // Argv shorthand exec(["echo", "hi"]) also injects guest OTLP env automatically.
    await box.exec(["echo", "hi"]);
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(DEFAULT_OTLP_ENDPOINT);
    expect(captured.execEnv?.TRACEPARENT).toMatch(traceparentPattern);

    // trace: false on exec scrubs OTLP env vars.
    await box.exec({ command: { kind: "argv", argv: ["echo", "quiet"] }, trace: false });
    expect(captured.execEnv?.OTEL_SDK_DISABLED).toBe("true");
    expect(captured.execEnv?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("");
    expect(captured.execEnv?.TRACEPARENT).toBe("");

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
