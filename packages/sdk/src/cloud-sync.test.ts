import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  bindAdapter,
  defineAdapter,
  Preserve,
  sandboxReference,
  type SandboxReference,
} from "@beachside/adapter";
import { Beachside, BeachsideError, Image, SandboxCleanupError, diagnosticContext } from "./index";
import { CloudSync, cloudSync, readCliCloudSession } from "./cloud-sync";
import {
  BuiltInTracer,
  ObservedSandboxRecord,
  StateClient,
  StateRecordPayload,
  createGitHubOidcTokenProvider,
  fleetStatus,
  markSandboxUntracked,
  observedReference,
  sandboxUsage,
  trackSandboxHandle,
  trackedSandboxInfo,
  type CloudRetryEvent,
} from "./reporting";

const apiToken = `bst_${"a".repeat(40)}`;

/** One log for provider and cloud calls, so their order shows. */
let log: string[] = [];

/** Records sent to the cloud, in order. */
let records: {
  status: string;
  name: string;
  labels: Record<string, string>;
  resources?: { vcpus: number; memoryMiB: number };
  region?: string;
  reference?: { nativeId: string; receipt?: string } | null;
}[] = [];

/** What the fake provider's inspect answers with. */
let inspecting: "known" | "unknown" | "fail" = "known";

/** How the fake cloud fails: every call, only confirms, suspend/resume writes, deletes, token, or forbidden. */
let failing: "none" | "all" | "confirm" | "suspend" | "resume" | "delete" | "token" | "forbidden" =
  "none";

/** Active rows stored in the fake cloud, keyed by pathname. */
let storedRows: Map<string, { id: string; record: StateRecordPayload; version: string }>;
let rowSeq = 0;

/** If-Match headers sent on PUT/DELETE calls, in order. */
let sentIfMatch: (string | null)[];

/** How POST /api/auth/github-oidc answers during OIDC tests. */
let oidcMode: "ok" | "not_trusted" | "not_found" | "ambiguous" | "hang" = "ok";
let oidcExchanges = 0;

/** A fixture observation of the sandbox in `state`. */
function observed(reference: SandboxReference, state: "running" | "suspended") {
  return {
    reference,
    state,
    nativeState: state,
    observedAt: new Date(0).toISOString(),
    expires: { status: "unknown" as const, reason: "fixture" },
    idleStop: { status: "unknown" as const, reason: "fixture" },
    retention: { status: "unknown" as const, reason: "fixture" },
    execution: { status: "unknown" as const, reason: "fixture" },
  };
}

const adapter = defineAdapter({
  name: "fake",
  config: z.strictObject({
    resources: z.strictObject({ vcpus: z.number(), memoryMiB: z.number() }).optional(),
    region: z.string().optional(),
    partition: z.record(z.string(), z.string()).optional(),
  }),
  credentials: z.strictObject({}),
  async connect({ config }) {
    let next = 0;

    const scope = {
      authority: { kind: "account", id: "one" },
      partition: config.partition ?? { region: "eu-1" },
    };

    return {
      scope,
      supports: { images: ["prepared"], network: ["blocked"] },
      async create(_input, ctx) {
        log.push("provider create");
        const id = `box-${++next}`;

        const reference = sandboxReference("fake", scope, id, {
          operation: ctx.operationId,
          submission: ctx.submissionId,
        });

        return { id, reference, state: "running" as const };
      },
      async reopen(reference) {
        return observed(reference, "running");
      },
      async inspect(box) {
        if (inspecting === "fail") throw new Error("inspect failed");

        return {
          id: box.id,
          state: "running" as const,
          resources:
            inspecting === "known"
              ? { status: "known" as const, value: { vcpus: 2, memoryMiB: 4096 } }
              : { status: "unknown" as const, reason: "fixture" },
        };
      },
      suspend: {
        async prepare(input) {
          return {
            ...input,
            intent: { action: "suspend" as const, preserve: Preserve.FILESYSTEM },
          };
        },
        async submit(input) {
          log.push("provider suspend");

          return {
            reference: input.sandbox.reference,
            preserve: Preserve.FILESYSTEM,
            processes: "terminated" as const,
            connections: "dropped" as const,
            observation: observed(input.sandbox.reference, "suspended"),
          };
        },
      },
      resume: {
        async prepare(input) {
          return { ...input, intent: { action: "resume" as const } };
        },
        async submit(input) {
          log.push("provider resume");

          return {
            reference: input.sandbox.reference,
            execution: "fresh" as const,
            executionIdentity: { status: "unknown" as const, reason: "fixture" },
            connections: "dropped" as const,
            observation: observed(input.sandbox.reference, "running"),
          };
        },
      },
      async destroy() {
        log.push("provider destroy");

        return { computeStopped: true, retainedResources: [] };
      },
    };
  },
});

const Sent = z.object({
  record: z.object({
    status: z.string(),
    name: z.string(),
    labels: z.record(z.string(), z.string()),
    resources: z.object({ vcpus: z.number(), memoryMiB: z.number() }).optional(),
    region: z.string().optional(),
    reference: z
      .object({ nativeId: z.string(), receipt: z.string().optional() })
      .nullable()
      .optional(),
  }),
});

const cloudFetch: typeof fetch = Object.assign(
  async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";

    if (url.origin === "https://oidc.github.test") {
      log.push(`github-oidc GET ${url.searchParams.get("audience")}`);

      if (oidcMode === "hang")
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });

      return Response.json({ value: "gh-oidc-jwt" });
    }

    const parsedBody = init.body ? JSON.parse(String(init.body)) : null;
    const sent = parsedBody ? Sent.safeParse(parsedBody).data?.record : undefined;

    const rawRecord = parsedBody
      ? z.object({ record: StateRecordPayload }).safeParse(parsedBody).data?.record
      : undefined;

    if (url.pathname.endsWith("/operations") && method === "POST")
      return new Response(null, { status: 202 });

    const headers = new Headers(init.headers);
    log.push(`cloud ${method} ${url.pathname.replace("/api/orgs/org_one/state/sandbox", "")}`);

    if (
      failing === "all" ||
      (failing === "confirm" && method === "PUT" && sent?.status === "created") ||
      (failing === "suspend" && method === "PUT" && sent?.status === "suspended") ||
      (failing === "resume" && method === "PUT" && sent?.status === "created") ||
      (failing === "delete" && method === "DELETE")
    )
      throw new TypeError("connection refused");

    if (url.pathname === "/api/auth/github-oidc") {
      oidcExchanges++;

      if (oidcMode === "not_trusted")
        return Response.json(
          { error: { code: "workflow_not_trusted", message: "Workflow is not trusted." } },
          { status: 403 },
        );

      if (oidcMode === "not_found")
        return Response.json(
          { error: { code: "not_found", message: "There is no such org." } },
          { status: 404 },
        );

      if (oidcMode === "ambiguous")
        return Response.json(
          { error: { code: "ambiguous_org", message: "Multiple orgs match." } },
          { status: 409 },
        );

      return Response.json({
        token: "bsw_workflow_token_test",
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        org: { id: "org_one", slug: "one", name: "One" },
        role: "developer",
        integrations: ["openrouter"],
        workflow: {
          repository: "acme/web",
          workflowRef: "acme/web/.github/workflows/ci.yml@refs/heads/main",
          workflowPath: ".github/workflows/ci.yml",
          ref: "refs/heads/main",
          event: "push",
          runId: "999",
        },
      });
    }

    if (failing === "token" && url.pathname !== "/api/token")
      return Response.json({ error: { code: "unauthenticated" } }, { status: 401 });

    if (failing === "forbidden" && url.pathname !== "/api/token")
      return Response.json(
        { error: { code: "forbidden", message: "missing role" } },
        { status: 403 },
      );

    if (url.pathname === "/api/token")
      return Response.json({
        org: { id: "org_one", slug: "one", name: "One" },
        role: "developer",
        name: "ci",
      });

    if (method === "GET") {
      const existing = storedRows.get(url.pathname);

      if (!existing)
        return Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 });

      return Response.json(existing);
    }

    if (method === "DELETE") {
      const ifMatch = headers.get("if-match");
      sentIfMatch.push(ifMatch);
      const existing = storedRows.get(url.pathname);

      if (!existing) return new Response(null, { status: 204 });

      if (ifMatch && existing.version !== ifMatch)
        return Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 });

      storedRows.delete(url.pathname);

      return new Response(null, { status: 204 });
    }

    if (method === "PUT") {
      const ifNoneMatch = headers.get("if-none-match") === "*";
      const ifMatch = headers.get("if-match");
      sentIfMatch.push(ifMatch);
      const existing = storedRows.get(url.pathname);

      if (ifNoneMatch && existing)
        return Response.json({ error: { code: "conflict", message: "taken" } }, { status: 409 });

      if (ifMatch && (!existing || existing.version !== ifMatch))
        return Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 });

      if (sent) records.push(sent);
      rowSeq++;
      const id = existing?.id ?? `sbx_${String(rowSeq).padStart(20, "0")}`;
      const version = `v${rowSeq}`;

      if (sent?.status === "failed") {
        storedRows.delete(url.pathname);
      } else if (rawRecord) {
        storedRows.set(url.pathname, { id, record: rawRecord, version });
      }

      return Response.json({ id, version }, { status: existing ? 200 : 201 });
    }

    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  },
  { preconnect: fetch.preconnect },
);

const base = { environment: Image.prepared("base") };

let retries: CloudRetryEvent[];

function connect(
  cloud: false | { url?: string; token?: string; org?: string; githubActionsOidc?: boolean } = {
    token: apiToken,
  },
  config: {
    resources?: { vcpus: number; memoryMiB: number };
    region?: string;
    partition?: Record<string, string>;
  } = {},
) {
  return Beachside.connect({
    adapter,
    config,
    credentials: {},
    cloud: cloud && {
      traces: false,
      operations: false,
      ...cloud,
      timeoutMs: 200,
      fetch: cloudFetch,
      onRetry: (event) => retries.push(event),
    },
  });
}

/** The error a create failed with. */
async function refusal<T>(create: Promise<T>): Promise<BeachsideError> {
  try {
    await create;
  } catch (cause) {
    if (cause instanceof BeachsideError) return cause;
    throw cause;
  }

  throw new Error("expected the create to fail");
}

let savedBeachsideConfig: string | undefined;

beforeEach(() => {
  savedBeachsideConfig = process.env.BEACHSIDE_CONFIG;
  process.env.BEACHSIDE_CONFIG = "/nonexistent-beachside-test-config.json";
  log = [];
  records = [];
  storedRows = new Map();
  rowSeq = 0;
  sentIfMatch = [];
  failing = "none";
  inspecting = "known";
  oidcMode = "ok";
  oidcExchanges = 0;
  retries = [];
});

afterEach(() => {
  if (savedBeachsideConfig === undefined) delete process.env.BEACHSIDE_CONFIG;
  else process.env.BEACHSIDE_CONFIG = savedBeachsideConfig;
  delete process.env.BEACHSIDE_TOKEN;
  delete process.env.BEACHSIDE_ORG;
  delete process.env.BEACHSIDE_CLOUD;
  delete process.env.BEACHSIDE_CLOUD_REPORTING;
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
});

test("without a token, or with sync off, nothing is sent", async () => {
  for (const options of [{}, false as const]) {
    const client = await connect(options);
    await (await client.sandboxes.create(base)).destroy();
    await client.close();
  }

  process.env.BEACHSIDE_TOKEN = apiToken;
  process.env.BEACHSIDE_CLOUD_REPORTING = "0";
  const off = await connect({});
  await (await off.sandboxes.create(base)).destroy();
  await off.close();

  expect(log.filter((entry) => entry.startsWith("cloud"))).toEqual([]);
});

test("register first at :ref = name, then create, CAS confirm, pre-check, and delete after destroy", async () => {
  process.env.BEACHSIDE_TOKEN = apiToken;
  const client = await connect({});
  const box = await client.sandboxes.create({ ...base, labels: { team: "a" } });
  await box.destroy();
  await client.close();

  const name = records[0]?.name;

  expect(name).toMatch(/^sdk-[0-9a-z]{8}$/);
  expect(log).toEqual([
    "cloud GET /api/token",
    `cloud PUT /${name}`,
    "provider create",
    `cloud PUT /${name}`,
    `cloud GET /${name}`,
    "provider destroy",
    `cloud DELETE /${name}`,
  ]);
  expect(sentIfMatch).toEqual([null, "v1", "v2"]);
  expect(records).toMatchObject([
    { status: "creating", labels: { team: "a" } },
    { status: "created", resources: { vcpus: 2, memoryMiB: 4096 }, region: "eu-1" },
  ]);
  expect("id" in (records[0] ?? {})).toBe(false);
});

test("a confirmed suspend sends suspended and a resume sends created, with the current reference", async () => {
  const client = await connect();
  const box = await client.sandboxes.create(base);
  records = [];
  await box.suspend();
  await box.resume();
  await client.close();

  expect(log.filter((entry) => entry.startsWith("provider ")).slice(-2)).toEqual([
    "provider suspend",
    "provider resume",
  ]);
  expect(records).toMatchObject([
    { status: "suspended", resources: { vcpus: 2, memoryMiB: 4096 }, region: "eu-1" },
    { status: "created", resources: { vcpus: 2, memoryMiB: 4096 }, region: "eu-1" },
  ]);
  expect(box.reference?.receipt).toBeTruthy();
  expect(records.map((record) => record.reference?.nativeId)).toEqual([box.id, box.id]);
  expect(records.map((record) => record.reference?.receipt)).toEqual([
    box.reference?.receipt,
    box.reference?.receipt,
  ]);
});

test("the requested size is sent when the sandbox's own is unknown or cannot be read", async () => {
  for (const mode of ["unknown", "fail"] as const) {
    inspecting = mode;
    records = [];
    const sized = await connect(undefined, { resources: { vcpus: 4, memoryMiB: 8192 } });
    await sized.sandboxes.create(base);
    await sized.close();

    expect(records[1]).toMatchObject({
      status: "created",
      resources: { vcpus: 4, memoryMiB: 8192 },
    });
  }

  records = [];

  const bound = await Beachside.connect(
    bindAdapter(adapter, { resources: { vcpus: 1, memoryMiB: 2048 } }, {}),
    { cloud: { token: apiToken, timeoutMs: 200, fetch: cloudFetch } },
  );

  await bound.sandboxes.create(base);
  await bound.close();

  expect(records[1]).toMatchObject({ status: "created", resources: { vcpus: 1, memoryMiB: 2048 } });

  records = [];
  const unsized = await connect();

  await unsized.sandboxes.create(base);
  await unsized.close();

  expect(records[1]?.status).toBe("created");
  expect(records[1]?.resources).toBeUndefined();
});

test("the region comes from the reference, boxd's zone, the create request, then the config", async () => {
  const cases = [
    { config: { partition: { zone: "fra1" } }, input: {}, region: "fra1" },
    { config: { partition: { region: "" }, region: "cfg-1" }, input: {}, region: "cfg-1" },
    { config: { partition: {}, region: "cfg-1" }, input: { region: "req-1" }, region: "req-1" },
  ];

  for (const { config, input, region } of cases) {
    records = [];
    const client = await connect(undefined, config);
    await client.sandboxes.create({ ...base, ...input });
    await client.close();

    expect(records[1]).toMatchObject({ status: "created", region });
  }
});

test("a requested size with extra keys still counts; sizes beyond the cloud's limits do not", async () => {
  const loose = defineAdapter({ ...adapter, config: z.looseObject({}) });
  const bound = bindAdapter(loose, { resources: { vcpus: 1, memoryMiB: 2048, diskMiB: 10 } }, {});

  expect(bound.resources).toEqual({ vcpus: 1, memoryMiB: 2048 });
  expect(sandboxUsage({ requested: { vcpus: 8192, memoryMiB: 1024 } })).toEqual({});
  expect(sandboxUsage({ requested: { vcpus: 1, memoryMiB: 128 * 1024 * 1024 } })).toEqual({});
  expect(fleetStatus("suspended")).toBe("sleeping");
});

test("unreachable or refusing Cloud fails suspend, resume, and destroy before touching the provider", async () => {
  const client = await connect();
  const box = await client.sandboxes.create(base);

  // 1. Transient Cloud outage fails with effect: 'none', retryable: true before provider calls.
  failing = "all";
  log = [];

  for (const op of [() => box.suspend(), () => box.resume(), () => box.destroy()]) {
    const error = await refusal(op());

    expect(error).toMatchObject({ code: "UNAVAILABLE", effect: "none", retryable: true });
    expect(log.some((entry) => entry.startsWith("provider "))).toBe(false);
  }

  // 2. Permanent Cloud refusals fail immediately with effect: 'none', retryable: false.
  failing = "token";
  log = [];
  retries = [];
  const unauthSuspend = await refusal(box.suspend());
  expect(unauthSuspend).toMatchObject({
    code: "UNAUTHENTICATED",
    effect: "none",
    retryable: false,
  });
  expect(retries).toEqual([]);
  expect(log.some((entry) => entry.startsWith("provider "))).toBe(false);

  failing = "forbidden";
  log = [];
  const forbiddenDestroy = await refusal(box.destroy());
  expect(forbiddenDestroy).toMatchObject({ code: "FORBIDDEN", effect: "none", retryable: false });
  expect(log.some((entry) => entry.startsWith("provider "))).toBe(false);

  // 3. Missing Cloud record (404) rejects suspend/resume with NOT_FOUND before provider,
  //    while destroy still cleans up provider compute cleanly.
  failing = "none";
  storedRows.clear();
  log = [];

  const missingSuspend = await refusal(box.suspend());
  expect(missingSuspend).toMatchObject({ code: "NOT_FOUND", effect: "none", retryable: false });
  expect(log.some((entry) => entry.startsWith("provider "))).toBe(false);

  const missingResume = await refusal(box.resume());
  expect(missingResume).toMatchObject({ code: "NOT_FOUND", effect: "none", retryable: false });
  expect(log.some((entry) => entry.startsWith("provider "))).toBe(false);

  await box.destroy();
  expect(log).toContain("provider destroy");
  expect(log.some((entry) => entry.startsWith("cloud DELETE"))).toBe(false);

  await client.close();
});

test("a cloud that cannot be reached fails the create before the provider, with retries", async () => {
  failing = "all";
  const client = await connect();
  const error = await refusal(client.sandboxes.create(base));

  expect(error).toMatchObject({ code: "UNAVAILABLE", effect: "none", retryable: true });
  expect(error.message).toContain("unreachable after 3 tries");
  expect(retries.map((event) => event.attempt)).toEqual([2, 3]);
  expect(log.includes("provider create")).toBe(false);
  await client.close();
});

test("a refused token fails at once, with no retries", async () => {
  const client = await connect();
  failing = "token";

  expect(await refusal(client.sandboxes.create(base))).toMatchObject({
    code: "UNAUTHENTICATED",
    effect: "none",
    retryable: false,
  });
  expect(retries).toEqual([]);
  expect(log).toEqual(["cloud GET /api/token", expect.stringMatching(/^cloud PUT/)]);
  await client.close();
});

test("post-provider Cloud write failures throw CLOUD_WRITE_FAILED with effect applied, retryable false, and reference", async () => {
  const client = await connect();

  // 1. Create succeeded at provider, confirm PUT failed.
  failing = "confirm";
  const createErr = await refusal(client.sandboxes.create({ ...base, name: "confirm-fail" }));

  expect(createErr).toMatchObject({
    code: "CLOUD_WRITE_FAILED",
    effect: "applied",
    retryable: false,
  });
  expect(createErr.message).toContain("confirm-fail");
  expect(createErr.message).toContain("do not blindly retry");
  expect(createErr.reference?.kind).toBe("create");
  expect(createErr.reference?.sandboxId).toBe("box-1");
  expect(createErr.reference?.sandboxReference?.nativeId).toBe("box-1");
  expect(diagnosticContext(createErr).recoveryAvailable).toBe(true);
  expect((await client.recover(createErr.reference!)).reference.kind).toBe("create");

  // 2. Suspend succeeded at provider, suspend PUT failed.
  failing = "none";
  const box = await client.sandboxes.create({ ...base, name: "lifecycle-fail" });
  failing = "suspend";
  const suspendErr = await refusal(box.suspend());

  expect(suspendErr).toMatchObject({
    code: "CLOUD_WRITE_FAILED",
    effect: "applied",
    retryable: false,
  });
  expect(suspendErr.message).toContain("suspended");
  expect(suspendErr.message).toContain("lifecycle-fail");
  expect(suspendErr.reference?.kind).toBe("sandbox_suspend");
  expect(suspendErr.reference?.sandboxReference?.nativeId).toBe(box.id);
  expect(diagnosticContext(suspendErr).recoveryAvailable).toBe(true);
  expect((await client.recover(suspendErr.reference!)).reference.kind).toBe("sandbox_suspend");

  // 3. Resume succeeded at provider, resume PUT failed (after successful suspend).
  failing = "none";
  await box.suspend();
  failing = "resume";
  const resumeErr = await refusal(box.resume());

  expect(resumeErr).toMatchObject({
    code: "CLOUD_WRITE_FAILED",
    effect: "applied",
    retryable: false,
  });
  expect(resumeErr.message).toContain("resumed");
  expect(resumeErr.reference?.kind).toBe("sandbox_resume");
  expect(resumeErr.reference?.sandboxReference?.nativeId).toBe(box.id);
  expect(diagnosticContext(resumeErr).recoveryAvailable).toBe(true);
  expect((await client.recover(resumeErr.reference!)).reference.kind).toBe("sandbox_resume");

  // 4. Destroy succeeded at provider, DELETE failed.
  failing = "delete";
  log = [];
  const destroyErr = await refusal(box.destroy());

  expect(log).toContain("provider destroy");
  expect(destroyErr).toMatchObject({
    code: "CLOUD_WRITE_FAILED",
    effect: "applied",
    retryable: false,
  });
  expect(destroyErr.message).toContain("beachside rm --force lifecycle-fail");
  expect(destroyErr.reference?.kind).toBe("destroy");
  expect(destroyErr.reference?.sandboxReference?.nativeId).toBe(box.id);
  expect(diagnosticContext(destroyErr).recoveryAvailable).toBe(true);
  expect((await client.recover(destroyErr.reference!)).reference.kind).toBe("destroy");

  await client.close();
});

test("a provider refusal settles the creating record to failed and frees the name for reuse", async () => {
  const client = await connect();

  // This adapter cannot set sandbox-wide env, so it refuses before any effect.
  await refusal(client.sandboxes.create({ ...base, name: "reusable-box", env: { A: "1" } }));

  expect(records.at(-1)).toMatchObject({ name: "reusable-box", status: "failed" });

  // Name was freed when settled to failed.
  const box = await client.sandboxes.create({ ...base, name: "reusable-box" });
  await box.destroy();
  await client.close();
});

test("caller-chosen name on create validates format, detects taken names before provider, and allows reuse after destroy", async () => {
  const client = await connect();

  // Invalid names fail locally before any Cloud or provider call.
  log = [];
  const invalid = await refusal(client.sandboxes.create({ ...base, name: "Bad_Name!" }));
  expect(invalid).toMatchObject({ code: "INVALID_ARGUMENT", effect: "none", retryable: false });
  expect(log).toEqual([]);

  // Valid caller-chosen name is used as both :ref and record.name.
  const first = await client.sandboxes.create({ ...base, name: "api-worker-1" });
  expect(log).toContain("cloud PUT /api-worker-1");
  expect(storedRows.get("/api/orgs/org_one/state/sandbox/api-worker-1")?.record.name).toBe(
    "api-worker-1",
  );

  // Duplicate active name fails with CONFLICT, effect: 'none', retryable: false before provider.
  log = [];
  const taken = await refusal(client.sandboxes.create({ ...base, name: "api-worker-1" }));
  expect(taken).toMatchObject({ code: "CONFLICT", effect: "none", retryable: false });
  expect(taken.message).toContain("api-worker-1");
  expect(log.includes("provider create")).toBe(false);

  // After destroy, the name is freed and reusable.
  await first.destroy();
  const second = await client.sandboxes.create({ ...base, name: "api-worker-1" });
  await second.destroy();
  await client.close();
});

test("omitting name ignores labels['beachside.name'] and auto-generates sdk-<rand>", async () => {
  const client = await connect();

  const box = await client.sandboxes.create({
    ...base,
    labels: { "beachside.name": "foo" },
  });

  expect(storedRows.has("/api/orgs/org_one/state/sandbox/foo")).toBe(false);
  expect([...storedRows.keys()]).toEqual([
    expect.stringMatching(/^\/api\/orgs\/org_one\/state\/sandbox\/sdk-[0-9a-z]{8}$/),
  ]);

  await box.destroy();
  await client.close();
});

test("destroy handles concurrent CAS edits safely and leaves replacement sandboxes untouched", async () => {
  const client = await connect();

  // Case 1: another writer bumps the version on the SAME sandbox before destroy DELETE.
  const box = await client.sandboxes.create({ ...base, name: "cas-box" });
  const key = "/api/orgs/org_one/state/sandbox/cas-box";
  const customRow = { ...storedRows.get(key)! };
  let bumpedOnce = false;
  let deleteAttempts = 0;

  const conflictFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";

      if (url.pathname === "/api/token") {
        return Response.json({
          org: { id: "org_one", slug: "one", name: "One" },
          role: "developer",
          name: "ci",
        });
      }

      if (url.pathname === key && method === "GET") {
        return Response.json(customRow);
      }

      if (url.pathname === key && method === "DELETE") {
        deleteAttempts++;
        const ifMatch = new Headers(init.headers).get("if-match");

        if (!bumpedOnce) {
          bumpedOnce = true;
          customRow.version = "v99";

          return Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 });
        }

        if (ifMatch !== customRow.version) {
          return Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 });
        }

        return new Response(null, { status: 204 });
      }

      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const client2 = await Beachside.connect({
    adapter,
    config: {},
    credentials: {},
    cloud: {
      token: apiToken,
      trace: false,
      timeoutMs: 200,
      fetch: conflictFetch,
      knownSandboxes: [
        { reference: box.reference!, cloudId: customRow.id, ref: "cas-box", name: "cas-box" },
      ],
    },
  });

  const reopened = await client2.sandboxes.get(box.reference!);
  await reopened.destroy();

  // First DELETE hit 409 (stale), re-read verified same cloudId, second DELETE succeeded with v99.
  expect(deleteAttempts).toBe(2);
  await client2.close();

  // Case 2: `:ref` now holds a replacement sandbox with a different Cloud id (`current.id !== entry.id`).
  const oldBox = await client.sandboxes.create({ ...base, name: "cas-replace" });
  const replaceKey = "/api/orgs/org_one/state/sandbox/cas-replace";
  const originalReplaceRow = { ...storedRows.get(replaceKey)! };
  const replacementId = "sbx_replacement000000001";
  let activeReplaceRow = { ...originalReplaceRow };
  let replaceDeleteAttempts = 0;
  let replaceGetCount = 0;
  let replacementDeleted = false;

  const replacementFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";

      if (url.pathname === "/api/token") {
        return Response.json({
          org: { id: "org_one", slug: "one", name: "One" },
          role: "developer",
          name: "ci",
        });
      }

      if (url.pathname === replaceKey && method === "GET") {
        replaceGetCount++;

        return Response.json(activeReplaceRow);
      }

      if (url.pathname === replaceKey && method === "DELETE") {
        replaceDeleteAttempts++;

        if (replaceDeleteAttempts === 1) {
          // Simulate a replacement sandbox taking over `:ref` with a new Cloud id and version.
          activeReplaceRow = {
            ...activeReplaceRow,
            id: replacementId,
            version: "v-replacement",
          };

          return Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 });
        }

        replacementDeleted = true;

        return new Response(null, { status: 204 });
      }

      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const client3 = await Beachside.connect({
    adapter,
    config: {},
    credentials: {},
    cloud: {
      token: apiToken,
      trace: false,
      timeoutMs: 200,
      fetch: replacementFetch,
      knownSandboxes: [
        {
          reference: oldBox.reference!,
          cloudId: originalReplaceRow.id,
          ref: "cas-replace",
          name: "cas-replace",
        },
      ],
    },
  });

  const reopenedOld = await client3.sandboxes.get(oldBox.reference!);
  await reopenedOld.destroy();

  // First DELETE hit 409, re-read saw a different Cloud id and returned early without a second DELETE.
  expect(replaceDeleteAttempts).toBe(1);
  expect(replaceGetCount).toBe(2);
  expect(replacementDeleted).toBe(false);
  expect(activeReplaceRow.id).toBe(replacementId);

  await client3.close();
  await client.close();
});

test("sandboxes.with deletes the record after its cleanup", async () => {
  const client = await connect();
  await client.sandboxes.with(base, async () => "done");
  await client.close();

  expect(log.slice(-2)).toEqual([
    "provider destroy",
    expect.stringMatching(/^cloud DELETE \/sdk-/),
  ]);
});

test("sandboxes.with wraps Cloud delete failure in SandboxCleanupError and preserves callbackOutcome", async () => {
  const client = await connect();

  // 1. Callback succeeds, provider destroy succeeds, Cloud DELETE fails.
  const successErr = await refusal(
    client.sandboxes.with(base, async () => {
      failing = "delete";

      return "work-result";
    }),
  );

  expect(successErr).toBeInstanceOf(SandboxCleanupError);

  if (!(successErr instanceof SandboxCleanupError)) throw new Error("expected SandboxCleanupError");
  expect(successErr.code).toBe("SANDBOX_CLEANUP_FAILED");
  expect(successErr.effect).toBe("applied");
  expect(successErr.retryable).toBe(false);
  expect(successErr.callbackOutcome).toEqual({ status: "completed", value: "work-result" });
  expect(successErr.cleanupError).toMatchObject({
    code: "CLOUD_WRITE_FAILED",
    effect: "applied",
    retryable: false,
  });
  expect(successErr.cleanupOperation).toBeDefined();
  expect(successErr.reference?.kind).toBe("destroy");

  // 2. Callback throws, provider destroy succeeds, Cloud DELETE fails — caller error is preserved.
  failing = "none";
  const workError = new Error("callback boom");

  const failedErr = await refusal(
    client.sandboxes.with(base, async () => {
      failing = "delete";
      throw workError;
    }),
  );

  expect(failedErr).toBeInstanceOf(SandboxCleanupError);

  if (!(failedErr instanceof SandboxCleanupError)) throw new Error("expected SandboxCleanupError");
  expect(failedErr.code).toBe("SANDBOX_CLEANUP_FAILED");
  expect(failedErr.effect).toBe("applied");
  expect(failedErr.retryable).toBe(false);
  expect(failedErr.callbackOutcome).toEqual({ status: "failed", error: workError });
  expect(failedErr.cleanupError).toMatchObject({
    code: "CLOUD_WRITE_FAILED",
    effect: "applied",
    retryable: false,
  });
  expect(failedErr.cleanupOperation).toBeDefined();
  expect(failedErr.reference?.kind).toBe("destroy");

  await client.close();
});

test("a handle reopened by reference deletes the record on destroy", async () => {
  process.env.BEACHSIDE_TOKEN = apiToken;
  const client = await connect({});
  const box = await client.sandboxes.create({ ...base, name: "reopen-del" });
  const reopened = await client.sandboxes.get(box.reference!);
  await reopened.destroy();
  await client.close();

  expect(log.at(-1)).toBe("cloud DELETE /reopen-del");
});

test("an abandoned create registers nothing", async () => {
  process.env.BEACHSIDE_TOKEN = apiToken;
  const client = await connect({});
  const stopped = new AbortController();
  stopped.abort();
  const error = await refusal(client.sandboxes.create(base, { signal: stopped.signal }));
  await client.close();

  expect(error.code).toBe("WAIT_ABORTED");
  expect(log.filter((entry) => entry.includes("PUT") || entry.startsWith("provider"))).toEqual([]);
});

test("GitHub Actions OIDC with explicit cloud options activates trusted workflows and fails loudly when untrusted", async () => {
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://oidc.github.test/token";
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "gh-req-token";

  // Trusted workflow with explicit `cloud: { ... }` activates Cloud sync seamlessly.
  const trusted = await connect({});
  const box = await trusted.sandboxes.create(base);
  await box.destroy();
  await trusted.close();

  expect(oidcExchanges).toBe(1);
  expect(log).toEqual([
    "github-oidc GET https://cloud.beachsidecompute.com",
    "cloud POST /api/auth/github-oidc",
    expect.stringMatching(/^cloud PUT \/sdk-/),
    "provider create",
    expect.stringMatching(/^cloud PUT \/sdk-/),
    expect.stringMatching(/^cloud GET \/sdk-/),
    "provider destroy",
    expect.stringMatching(/^cloud DELETE \/sdk-/),
  ]);

  // Untrusted workflow (403 workflow_not_trusted) with explicit `cloud: { ... }` fails loudly.
  log = [];
  oidcExchanges = 0;
  oidcMode = "not_trusted";
  const untrusted = await connect({});
  const err = await refusal(untrusted.sandboxes.create(base));
  expect(err.code).toBe("FORBIDDEN");
  expect(err.message).toContain("not trusted");
  expect(log.includes("provider create")).toBe(false);
  await untrusted.close();
  expect(oidcExchanges).toBe(1);
});

test("explicit OIDC options fail loudly on refusal, and static token / opt-outs take precedence", async () => {
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://oidc.github.test/token";
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "gh-req-token";

  // Explicit BEACHSIDE_ORG fails loudly when untrusted.
  oidcMode = "not_trusted";
  process.env.BEACHSIDE_ORG = "one";
  const explicitOrg = await connect({});
  const err = await refusal(explicitOrg.sandboxes.create(base));
  expect(err.code).toBe("FORBIDDEN");
  expect(err.message).toContain("not trusted");
  expect(log.includes("provider create")).toBe(false);
  await explicitOrg.close();

  // 404 is preserved as NOT_FOUND in explicit mode and not silently swallowed in implicit mode.
  oidcMode = "not_found";
  const explicit404 = await connect({});
  const notFoundErr = await refusal(explicit404.sandboxes.create(base));
  expect(notFoundErr.code).toBe("NOT_FOUND");
  expect(notFoundErr.message).toContain("BEACHSIDE_ORG");
  await explicit404.close();
  delete process.env.BEACHSIDE_ORG;

  const implicit404 = await connect({});
  expect((await refusal(implicit404.sandboxes.create(base))).code).toBe("NOT_FOUND");
  await implicit404.close();

  // Ambiguous org surfaces actionable error even in implicit mode.
  log = [];
  oidcMode = "ambiguous";
  const ambiguous = await connect({});
  const ambigErr = await refusal(ambiguous.sandboxes.create(base));
  expect(ambigErr.code).toBe("CONFLICT");
  expect(ambigErr.message).toContain("BEACHSIDE_ORG");
  await ambiguous.close();

  // Aborting a create while OIDC exchange is in flight surfaces WAIT_ABORTED with effect none.
  log = [];
  oidcMode = "hang";
  const abortable = await connect({ githubActionsOidc: true });
  const stopper = new AbortController();
  const creating = abortable.sandboxes.create(base, { signal: stopper.signal });
  setTimeout(() => stopper.abort(), 10);
  const abortedErr = await refusal(creating);
  expect(abortedErr).toMatchObject({ code: "WAIT_ABORTED", effect: "none" });
  expect(log.includes("provider create")).toBe(false);
  await abortable.close();

  // Explicit `cloud: { url }` opts in and allows custom cloud.url, including failing loudly if untrusted.
  log = [];
  oidcMode = "ok";
  const customCloudOption = await connect({ url: "https://custom.example.com" });
  await (await customCloudOption.sandboxes.create(base)).destroy();
  await customCloudOption.close();
  expect(log[0]).toBe("github-oidc GET https://custom.example.com");

  log = [];
  oidcMode = "not_trusted";
  const customUntrusted = await connect({ url: "https://custom.example.com" });
  const customUntrustedErr = await refusal(customUntrusted.sandboxes.create(base));
  expect(customUntrustedErr.code).toBe("FORBIDDEN");
  expect(customUntrustedErr.message).toContain("not trusted");
  await customUntrusted.close();

  log = [];
  oidcMode = "ok";

  const customExplicit = await connect({
    url: "https://custom.example.com",
    githubActionsOidc: true,
  });

  await (await customExplicit.sandboxes.create(base)).destroy();
  await customExplicit.close();
  expect(log[0]).toBe("github-oidc GET https://custom.example.com");

  // githubActionsOidc: false and cloud: false skip OIDC completely.
  log = [];
  oidcMode = "ok";
  const disabled = await connect({ githubActionsOidc: false });
  await (await disabled.sandboxes.create(base)).destroy();
  await disabled.close();
  expect(
    log.filter((entry) => entry.startsWith("cloud") || entry.startsWith("github-oidc")),
  ).toEqual([]);

  // Static BEACHSIDE_TOKEN wins over Actions OIDC env vars.
  log = [];
  process.env.BEACHSIDE_TOKEN = apiToken;
  const staticWins = await connect({});
  await (await staticWins.sandboxes.create(base)).destroy();
  await staticWins.close();
  expect(log[0]).toBe("cloud GET /api/token");
  expect(log.some((entry) => entry.includes("github-oidc"))).toBe(false);

  // Explicit githubActionsOidc: true, cloud.org, or BEACHSIDE_ORG without OIDC env fails loudly on connect.
  delete process.env.BEACHSIDE_TOKEN;
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  const missingErr = await refusal(connect({ githubActionsOidc: true }));
  expect(missingErr.code).toBe("UNAUTHENTICATED");
  expect(missingErr.message).toContain("id-token: write");

  const missingForOrgOption = await refusal(connect({ org: "one" }));
  expect(missingForOrgOption.code).toBe("UNAUTHENTICATED");
  expect(missingForOrgOption.message).toContain("one");

  process.env.BEACHSIDE_ORG = "one";
  const missingForOrgEnv = await refusal(connect({}));
  expect(missingForOrgEnv.code).toBe("UNAUTHENTICATED");
  expect(missingForOrgEnv.message).toContain("one");
});

test("CloudSync caches transient tokenInfo/isOrgTracingEnabled failures and bounds traceTokens cache to 500 entries", async () => {
  let tokenInfoCalls = 0;
  let mintCalls = 0;
  let failTokenInfo = true;

  const customFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.pathname === "/api/token") {
        tokenInfoCalls++;

        if (failTokenInfo) {
          return Response.json(
            { error: { code: "unavailable", message: "down" } },
            { status: 503 },
          );
        }

        return Response.json({
          org: { id: "org_test", slug: "test-org", name: "Test Org" },
          role: "developer",
          name: "ci",
        });
      }

      if (url.pathname === "/api/orgs/org_test/traces/tokens" && init?.method === "POST") {
        mintCalls++;
        const body = init.body ? JSON.parse(String(init.body)) : {};

        return Response.json(
          {
            id: `trc_${mintCalls}`,
            token: `bsi_${mintCalls}`,
            sandboxId: body.sandboxId ?? null,
            expiresAt: "2030-01-01T00:00:00.000Z",
          },
          { status: 201 },
        );
      }

      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  // L2: transient tokenInfo failure is cached briefly so repeated isOrgTracingEnabled calls don't re-hit /api/token.
  const failingSync = cloudSync(
    { token: "bst_test_token", fetch: customFetch, retries: 0 },
    "fake",
  )!;

  expect(await failingSync.isOrgTracingEnabled()).toBe(true);
  expect(await failingSync.isOrgTracingEnabled()).toBe(true);
  expect(await failingSync.isOrgTracingEnabled()).toBe(true);
  expect(tokenInfoCalls).toBe(1);

  // L12: traceTokens cache is bounded to 500 entries (oldest entry evicted on 501st insert).
  failTokenInfo = false;

  const boundedSync = cloudSync(
    { token: "bst_test_token", fetch: customFetch, retries: 0 },
    "fake",
  )!;

  for (let i = 0; i < 501; i++) {
    await boundedSync.mintTraceToken({ sandboxId: `sbx_${i}` });
  }

  expect(mintCalls).toBe(501);

  // sbx_500 is still cached (no new mint), whereas sbx_0 was evicted (triggers a new mint).
  await boundedSync.mintTraceToken({ sandboxId: "sbx_500" });
  expect(mintCalls).toBe(501);

  await boundedSync.mintTraceToken({ sandboxId: "sbx_0" });
  expect(mintCalls).toBe(502);
});

test("local SDK scripts fall back to beachside login session outside CI and warn once for keychain/vault refs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "beachside-cli-login-fallback-"));
  const xdgDir = join(dir, "xdg");
  const configDir = join(xdgDir, "beachside");
  const configPath = join(configDir, "beachside.json");

  await mkdir(configDir, { recursive: true });

  try {
    // Plain token stored by `beachside login` is picked up via XDG_CONFIG_HOME.
    await writeFile(
      configPath,
      JSON.stringify({
        cloud: {
          url: "https://cloud.beachsidecompute.com",
          token: "session_plain_token_123456",
          org: "org_local_1",
        },
      }),
    );

    const plain = await readCliCloudSession(undefined, { XDG_CONFIG_HOME: xdgDir });

    expect(plain).toEqual({
      url: "https://cloud.beachsidecompute.com",
      token: "session_plain_token_123456",
      org: "org_local_1",
    });

    // End-to-end Beachside.connect() uses the CLI login session when no BEACHSIDE_TOKEN is set.
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedCfg = process.env.BEACHSIDE_CONFIG;

    const ciKeys = [
      "CI",
      "CONTINUOUS_INTEGRATION",
      "GITHUB_ACTIONS",
      "GITLAB_CI",
      "BUILDKITE",
      "TF_BUILD",
    ] as const;

    const savedCi = Object.fromEntries(ciKeys.map((key) => [key, process.env[key]]));

    try {
      delete process.env.BEACHSIDE_CONFIG;

      for (const key of ciKeys) delete process.env[key];
      process.env.XDG_CONFIG_HOME = xdgDir;

      const client = await connect({});
      await (await client.sandboxes.create(base)).destroy();
      await client.close();

      expect(log.some((entry) => entry.startsWith("cloud PUT /api/orgs/org_local_1/state/"))).toBe(
        true,
      );
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;

      if (savedCfg === undefined) delete process.env.BEACHSIDE_CONFIG;
      else process.env.BEACHSIDE_CONFIG = savedCfg;

      for (const key of ciKeys) {
        if (savedCi[key] === undefined) delete process.env[key];
        else process.env[key] = savedCi[key];
      }
    }

    // CLI-login sessions honor org Defaults.trace = false via GET /api/orgs/:org/config/settings
    // without hitting GET /api/token (which rejects user sessions with 400).
    let hitApiToken = false;

    const traceOffFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL): Promise<Response> => {
        const { pathname } = new URL(input instanceof Request ? input.url : String(input));

        if (pathname === "/api/token") {
          hitApiToken = true;

          return Response.json(
            { error: { code: "invalid", message: "Send an org API token." } },
            { status: 400 },
          );
        }

        if (pathname === "/api/orgs/org_local_1/config/settings") {
          return Response.json({
            orgId: "org_local_1",
            version: 1,
            body: { defaultProfile: null, maxSandboxes: null, trace: false },
            note: null,
            createdBy: null,
            createdAt: null,
          });
        }

        return Response.json(
          { error: { code: "not_found", message: "not found" } },
          { status: 404 },
        );
      },
      { preconnect: fetch.preconnect },
    );

    const cliSync = cloudSync({ fetch: traceOffFetch, retries: 0 }, "fake", undefined, plain)!;

    expect(await cliSync.isOrgTracingEnabled()).toBe(false);
    expect(hitApiToken).toBe(false);

    // Skipped in CI and when GitHub Actions OIDC env vars are present.
    expect(
      await readCliCloudSession(undefined, { XDG_CONFIG_HOME: xdgDir, CI: "true" }),
    ).toBeNull();
    expect(
      await readCliCloudSession(undefined, {
        XDG_CONFIG_HOME: xdgDir,
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc_tok",
      }),
    ).toBeNull();

    // Never leaks session token to a different cloud.url origin.
    expect(
      await readCliCloudSession(
        { url: "https://other.cloud.example" },
        { XDG_CONFIG_HOME: xdgDir },
      ),
    ).toBeNull();

    // env:NAME references resolve from environment.
    await writeFile(
      configPath,
      JSON.stringify({
        cloud: {
          url: "https://cloud.beachsidecompute.com",
          token: "env:MY_SAVED_SESSION",
          org: "org_local_2",
        },
      }),
    );

    expect(
      await readCliCloudSession(undefined, {
        XDG_CONFIG_HOME: xdgDir,
        MY_SAVED_SESSION: "resolved_env_session",
      }),
    ).toEqual({
      url: "https://cloud.beachsidecompute.com",
      token: "resolved_env_session",
      org: "org_local_2",
    });

    // Keychain refs are NOT resolved and emit a one-time onTraceWarning hint.
    await writeFile(
      configPath,
      JSON.stringify({
        cloud: {
          url: "https://cloud.beachsidecompute.com",
          token: "keychain://beachside/cloud-token-abc",
          org: "org_local_3",
        },
      }),
    );

    const keychainWarnings: string[] = [];

    expect(
      await readCliCloudSession(
        { onTraceWarning: (msg) => keychainWarnings.push(msg) },
        { XDG_CONFIG_HOME: xdgDir },
      ),
    ).toBeNull();
    expect(
      await readCliCloudSession(
        { onTraceWarning: (msg) => keychainWarnings.push(msg) },
        { XDG_CONFIG_HOME: xdgDir },
      ),
    ).toBeNull();
    expect(keychainWarnings).toEqual([
      "signed in via keychain; set BEACHSIDE_TOKEN or run `beachside token create`",
    ]);

    // Vault refs are NOT resolved and emit a one-time onTraceWarning hint.
    await writeFile(
      configPath,
      JSON.stringify({
        cloud: {
          url: "https://cloud.beachsidecompute.com",
          token: "op://Work/Beachside/session",
          org: "org_local_4",
        },
      }),
    );

    const vaultWarnings: string[] = [];

    expect(
      await readCliCloudSession(
        { onTraceWarning: (msg) => vaultWarnings.push(msg) },
        { XDG_CONFIG_HOME: xdgDir },
      ),
    ).toBeNull();
    expect(
      await readCliCloudSession(
        { onTraceWarning: (msg) => vaultWarnings.push(msg) },
        { XDG_CONFIG_HOME: xdgDir },
      ),
    ).toBeNull();
    expect(vaultWarnings).toEqual([
      "signed in via vault reference; set BEACHSIDE_TOKEN or run `beachside token create`",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitHub Actions OIDC requires explicit opt-in when cloud option is omitted, and activates with BEACHSIDE_CLOUD=1 or cloud: true", async () => {
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://oidc.github.test/token";
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "gh-req-token";

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls++;

      return cloudFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );

  try {
    // Omitted `cloud` with only GitHub Actions OIDC env vars must NOT request an OIDC token or contact Cloud.
    const implicit = await Beachside.connect({
      adapter,
      config: {},
      credentials: {},
    });

    await (await implicit.sandboxes.create(base)).destroy();
    await implicit.close();
    expect(fetchCalls).toBe(0);
    expect(oidcExchanges).toBe(0);

    // Explicit `cloud: false` stays disabled even when BEACHSIDE_CLOUD=1 is set.
    process.env.BEACHSIDE_CLOUD = "1";

    const forcedOff = await Beachside.connect({
      adapter,
      config: {},
      credentials: {},
      cloud: false,
    });

    await (await forcedOff.sandboxes.create(base)).destroy();
    await forcedOff.close();
    expect(fetchCalls).toBe(0);
    expect(oidcExchanges).toBe(0);

    // Explicit BEACHSIDE_CLOUD=1 opts in to GitHub Actions OIDC even with `cloud` omitted.
    log = [];

    const envOptIn = await Beachside.connect({
      adapter,
      config: {},
      credentials: {},
      tracing: false,
    });

    await (await envOptIn.sandboxes.create(base)).destroy();
    await envOptIn.close();
    expect(oidcExchanges).toBe(1);
    expect(log[0]).toBe("github-oidc GET https://cloud.beachsidecompute.com");

    // Explicit `cloud: true` opts in without BEACHSIDE_CLOUD.
    delete process.env.BEACHSIDE_CLOUD;
    log = [];
    oidcExchanges = 0;

    const boolOptIn = await Beachside.connect({
      adapter,
      config: {},
      credentials: {},
      cloud: true,
      tracing: false,
    });

    await (await boolOptIn.sandboxes.create(base)).destroy();
    await boolOptIn.close();
    expect(oidcExchanges).toBe(1);
    expect(log[0]).toBe("github-oidc GET https://cloud.beachsidecompute.com");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("CloudSync lookupByReference matches scope.partition regardless of JSON key order", async () => {
  const reorderedRef = {
    version: 1 as const,
    kind: "sandbox" as const,
    provider: "fake",
    scope: {
      authority: { kind: "account", id: "acc_1" },
      partition: { zone: "a", region: "us-east" },
    },
    nativeId: "sbx-native-order-1",
    ownership: "verified-created" as const,
  };

  const serverRef = {
    ...reorderedRef,
    scope: {
      authority: { id: "acc_1", kind: "account" },
      partition: { region: "us-east", zone: "a" },
    },
  };

  const fakeFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input));

      if (pathname === "/api/token") {
        return Response.json({
          org: { id: "org_order", slug: "order-org", name: "Order Org" },
          role: "developer",
          name: "tok",
        });
      }

      if (pathname === "/api/orgs/org_order/fleet") {
        return Response.json({
          sandboxes: [
            {
              id: "sbx_00000000000000000099",
              ref: "sbx_client_order_1",
              name: "order-box",
              provider: "fake",
              status: "running",
              user: { id: "usr_1", name: "dev" },
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              lastSeenAt: null,
              archivedAt: null,
              reference: serverRef,
            },
          ],
          total: 1,
          pageSize: 100,
        });
      }

      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const sync = cloudSync(
    { url: "https://cloud.beachsidecompute.com", token: "bst_test", fetch: fakeFetch, retries: 0 },
    "fake",
  )!;

  const found = await sync.lookupByReference(reorderedRef);
  expect(found?.id).toBe("sbx_00000000000000000099");
  expect(found?.ref).toBe("sbx_client_order_1");
});

test("StateClient.fleet and CloudSync.lookupByReference accept references with receipt, history, >512-char partition, and extra fields", async () => {
  const longPartitionValue = "p".repeat(2048);
  const longReceipt = "r".repeat(5000);

  const clientRef: SandboxReference = {
    version: 1,
    kind: "sandbox",
    provider: "fake",
    scope: {
      authority: { kind: "account", id: "acc_cli" },
      partition: { context: longPartitionValue },
    },
    nativeId: "sbx-native-cli-1",
    ownership: "verified-created",
  };

  expect(observedReference(clientRef)?.scope.partition.context).toBe(longPartitionValue);

  const serverRef = {
    ...clientRef,
    receipt: longReceipt,
    history: [{ event: "created", at: "2026-01-01T00:00:00.000Z" }],
    futureServerField: "preserved",
  };

  const fakeFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input));

      if (pathname === "/api/token") {
        return Response.json({
          org: { id: "org_cli", slug: "cli-org", name: "CLI Org" },
          role: "developer",
          name: "tok",
        });
      }

      if (pathname === "/api/orgs/org_cli/fleet") {
        return Response.json({
          sandboxes: [
            {
              id: "sbx_00000000000000000123",
              ref: "cli-box",
              name: "cli-box",
              provider: "fake",
              status: "running",
              user: { id: "usr_1", name: "dev" },
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              lastSeenAt: null,
              archivedAt: null,
              reference: serverRef,
            },
          ],
          total: 1,
          pageSize: 100,
        });
      }

      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const stateClient = new StateClient({
    url: "https://cloud.beachsidecompute.com",
    org: "org_cli",
    token: () => "bst_test",
    fetch: fakeFetch,
  });

  const fleet = await stateClient.fleet({ limit: 100 });
  expect(fleet.sandboxes).toHaveLength(1);
  expect(fleet.sandboxes[0]!.reference?.receipt).toBe(longReceipt);
  expect(fleet.sandboxes[0]!.reference?.history).toEqual([
    { event: "created", at: "2026-01-01T00:00:00.000Z" },
  ]);
  expect(fleet.sandboxes[0]!.reference?.scope.partition.context).toBe(longPartitionValue);

  const sync = cloudSync(
    { url: "https://cloud.beachsidecompute.com", token: "bst_test", fetch: fakeFetch, retries: 0 },
    "fake",
  )!;

  const found = await sync.lookupByReference(clientRef);
  expect(found?.id).toBe("sbx_00000000000000000123");
  expect(found?.ref).toBe("cli-box");
});

test("observedReference strips references with empty authority.id", () => {
  const ref = {
    version: 1 as const,
    kind: "sandbox" as const,
    provider: "fake",
    scope: { authority: { kind: "account", id: "" }, partition: { region: "eu-1" } },
    nativeId: "sbx-empty-auth",
    ownership: "verified-created" as const,
  };

  expect(observedReference(ref)).toBeNull();
});

test("CloudSync.lookupByReference paginates through fleet.nextCursor", async () => {
  const targetRef: SandboxReference = {
    version: 1,
    kind: "sandbox",
    provider: "fake",
    scope: { authority: { kind: "account", id: "one" }, partition: { region: "eu-1" } },
    nativeId: "box-page-2",
    ownership: "verified-created",
  };

  const otherRef: SandboxReference = {
    ...targetRef,
    nativeId: "box-page-1",
  };

  const cursors: (string | null)[] = [];

  const fakeFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.pathname === "/api/token") {
        return Response.json({
          org: { id: "org_page", slug: "page-org", name: "Page Org" },
          role: "developer",
          name: "tok",
        });
      }

      if (url.pathname === "/api/orgs/org_page/fleet") {
        const cursor = url.searchParams.get("cursor");
        cursors.push(cursor);

        if (!cursor) {
          return Response.json({
            sandboxes: [
              {
                id: "sbx_00000000000000000001",
                ref: "sbx_page1_ref",
                name: "box-page-1",
                provider: "fake",
                status: "running",
                user: { id: "usr_1", name: "dev" },
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
                lastSeenAt: null,
                archivedAt: null,
                reference: otherRef,
              },
            ],
            total: 2,
            pageSize: 100,
            nextCursor: "cursor-page-2",
          });
        }

        return Response.json({
          sandboxes: [
            {
              id: "sbx_00000000000000000002",
              ref: "sbx_page2_ref",
              name: "box-page-2",
              provider: "fake",
              status: "running",
              user: { id: "usr_1", name: "dev" },
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              lastSeenAt: null,
              archivedAt: null,
              reference: targetRef,
            },
          ],
          total: 2,
          pageSize: 100,
          nextCursor: null,
        });
      }

      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const sync = cloudSync(
    { url: "https://cloud.beachsidecompute.com", token: apiToken, fetch: fakeFetch, retries: 0 },
    "fake",
  )!;

  const found = await sync.lookupByReference(targetRef);
  expect(found?.id).toBe("sbx_00000000000000000002");
  expect(found?.ref).toBe("sbx_page2_ref");
  expect(cursors).toEqual([null, "cursor-page-2"]);
});

test("reopened sandbox suspend and resume hydrate CLI-shaped record, preserve extra fields and CAS version", async () => {
  const ref: SandboxReference = {
    version: 1,
    kind: "sandbox",
    provider: "fake",
    scope: { authority: { kind: "account", id: "one" }, partition: { region: "eu-1" } },
    nativeId: "box-reopen-lifecycle",
    ownership: "verified-created",
  };

  let storedRecord: StateRecordPayload = {
    format: 1,
    kind: "sandbox",
    name: "reopened-lifecycle",
    status: "created",
    provider: "fake",
    profile: "dev",
    setup: { hash: "abc123", steps: ["npm ci"] },
    customOtel: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    labels: {},
    reference: ref,
  };

  let currentVersion = 1;
  const puts: { status: string; ifMatch: string | null; profile: unknown; setup: unknown }[] = [];
  let getCount = 0;

  const fakeFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");

      if (url.pathname === "/api/token") {
        return Response.json({
          org: { id: "org_life", slug: "life-org", name: "Life Org" },
          role: "developer",
          name: "tok",
        });
      }

      if (url.pathname === "/api/orgs/org_life/fleet") {
        return Response.json({
          sandboxes: [
            {
              id: "sbx_00000000000000000999",
              ref: "sbx_reopened_ref",
              name: "reopened-lifecycle",
              provider: "fake",
              status: "running",
              user: { id: "usr_1", name: "dev" },
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              lastSeenAt: null,
              archivedAt: null,
              reference: ref,
            },
          ],
          total: 1,
          pageSize: 100,
        });
      }

      if (url.pathname === "/api/orgs/org_life/state/sandbox/sbx_reopened_ref") {
        if (method === "GET") {
          getCount++;

          return Response.json({
            id: "sbx_00000000000000000999",
            record: storedRecord,
            version: String(currentVersion),
          });
        }

        if (method === "PUT") {
          const headers = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : undefined),
          );

          const body = z
            .object({
              record: z.looseObject({ status: z.enum(["created", "suspended"]) }),
            })
            .parse(JSON.parse(String(init?.body ?? "{}")));

          storedRecord = body.record;
          currentVersion++;
          puts.push({
            status: body.record.status,
            ifMatch: headers.get("if-match"),
            profile: body.record.profile,
            setup: body.record.setup,
          });

          return Response.json({
            id: "sbx_00000000000000000999",
            version: String(currentVersion),
          });
        }
      }

      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const client = await Beachside.connect({
    adapter,
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.beachsidecompute.com",
      token: apiToken,
      fetch: fakeFetch,
      retries: 0,
      trace: false,
    },
  });

  try {
    const box = await client.sandboxes.get(ref);
    await box.suspend();
    await box.resume();

    expect(getCount).toBe(2);
    expect(puts).toEqual([
      {
        status: "suspended",
        ifMatch: "1",
        profile: "dev",
        setup: { hash: "abc123", steps: ["npm ci"] },
      },
      {
        status: "created",
        ifMatch: "2",
        profile: "dev",
        setup: { hash: "abc123", steps: ["npm ci"] },
      },
    ]);
  } finally {
    await client.close();
  }
});

test("aborting caller A does not cancel shared in-flight tokenInfo or orgSettings for caller B", async () => {
  // 1. Token path: shared loadTokenInfo
  {
    let releaseTokenInfo!: () => void;
    let markTokenInfoStarted!: () => void;
    let tokenInfoCalls = 0;

    const tokenInfoStarted = new Promise<void>((resolve) => {
      markTokenInfoStarted = resolve;
    });

    const fakeFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : String(input));

        if (url.pathname === "/api/token") {
          tokenInfoCalls++;
          await new Promise<void>((resolve, reject) => {
            releaseTokenInfo = resolve;
            markTokenInfoStarted();
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });

          return Response.json({
            org: { id: "org_shared", slug: "shared-org", name: "Shared Org" },
            role: "developer",
            name: "tok",
            traceDefault: false,
          });
        }

        return Response.json(
          { error: { code: "not_found", message: "not found" } },
          { status: 404 },
        );
      },
      { preconnect: fetch.preconnect },
    );

    const sync = cloudSync(
      { url: "https://cloud.beachsidecompute.com", token: apiToken, fetch: fakeFetch, retries: 0 },
      "fake",
    )!;

    const controllerA = new AbortController();
    const callerA = sync.isOrgTracingEnabled(controllerA.signal);
    const callerB = sync.isOrgTracingEnabled();

    await tokenInfoStarted;
    controllerA.abort();
    expect(await callerA).toBe(true);

    releaseTokenInfo();
    expect(await callerB).toBe(false);
    expect(tokenInfoCalls).toBe(1);
  }

  // 2. CLI session path: shared loadOrgSettings
  {
    let releaseSettings!: () => void;
    let markSettingsStarted!: () => void;
    let settingsCalls = 0;

    const settingsStarted = new Promise<void>((resolve) => {
      markSettingsStarted = resolve;
    });

    const fakeFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : String(input));

        if (url.pathname === "/api/orgs/org_cli_shared/config/settings") {
          settingsCalls++;
          await new Promise<void>((resolve, reject) => {
            releaseSettings = resolve;
            markSettingsStarted();
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });

          return Response.json({
            orgId: "org_cli_shared",
            version: 1,
            body: { trace: false },
          });
        }

        return Response.json(
          { error: { code: "not_found", message: "not found" } },
          { status: 404 },
        );
      },
      { preconnect: fetch.preconnect },
    );

    const sync = cloudSync({ fetch: fakeFetch, retries: 0 }, "fake", undefined, {
      url: "https://cloud.beachsidecompute.com",
      org: "org_cli_shared",
      token: apiToken,
    })!;

    const controllerA = new AbortController();
    const callerA = sync.isOrgTracingEnabled(controllerA.signal);
    const callerB = sync.isOrgTracingEnabled();

    await settingsStarted;
    controllerA.abort();
    expect(await callerA).toBe(true);

    releaseSettings();
    expect(await callerB).toBe(false);
    expect(settingsCalls).toBe(1);
  }
});

test("fork({ name }) and snapshot.restore({ name }) share the name key model and throw CLOUD_WRITE_FAILED on post-provider write failure", async () => {
  const scope = { authority: { kind: "account", id: "one" }, partition: { region: "eu-1" } };
  let next = 0;

  const forkRestoreAdapter = defineAdapter({
    name: "fake-fork-restore",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect() {
      return {
        scope,
        supports: { images: ["prepared"], network: ["blocked"] },
        async create(_input, ctx) {
          const id = `box-${++next}`;

          return {
            id,
            reference: sandboxReference("fake-fork-restore", scope, id, {
              operation: ctx.operationId,
              submission: ctx.submissionId,
            }),
            state: "running" as const,
          };
        },
        async destroy() {
          return { computeStopped: true, retainedResources: [] };
        },
        sandboxFork: {
          capabilities: {
            preserve: Preserve.FILESYSTEM,
            interruption: "none",
            execution: "fresh",
            independentLifecycle: true,
            options: { labels: true },
          },
          async submit(_input, ctx) {
            const id = `fork-${++next}`;

            return {
              id,
              reference: sandboxReference("fake-fork-restore", scope, id, {
                operation: ctx.operationId,
                submission: ctx.submissionId,
              }),
              state: "running" as const,
            };
          },
        },
        snapshotInspect: async (ref) => ({
          reference: ref,
          state: "ready" as const,
          preserve: Preserve.FILESYSTEM,
          consistency: "crash-consistent" as const,
          restoreExecution: "fresh" as const,
          mountHandling: "none" as const,
          mounts: [],
          source: { id: "box-1", class: "sandbox" },
          createdAt: new Date(0).toISOString(),
          expiration: "unknown" as const,
          excludedPaths: [],
          dependencies: [],
          nativeDependencies: [],
          restore: {
            networkPolicies: ["blocked"],
            resources: false,
            independentLifecycle: true,
            mounts: false,
          },
          labels: {},
        }),
        snapshotRestore: {
          options: {
            networkPolicy: true,
            mounts: false,
            env: false,
            labels: false,
            lifetime: false,
          },
          async submit(_input, ctx) {
            const id = `restored-${++next}`;

            return {
              id,
              reference: sandboxReference("fake-fork-restore", scope, id, {
                operation: ctx.operationId,
                submission: ctx.submissionId,
              }),
              state: "running" as const,
            };
          },
        },
      };
    },
  });

  const client = await Beachside.connect({
    adapter: forkRestoreAdapter,
    config: {},
    credentials: {},
    cloud: { token: apiToken, trace: false, timeoutMs: 200, fetch: cloudFetch },
  });

  try {
    const source = await client.sandboxes.create({ ...base, name: "src-box" });

    // 1. fork({ name }) uses caller-chosen name and rejects taken name with CONFLICT.
    const forked = await source.fork({ name: "fork-box" });
    expect(storedRows.get("/api/orgs/org_one/state/sandbox/fork-box")?.record.name).toBe(
      "fork-box",
    );

    const forkTaken = await refusal(source.fork({ name: "fork-box" }));
    expect(forkTaken).toMatchObject({ code: "CONFLICT", effect: "none", retryable: false });

    // 2. fork post-provider settle failure throws CLOUD_WRITE_FAILED with reference.
    failing = "confirm";
    const forkCloudFail = await refusal(source.fork({ name: "fork-cloud-fail" }));
    expect(forkCloudFail).toMatchObject({
      code: "CLOUD_WRITE_FAILED",
      effect: "applied",
      retryable: false,
    });
    expect(forkCloudFail.message).toContain("forked");
    expect(forkCloudFail.reference?.kind).toBe("sandbox_fork");
    expect(forkCloudFail.reference?.sandboxReference?.nativeId).toMatch(/^fork-/);
    expect(diagnosticContext(forkCloudFail).recoveryAvailable).toBe(true);
    expect((await client.recover(forkCloudFail.reference!)).reference.kind).toBe("sandbox_fork");

    // 3. snapshot.restore({ name }) uses caller-chosen name and rejects invalid/taken names.
    failing = "none";

    const snapshot = await client.snapshots.get({
      version: 1,
      kind: "snapshot",
      provider: "fake-fork-restore",
      scope,
      nativeId: "snap-1",
      ownership: "verified-created",
    });

    const badRestoreName = await refusal(snapshot.restore({ name: "BAD_NAME" }));
    expect(badRestoreName).toMatchObject({
      code: "INVALID_ARGUMENT",
      effect: "none",
      retryable: false,
    });

    const restored = await snapshot.restore({ name: "restore-box" });
    expect(storedRows.get("/api/orgs/org_one/state/sandbox/restore-box")?.record.name).toBe(
      "restore-box",
    );

    // 4. restore post-provider settle failure throws CLOUD_WRITE_FAILED with reference.
    failing = "confirm";
    const restoreCloudFail = await refusal(snapshot.restore({ name: "restore-cloud-fail" }));
    expect(restoreCloudFail).toMatchObject({
      code: "CLOUD_WRITE_FAILED",
      effect: "applied",
      retryable: false,
    });
    expect(restoreCloudFail.message).toContain("restored");
    expect(restoreCloudFail.reference?.kind).toBe("snapshot_restore");
    expect(restoreCloudFail.reference?.sandboxReference?.nativeId).toMatch(/^restored-/);
    expect(diagnosticContext(restoreCloudFail).recoveryAvailable).toBe(true);
    expect((await client.recover(restoreCloudFail.reference!)).reference.kind).toBe(
      "snapshot_restore",
    );

    failing = "none";
    await restored.destroy();
    await forked.destroy();
    await source.destroy();
  } finally {
    await client.close();
  }
});

test("permanent cloud registration refusals map to non-retryable BeachsideError codes while transient failures stay retryable", async () => {
  const cases: Array<{
    label: string;
    status: number;
    body: { error: { code: string; message: string } };
    expectedCode: string;
    expectedRetryable: boolean;
  }> = [
    {
      label: "sandbox_limit (429)",
      status: 429,
      body: { error: { code: "sandbox_limit", message: "sandbox limit reached" } },
      expectedCode: "LIMIT_REACHED",
      expectedRetryable: false,
    },
    {
      label: "CONFLICT (409)",
      status: 409,
      body: { error: { code: "conflict", message: "duplicate sandbox" } },
      expectedCode: "CONFLICT",
      expectedRetryable: false,
    },
    {
      label: "NOT_FOUND (404)",
      status: 404,
      body: { error: { code: "not_found", message: "org not found" } },
      expectedCode: "NOT_FOUND",
      expectedRetryable: false,
    },
    {
      label: "FORBIDDEN (403)",
      status: 403,
      body: { error: { code: "forbidden", message: "policy denied" } },
      expectedCode: "FORBIDDEN",
      expectedRetryable: false,
    },
    {
      label: "REFUSED (400)",
      status: 400,
      body: { error: { code: "invalid_request", message: "bad sandbox payload" } },
      expectedCode: "CLOUD_REFUSED",
      expectedRetryable: false,
    },
    {
      label: "transient UNAVAILABLE (503)",
      status: 503,
      body: { error: { code: "unavailable", message: "temporarily unavailable" } },
      expectedCode: "UNAVAILABLE",
      expectedRetryable: true,
    },
  ];

  for (const scenario of cases) {
    const fakeFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : String(input));

        if (url.pathname === "/api/token") {
          return Response.json({
            org: { id: "org_refusal", slug: "refusal", name: "Refusal Org" },
            role: "developer",
            name: "sdk",
          });
        }

        return Response.json(scenario.body, { status: scenario.status });
      },
      { preconnect: fetch.preconnect },
    );

    const client = await Beachside.connect({
      adapter,
      config: {},
      credentials: {},
      cloud: {
        url: "https://cloud.beachsidecompute.com",
        token: apiToken,
        fetch: fakeFetch,
        retries: 0,
      },
    });

    const error = await refusal(client.sandboxes.create(base));

    expect(error.code, scenario.label).toBe(scenario.expectedCode);
    expect(error.retryable, scenario.label).toBe(scenario.expectedRetryable);
    expect(diagnosticContext(error).errorCode, scenario.label).toBe(scenario.expectedCode);
    await client.close();
  }
});

test("reopened sandbox retries /fleet lookup on lifecycle precheck and fails closed when Cloud is unreachable", async () => {
  const client = await connect();
  const created = await client.sandboxes.create({ ...base, name: "reopen-outage" });
  const ref = created.reference!;
  const cloudId = storedRows.get("/api/orgs/org_one/state/sandbox/reopen-outage")!.id;
  await client.close();

  // New client where /fleet is initially unreachable (503).
  let fleetDown = true;
  let fleetCalls = 0;

  const fleetRows = [
    {
      id: cloudId,
      ref: "reopen-outage",
      name: "reopen-outage",
      provider: "fake",
      status: "created",
      user: { id: "u1", name: "dev" },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      lastSeenAt: null,
      archivedAt: null,
      reference: ref,
    },
  ];

  const outageFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.pathname.endsWith("/fleet")) {
        fleetCalls++;

        if (fleetDown) {
          return Response.json(
            { error: { code: "unavailable", message: "fleet outage" } },
            { status: 503 },
          );
        }

        return Response.json({
          sandboxes: fleetRows,
          total: fleetRows.length,
          pageSize: 100,
        });
      }

      return cloudFetch(input, init);
    },
    { preconnect: fetch.preconnect },
  );

  const reopenedClient = await Beachside.connect({
    adapter,
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.beachsidecompute.com",
      token: apiToken,
      fetch: outageFetch,
      retries: 0,
    },
  });

  try {
    // sandboxes.get() succeeds (read-only), even though /fleet failed transiently.
    const box = await reopenedClient.sandboxes.get(ref);
    expect(fleetCalls).toBe(1);

    // Mutating operations must retry /fleet and fail closed with UNAVAILABLE + effect: "none".
    log = [];
    const suspendErr = await refusal(box.suspend());
    expect(suspendErr).toMatchObject({ code: "UNAVAILABLE", effect: "none", retryable: true });
    expect(log).not.toContain("provider suspend");
    expect(fleetCalls).toBe(2);

    const destroyErr = await refusal(box.destroy());
    expect(destroyErr).toMatchObject({ code: "UNAVAILABLE", effect: "none", retryable: true });
    expect(log).not.toContain("provider destroy");
    expect(fleetCalls).toBe(3);

    // Explicit `cloud: false` opt-out bypasses /fleet lookup and destroys directly.
    const optedOut = await reopenedClient.sandboxes.get(ref, { cloud: false });
    const callsBeforeOptOut = fleetCalls;
    await optedOut.destroy();
    expect(fleetCalls).toBe(callsBeforeOptOut);
    expect(log).toContain("provider destroy");

    // Once /fleet recovers, the tracked reopened box resolves and deletes its Cloud record.
    fleetDown = false;
    log = [];
    await box.destroy();
    expect(log).toContain("provider destroy");
    expect(log.some((entry) => entry.startsWith("cloud DELETE"))).toBe(true);
  } finally {
    await reopenedClient.close();
  }

  // Same-client reopen with `cloud: false` must NOT touch Cloud state even though `sync.tracked`
  // already tracks this reference from `create()`.
  const sameClient = await connect();

  try {
    const tracked = await sameClient.sandboxes.create({ ...base, name: "same-client-optout" });
    const sameRef = tracked.reference!;
    const optedOutSameClient = await sameClient.sandboxes.get(sameRef, { cloud: false });

    log = [];
    await optedOutSameClient.suspend();
    await optedOutSameClient.destroy();

    expect(log).toContain("provider suspend");
    expect(log).toContain("provider destroy");
    expect(log.filter((entry) => entry.startsWith("cloud "))).toEqual([]);
    expect(storedRows.has("/api/orgs/org_one/state/sandbox/same-client-optout")).toBe(true);
  } finally {
    await sameClient.close();
  }
});

test("recover(createErr.reference).observe() omits attempt.sandbox for create references with sandboxId", async () => {
  let observedHasSandbox: boolean | undefined;

  const observableAdapter = defineAdapter({
    name: "fake-observable-create",
    config: z.strictObject({}),
    credentials: z.strictObject({}),
    async connect() {
      const scope = { authority: { kind: "account" as const, id: "one" }, partition: {} };
      let createdRef: SandboxReference | undefined;

      return {
        scope,
        supports: { images: ["prepared"], network: ["blocked"] },
        create: {
          async submit(_input, ctx) {
            createdRef = sandboxReference("fake-observable-create", scope, "box-obs-1", {
              operation: ctx.operationId,
              submission: ctx.submissionId,
            });

            return { id: "box-obs-1", reference: createdRef, state: "running" as const };
          },
          async observe(attempt) {
            observedHasSandbox = attempt.sandbox !== undefined;

            return { id: "box-obs-1", reference: createdRef!, state: "running" as const };
          },
        },
        async destroy() {
          return { destroyed: true as const };
        },
        async exec() {
          return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
        },
      };
    },
  });

  failing = "confirm";

  const client = await Beachside.connect({
    adapter: observableAdapter,
    config: {},
    credentials: {},
    cloud: {
      url: "https://cloud.beachsidecompute.com",
      token: apiToken,
      fetch: cloudFetch,
      retries: 0,
    },
  });

  try {
    const createErr = await refusal(client.sandboxes.create({ ...base, name: "obs-create-fail" }));
    expect(createErr.code).toBe("CLOUD_WRITE_FAILED");
    expect(createErr.reference?.sandboxId).toBe("box-obs-1");

    const recovered = await client.recover(createErr.reference!);
    const box = await recovered.observe();

    expect(box).toMatchObject({ id: "box-obs-1" });
    expect(observedHasSandbox).toBe(false);
  } finally {
    await client.close();
  }
});

test("BuiltInTracer retries isOrgTracingEnabled after transient failure instead of latching enabled forever", async () => {
  let tokenAttempts = 0;
  let exportedBatches = 0;

  const cloudApiFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.pathname === "/api/token") {
        tokenAttempts++;

        if (tokenAttempts === 1) {
          return Response.json(
            { error: { code: "unavailable", message: "transient" } },
            { status: 503 },
          );
        }

        return Response.json({
          org: { id: "org_retry_trace", slug: "retry-trace", name: "Retry Trace" },
          role: "developer",
          name: "sdk",
          traceDefault: false,
        });
      }

      if (url.pathname.endsWith("/traces/tokens")) {
        return Response.json({ token: "bsi_retry_trace_tok" }, { status: 201 });
      }

      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const otlpFetch: typeof fetch = Object.assign(
    async (): Promise<Response> => {
      exportedBatches++;

      return new Response(null, { status: 200 });
    },
    { preconnect: fetch.preconnect },
  );

  const sync = cloudSync(
    {
      url: "https://cloud.beachsidecompute.com",
      token: apiToken,
      fetch: cloudApiFetch,
      retries: 0,
    },
    "fake",
  )!;

  // First check fails transiently -> throwOnFailure rejects so BuiltInTracer doesn't latch true.
  await expect(sync.isOrgTracingEnabled(undefined, { throwOnFailure: true })).rejects.toThrow();

  // Wait past CloudSync's backoff only in a real clock, or verify via a fresh sync with BuiltInTracer:
  const sync2 = cloudSync(
    {
      url: "https://cloud.beachsidecompute.com",
      token: apiToken,
      fetch: cloudApiFetch,
      retries: 0,
    },
    "fake",
  )!;

  tokenAttempts = 0;

  let forceAllowRetry = false;

  const tracer = new BuiltInTracer({
    url: "https://otlp.beachside.sh/v1/traces",
    token: "bsi_retry_trace_tok",
    fetch: otlpFetch,
    flushIntervalMs: 60_000,
    enabledFailureTtlMs: 15,
    isEnabled: () => {
      if (forceAllowRetry) {
        // Fresh sync simulates backoff window expiring after transient failure.
        return cloudSync(
          {
            url: "https://cloud.beachsidecompute.com",
            token: apiToken,
            fetch: cloudApiFetch,
            retries: 0,
          },
          "fake",
        )!.isOrgTracingEnabled(undefined, { throwOnFailure: true });
      }

      return sync2.isOrgTracingEnabled(undefined, { throwOnFailure: true });
    },
  });

  // First span: /api/token fails transiently -> fails open once, does NOT latch enabledResolved = true.
  await tracer.runSpan("first.span", {}, async () => {});
  await tracer.flush();
  expect(exportedBatches).toBe(1);

  // Wait past enabledFailureTtlMs; next flush re-checks isEnabled, sees traceDefault: false, drops spans.
  forceAllowRetry = true;
  await new Promise((resolve) => setTimeout(resolve, 25));

  await tracer.runSpan("second.span", {}, async () => {});
  await tracer.flush();
  expect(exportedBatches).toBe(1);
  tracer.dispose();
});

test("CloudSync.postOperations skips silently while implicit OIDC is pending", async () => {
  let fetchCalls = 0;

  const spyFetch: typeof fetch = Object.assign(
    async () => {
      fetchCalls++;

      return new Response(null, { status: 202 });
    },
    { preconnect: fetch.preconnect },
  );

  const oidcProvider = createGitHubOidcTokenProvider({
    url: "https://cloud.beachsidecompute.com",
    env: {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.test/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-req-token",
    },
    fetch: spyFetch,
  });

  const client = new StateClient({
    url: "https://cloud.beachsidecompute.com",
    findOrg: async () => (await oidcProvider.exchange()).org.id,
    token: async () => (await oidcProvider.exchange()).token,
    fetch: spyFetch,
    retry: { attempts: 1 },
  });

  const sync = new CloudSync(client, "fake", { provider: oidcProvider, explicit: false });

  const posted = await sync.postOperations([
    {
      at: "2026-12-12T00:00:00.000Z",
      name: "beachside.connect",
      type: "connect",
      mode: "direct",
      provider: "custom",
      outcome: "success",
      durationMs: 1,
      phases: {},
      client: { kind: "sdk", version: "0.0.0" },
    },
  ]);

  expect(posted).toBe(false);
  expect(fetchCalls).toBe(0);
});

test("create({ cloud: false }) and create({ cloud: { fields } }) with trackedSandboxInfo, markSandboxUntracked, and trackSandboxHandle", async () => {
  const puts: StateRecordPayload[] = [];
  const deletes: string[] = [];
  const stored = new Map<string, { id: string; version: string; record: StateRecordPayload }>();
  let seq = 0;

  const customFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");

      if (url.pathname === "/api/token") {
        return Response.json({
          org: { id: "org_fields", slug: "fields-org", name: "Fields Org" },
          role: "developer",
          name: "tok",
        });
      }

      if (url.pathname.startsWith("/api/orgs/org_fields/state/sandbox/")) {
        const ref = url.pathname.split("/").pop()!;

        if (method === "GET") {
          const entry = stored.get(ref);

          return entry
            ? Response.json(entry)
            : Response.json({ error: { code: "not_found" } }, { status: 404 });
        }

        if (method === "PUT") {
          const body = z
            .object({ record: StateRecordPayload })
            .parse(JSON.parse(String(init?.body ?? "{}")));

          puts.push(body.record);
          seq++;
          const existing = stored.get(ref);
          const id = existing?.id ?? `sbx_${String(seq).padStart(20, "0")}`;
          const version = `v${seq}`;
          stored.set(ref, { id, version, record: body.record });

          return Response.json({ id, version }, { status: existing ? 200 : 201 });
        }

        if (method === "DELETE") {
          deletes.push(ref);
          stored.delete(ref);

          return new Response(null, { status: 204 });
        }
      }

      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const client = await Beachside.connect(bindAdapter(adapter, {}, {}), {
    cloud: {
      url: "https://cloud.beachsidecompute.com",
      token: apiToken,
      fetch: customFetch,
      retries: 0,
      trace: false,
      operations: false,
    },
  });

  try {
    // 1. cloud: false skips Cloud registration/settlement completely.
    const skipped = await client.sandboxes.create({
      name: "skip-me",
      environment: Image.prepared("base"),
      network: "blocked",
      cloud: false,
    });

    expect(puts).toHaveLength(0);
    expect(trackedSandboxInfo(skipped)).toBeUndefined();
    await skipped.destroy();
    expect(deletes).toHaveLength(0);

    // 2. cloud: { fields } merges extra fields on register & settle while core SDK fields win.
    const box = await client.sandboxes.create({
      name: "with-fields",
      environment: Image.prepared("base"),
      network: "blocked",
      cloud: {
        fields: {
          profile: "dev",
          image: "node:22",
          status: "hacked-by-caller",
          name: "wrong-name",
        },
      },
    });

    expect(puts).toHaveLength(2);
    expect(puts[0]).toMatchObject({
      name: "with-fields",
      status: "creating",
      profile: "dev",
      image: "node:22",
    });
    expect(puts[1]).toMatchObject({
      name: "with-fields",
      status: "created",
      profile: "dev",
      image: "node:22",
    });

    const info = trackedSandboxInfo(box);
    expect(info).toMatchObject({
      id: "sbx_00000000000000000001",
      ref: "with-fields",
      name: "with-fields",
      version: "v2",
    });
    expect(info?.record).toMatchObject({ profile: "dev", image: "node:22", status: "created" });

    // 3. markSandboxUntracked prevents box.destroy() from deleting the Cloud record;
    //    trackSandboxHandle transfers tracking to a replacement handle.
    const replacement = await client.sandboxes.create({
      environment: Image.prepared("base"),
      network: "blocked",
      cloud: false,
    });

    markSandboxUntracked(box);
    await box.destroy();
    expect(deletes).toEqual([]);
    expect(stored.has("with-fields")).toBe(true);

    trackSandboxHandle(replacement, {
      id: info!.id,
      ref: info!.ref,
      name: info!.name,
      record: info!.record,
      version: info!.version,
    });
    await replacement.destroy();
    expect(deletes).toEqual(["with-fields"]);
    expect(stored.has("with-fields")).toBe(false);
  } finally {
    await client.close();
  }
});

test("syncedCreate settles unknown status with recovery reference when provider outcome is unknown", async () => {
  const puts: StateRecordPayload[] = [];
  let seq = 0;

  const customFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");

      if (url.pathname === "/api/token") {
        return Response.json({
          org: { id: "org_unk", slug: "unk-org", name: "Unk Org" },
          role: "developer",
          name: "tok",
        });
      }

      if (method === "PUT" && url.pathname === "/api/orgs/org_unk/state/sandbox/uncertain-box") {
        const body = z
          .object({ record: StateRecordPayload })
          .parse(JSON.parse(String(init?.body ?? "{}")));

        puts.push(body.record);
        seq++;

        return Response.json(
          { id: "sbx_00000000000000000077", version: `v${seq}` },
          { status: seq === 1 ? 201 : 200 },
        );
      }

      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const uncertainAdapter = bindAdapter(
    defineAdapter({
      name: "fake-uncertain",
      config: z.strictObject({}),
      credentials: z.strictObject({}),
      connect: async () => ({
        scope: { authority: { kind: "account", id: "one" }, partition: {} },
        supports: { images: ["prepared"], network: ["blocked"] },
        create: async () => {
          throw new Error("network lost while creating");
        },
        destroy: async () => ({ computeStopped: true, retainedResources: [] }),
      }),
    }),
    {},
    {},
  );

  const client = await Beachside.connect(uncertainAdapter, {
    cloud: {
      url: "https://cloud.beachsidecompute.com",
      token: apiToken,
      fetch: customFetch,
      retries: 0,
      trace: false,
      operations: false,
    },
  });

  try {
    await expect(
      client.sandboxes.create({
        name: "uncertain-box",
        environment: Image.prepared("base"),
        network: "blocked",
        cloud: { fields: { profile: "dev" } },
      }),
    ).rejects.toThrow();

    expect(puts).toHaveLength(2);
    expect(puts[0]).toMatchObject({ name: "uncertain-box", status: "creating", profile: "dev" });
    expect(puts[1]).toMatchObject({
      name: "uncertain-box",
      status: "unknown",
      profile: "dev",
    });
    expect(puts[1]?.recovery).toMatchObject({ kind: "create", provider: "fake-uncertain" });
  } finally {
    await client.close();
  }
});

test("injected cloud.client still syncs sandbox lifecycle under BEACHSIDE_CLOUD_REPORTING=0 while keeping tracing off", async () => {
  const puts: StateRecordPayload[] = [];
  const deletes: string[] = [];
  const traceTokenMints: string[] = [];
  const otlpPosts: string[] = [];
  let seq = 0;
  let stored: { id: string; version: string; record: StateRecordPayload } | undefined;

  const customFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");

      if (url.pathname.endsWith("/traces/tokens")) {
        traceTokenMints.push(url.pathname);

        return Response.json({
          token: "bsi_should_never_be_minted",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
      }

      if (url.pathname.endsWith("/v1/traces")) {
        otlpPosts.push(url.pathname);

        return Response.json({});
      }

      if (method === "GET" && url.pathname === "/api/orgs/org_inj/state/sandbox/injected-box") {
        return stored
          ? Response.json(stored)
          : Response.json({ error: { code: "not_found" } }, { status: 404 });
      }

      if (method === "PUT" && url.pathname === "/api/orgs/org_inj/state/sandbox/injected-box") {
        const body = z
          .object({ record: StateRecordPayload })
          .parse(JSON.parse(String(init?.body ?? "{}")));

        puts.push(body.record);
        seq++;
        stored = { id: "sbx_00000000000000000099", version: `v${seq}`, record: body.record };

        return Response.json(
          { id: stored.id, version: stored.version },
          { status: seq === 1 ? 201 : 200 },
        );
      }

      if (method === "DELETE" && url.pathname === "/api/orgs/org_inj/state/sandbox/injected-box") {
        deletes.push("injected-box");
        stored = undefined;

        return new Response(null, { status: 204 });
      }

      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const stateClient = new StateClient({
    url: "https://cloud.beachsidecompute.com",
    org: "org_inj",
    token: () => apiToken,
    fetch: customFetch,
    retries: 0,
  });

  const scope = { authority: { kind: "account" as const, id: "one" }, partition: {} };

  const adapter = bindAdapter(
    defineAdapter({
      name: "fake-injected",
      config: z.strictObject({}),
      credentials: z.strictObject({}),
      connect: async () => ({
        scope,
        supports: {
          images: ["prepared"],
          network: ["blocked"],
          createEnv: true,
          exec: { commands: ["argv"], maxOutputBytes: 1024 * 1024 },
        },
        create: async (_input, ctx) => ({
          id: "fake_inj_1",
          reference: sandboxReference("fake-injected", scope, "fake_inj_1", {
            operation: ctx.operationId,
            submission: ctx.submissionId,
          }),
          state: "running" as const,
        }),
        destroy: async () => ({ computeStopped: true, retainedResources: [] }),
        exec: async (input) => ({
          exitCode: 0,
          stdout: new TextEncoder().encode(JSON.stringify(input.env ?? {})),
          stderr: new Uint8Array(),
          truncated: false,
        }),
      }),
    }),
    {},
    {},
  );

  const previous = process.env.BEACHSIDE_CLOUD_REPORTING;
  process.env.BEACHSIDE_CLOUD_REPORTING = "0";

  try {
    // Non-injected token mode still opts out completely under BEACHSIDE_CLOUD_REPORTING=0.
    expect(
      cloudSync({ url: "https://cloud.beachsidecompute.com", token: apiToken }, "fake-injected"),
    ).toBeNull();

    // Injected StateClient preserves authoritative Cloud state sync while disabling tracing.
    const client = await Beachside.connect(adapter, {
      cloud: {
        client: stateClient,
        sync: true,
        tracesUrl: "https://otlp.beachside.sh/v1/traces",
      },
    });

    try {
      const box = await client.sandboxes.create({
        name: "injected-box",
        environment: Image.prepared("base"),
        network: "blocked",
        trace: true,
        cloud: { fields: { profile: "dev" } },
      });

      const execOut = await box.exec({
        command: { kind: "argv", argv: ["env"] },
        trace: true,
      });

      expect(execOut.stdoutText()).toBe("{}");

      await box.destroy();
    } finally {
      await client.close();
    }

    expect(puts).toHaveLength(2);
    expect(puts[0]).toMatchObject({ name: "injected-box", status: "creating" });
    expect(puts[1]).toMatchObject({ name: "injected-box", status: "created" });
    expect(deletes).toEqual(["injected-box"]);
    expect(traceTokenMints).toEqual([]);
    expect(otlpPosts).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.BEACHSIDE_CLOUD_REPORTING;
    else process.env.BEACHSIDE_CLOUD_REPORTING = previous;
  }
});

test("CloudSync.settle preserves reference.receipt", async () => {
  const receipt = JSON.stringify({ operation: "op_1", submission: "sub_1" });

  const reference: SandboxReference = {
    version: 1,
    kind: "sandbox",
    provider: "e2b",
    scope: { authority: { kind: "account", id: "acc_1" }, partition: { region: "us-east-1" } },
    nativeId: "sbx_native_1",
    ownership: "verified-created",
    receipt,
  };

  const puts: ObservedSandboxRecord[] = [];
  let seq = 0;

  const fakeFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.pathname === "/api/token") {
        return Response.json({
          org: { id: "org_1", slug: "org-1", name: "Org 1" },
          role: "developer",
          name: "tok",
        });
      }

      if (init?.method === "PUT") {
        const body = z
          .object({ record: ObservedSandboxRecord })
          .parse(JSON.parse(String(init.body)));

        puts.push(body.record);
        seq += 1;

        return Response.json(
          { id: "sbx_00000000000000000001", version: `v${seq}` },
          { status: seq === 1 ? 201 : 200 },
        );
      }

      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );

  const sync = cloudSync(
    { url: "https://cloud.beachsidecompute.com", token: "bst_test", fetch: fakeFetch, retries: 0 },
    "e2b",
  )!;

  const registration = await sync.register({ name: "receipt-box" });
  const settled = await sync.settle(registration, "created", reference);

  expect(puts).toHaveLength(2);
  expect(puts[1]?.reference?.receipt).toBe(receipt);
  expect(ObservedSandboxRecord.parse(settled.record).reference?.receipt).toBe(receipt);
});
