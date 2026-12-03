import { afterEach, beforeEach, expect, test } from "bun:test";
import { z } from "zod";
import { defineAdapter, sandboxReference } from "@beachside/adapter";
import { Beachside, BeachsideError, Image, type CloudPendingEvent } from "./index";
import type { CloudRetryEvent } from "./reporting";

const apiToken = `bst_${"a".repeat(40)}`;

/** One log for provider and cloud calls, so their order shows. */
let log: string[] = [];

/** Records sent to the cloud, in order. */
let records: { status: string; name: string; labels: Record<string, string> }[] = [];

/** How the fake cloud fails: every call, only confirms, only deletes, or a refused token. */
let failing: "none" | "all" | "confirm" | "delete" | "token" = "none";

const adapter = defineAdapter({
  name: "fake",
  config: z.strictObject({}),
  credentials: z.strictObject({}),
  async connect() {
    let next = 0;
    const scope = { authority: { kind: "account", id: "one" }, partition: {} };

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
        return {
          reference,
          state: "running" as const,
          nativeState: "running",
          observedAt: new Date(0).toISOString(),
          expires: { status: "unknown" as const, reason: "fixture" },
          idleStop: { status: "unknown" as const, reason: "fixture" },
          retention: { status: "unknown" as const, reason: "fixture" },
          execution: { status: "unknown" as const, reason: "fixture" },
        };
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
  }),
});

const cloudFetch: typeof fetch = Object.assign(
  async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const sent = init.body ? Sent.safeParse(JSON.parse(String(init.body))).data?.record : undefined;
    log.push(`cloud ${method} ${url.pathname.replace("/api/orgs/org_one/state/sandbox", "")}`);

    if (
      failing === "all" ||
      (failing === "confirm" && sent?.status === "created") ||
      (failing === "delete" && method === "DELETE")
    )
      throw new TypeError("connection refused");

    if (failing === "token" && url.pathname !== "/api/token")
      return Response.json({ error: { code: "unauthenticated" } }, { status: 401 });

    if (url.pathname === "/api/token")
      return Response.json({
        org: { id: "org_one", slug: "one", name: "One" },
        role: "developer",
        name: "ci",
      });

    if (sent) records.push(sent);

    if (method === "DELETE") return new Response(null, { status: 204 });

    return Response.json({ id: "sbx_abcdefghijklmnopqrst", version: "v1" }, { status: 201 });
  },
  { preconnect: fetch.preconnect },
);

const base = { environment: Image.prepared("base") };

let retries: CloudRetryEvent[];
let pending: CloudPendingEvent[];

function connect(cloud: false | { token?: string } = { token: apiToken }) {
  return Beachside.connect({
    adapter,
    config: {},
    credentials: {},
    cloud: cloud && {
      ...cloud,
      timeoutMs: 200,
      fetch: cloudFetch,
      onRetry: (event) => retries.push(event),
      onPending: (event) => pending.push(event),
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

beforeEach(() => {
  log = [];
  records = [];
  failing = "none";
  retries = [];
  pending = [];
});

afterEach(() => {
  delete process.env.BEACHSIDE_TOKEN;
  delete process.env.BEACHSIDE_CLOUD_REPORTING;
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

test("register first, then create, confirm, and delete after the destroy", async () => {
  process.env.BEACHSIDE_TOKEN = apiToken;
  const client = await connect({});
  const box = await client.sandboxes.create({ ...base, labels: { team: "a" } });
  await box.destroy();
  await client.close();

  expect(log).toEqual([
    "cloud GET /api/token",
    expect.stringMatching(/^cloud PUT \/sbx_[0-9a-z]{26}$/),
    "provider create",
    expect.stringMatching(/^cloud PUT \/sbx_/),
    "provider destroy",
    expect.stringMatching(/^cloud DELETE \/sbx_/),
  ]);
  expect(records).toMatchObject([
    { status: "creating", labels: { team: "a" } },
    { status: "created" },
  ]);
  expect(records[0]?.name).toMatch(/^sdk-[0-9a-z]{8}$/);
});

test("a cloud that cannot be reached fails the create before the provider, with retries", async () => {
  failing = "all";
  const client = await connect();
  const error = await refusal(client.sandboxes.create(base));

  expect(error).toMatchObject({ code: "UNAVAILABLE", effect: "none" });
  expect(error.message).toContain("unreachable after 3 tries");
  expect(retries.map((event) => event.attempt)).toEqual([2, 3]);
  expect(log.includes("provider create")).toBe(false);
  await client.close();
});

test("a refused token fails at once, with no retries", async () => {
  const client = await connect();
  failing = "token";

  expect(await refusal(client.sandboxes.create(base))).toMatchObject({ code: "UNAUTHENTICATED" });
  expect(retries).toEqual([]);
  expect(log).toEqual(["cloud GET /api/token", expect.stringMatching(/^cloud PUT/)]);
  await client.close();
});

test("a lost confirm is held, reported and resent with the next cloud call", async () => {
  failing = "confirm";
  const client = await connect();
  const first = await client.sandboxes.create(base);

  expect(pending).toMatchObject([{ op: "put", status: "created", pending: 1 }]);
  expect(pending[0]?.cause.code).toBe("UNREACHABLE");

  failing = "none";
  records = [];
  const second = await client.sandboxes.create(base);

  // The held confirm went out alongside the next register.
  expect(records.map((record) => record.status).sort()).toEqual(["created", "created", "creating"]);
  expect(pending).toHaveLength(1);

  await first.destroy();
  await second.destroy();
  await client.close();
});

test("a provider refusal is confirmed as failed; a lost delete is held as a delete", async () => {
  const client = await connect();

  // This adapter cannot set sandbox-wide env, so it refuses before any effect.
  await refusal(client.sandboxes.create({ ...base, env: { A: "1" } }));

  expect(records.at(-1)?.status).toBe("failed");

  const box = await client.sandboxes.create(base);
  failing = "delete";
  log = [];
  await box.destroy();

  expect(log[0]).toBe("provider destroy");
  expect(pending).toMatchObject([{ op: "delete" }]);
  await client.close();
});

test("sandboxes.with deletes the record after its cleanup", async () => {
  const client = await connect();
  await client.sandboxes.with(base, async () => "done");
  await client.close();

  expect(log.slice(-2)).toEqual(["provider destroy", expect.stringMatching(/^cloud DELETE/)]);
});

test("a handle reopened by reference deletes the record on destroy", async () => {
  process.env.BEACHSIDE_TOKEN = apiToken;
  const client = await connect({});
  const box = await client.sandboxes.create(base);
  const reopened = await client.sandboxes.get(box.reference!);
  await reopened.destroy();
  await client.close();

  expect(log.at(-1)).toMatch(/^cloud DELETE \/sbx_/);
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
