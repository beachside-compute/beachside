import { expect, test } from "bun:test";
import {
  cloudCause,
  describeRetry,
  StateClient,
  StateClientError,
  withRetry,
  type CloudRetryEvent,
  type ObservedSandboxRecord,
} from "./reporting";

type Call = { method: string; url: string; headers: Headers; body: unknown };

/** A fake cloud: each answer is a Response, a thrown error, or "hang" until the call is aborted. */
function fakeFetch(answers: (Response | Error | "hang")[]) {
  const calls: Call[] = [];

  const fetcher = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({
      method: init.method ?? "GET",
      url: String(input),
      headers: new Headers(init.headers),
      body: init.body ? JSON.parse(String(init.body)) : null,
    });
    const answer = answers.shift() ?? Response.json({ id: "sbx_cloud", version: "v1" });

    if (answer === "hang")
      return new Promise<Response>((_, fail) => {
        init.signal?.addEventListener("abort", () => fail(init.signal?.reason), { once: true });
      });

    if (answer instanceof Error) throw answer;

    return answer;
  };

  const fake: typeof fetch = Object.assign(fetcher, { preconnect: fetch.preconnect });

  return { calls, fetch: fake };
}

/** The StateClientError a call failed with. */
async function rejection<T>(call: Promise<T>): Promise<StateClientError> {
  try {
    await call;
  } catch (cause) {
    if (cause instanceof StateClientError) return cause;
    throw cause;
  }

  throw new Error("expected the call to fail");
}

const record: ObservedSandboxRecord = {
  format: 1,
  kind: "sandbox",
  name: "web",
  status: "creating",
  provider: "fake",
  createdAt: "2026-12-02T15:00:00.000Z",
  labels: {},
  reference: null,
};

const fast = { backoffMs: [1, 1], timeoutMs: 200, budgetMs: 2000 };

function client(fetcher: typeof fetch, onRetry?: (event: CloudRetryEvent) => void) {
  return new StateClient({
    url: "https://cloud.example.com",
    org: "org_one",
    token: () => "tok",
    retry: fast,
    fetch: fetcher,
    ...(onRetry && { onRetry }),
  });
}

test("retries failures that can pass, up to three attempts, and says so before each", async () => {
  const fake = fakeFetch([
    new TypeError("connection refused"),
    new Response(null, { status: 503 }),
    Response.json({ id: "sbx_abcdefghijklmnopqrst", version: "v1" }, { status: 201 }),
  ]);

  const retries: CloudRetryEvent[] = [];

  expect(
    await client(fake.fetch, (event) => retries.push(event)).register("ref-1", record),
  ).toEqual({ id: "sbx_abcdefghijklmnopqrst", version: "v1" });
  expect(fake.calls).toHaveLength(3);
  expect(retries.map(describeRetry)).toEqual([
    "Beachside Cloud is unreachable, retrying (2 of 3)",
    "Beachside Cloud answered 503, retrying (3 of 3)",
  ]);
});

test("a timeout is retried, and after the last attempt the cause names the tries", async () => {
  const fake = fakeFetch(["hang", "hang", "hang", "hang"]);
  const retries: CloudRetryEvent[] = [];

  const error = await rejection(
    client(fake.fetch, (event) => retries.push(event)).put("ref-1", record),
  );

  expect(error.code).toBe("TIMEOUT");
  expect(fake.calls).toHaveLength(3);
  expect(cloudCause(error)).toBe("timed out after 3 tries");
  expect(describeRetry(retries[0]!)).toBe("Beachside Cloud timed out, retrying (2 of 3)");
});

for (const status of [400, 401, 403, 404, 409]) {
  test(`${status} fails at once`, async () => {
    const fake = fakeFetch([
      Response.json({ error: { code: "x", message: "no" } }, { status }),
      Response.json({ id: "sbx_x", version: "v" }),
    ]);

    const error = await rejection(client(fake.fetch).register("ref-1", record));

    expect(error.retryable).toBe(false);
    expect(error.attempts).toBe(1);
    expect(fake.calls).toHaveLength(1);
  });
}

test("retry-after is honored, but never past the budget", async () => {
  const waited = fakeFetch([
    new Response(null, { status: 429, headers: { "retry-after": "0.2" } }),
    new Response(null, { status: 204 }),
  ]);

  const started = Date.now();
  await client(waited.fetch).remove("sandbox", "ref-1");

  expect(Date.now() - started).toBeGreaterThanOrEqual(190);
  expect(waited.calls).toHaveLength(2);

  const tooLong = fakeFetch([
    new Response(null, { status: 503, headers: { "retry-after": "60" } }),
  ]);

  const error = await rejection(client(tooLong.fetch).remove("sandbox", "ref-1"));

  expect(error.code).toBe("UNAVAILABLE");
  expect(tooLong.calls).toHaveLength(1);
});

test("the overall budget stops retries early", async () => {
  const started = Date.now();
  let attempts = 0;

  const error = await rejection(
    withRetry({ attempts: 10, timeoutMs: 100, budgetMs: 350, backoffMs: [10] }, async (signal) => {
      attempts++;
      await new Promise((_, fail) => signal.addEventListener("abort", () => fail(signal.reason)));
    }),
  );

  expect(error.code).toBe("TIMEOUT");
  expect(attempts).toBeLessThan(5);
  expect(Date.now() - started).toBeLessThan(1000);
});

test("defaults: three attempts, four seconds each, fifteen in all", () => {
  expect(client(fakeFetch([]).fetch).policy).toMatchObject({ attempts: 3, budgetMs: 2000 });
  expect(new StateClient({ url: "https://x.example", org: "o", token: () => "t" }).policy).toEqual({
    attempts: 3,
    timeoutMs: 4000,
    budgetMs: 15_000,
    backoffMs: [300, 800],
  });
});

test("the contract's paths, methods and headers", async () => {
  const fake = fakeFetch([
    Response.json({ id: "sbx_abcdefghijklmnopqrst", version: "v1" }, { status: 201 }),
    Response.json({ id: "sbx_abcdefghijklmnopqrst", version: "v2" }),
    new Response(null, { status: 204 }),
    new Response(null, { status: 204 }),
    Response.json({
      orgId: "org_one",
      sandboxes: [],
      total: 0,
      pageSize: 50,
      nextCursor: null,
    }),
    Response.json({ id: "sbx_abcdefghijklmnopqrst", archivedAt: "2026-12-02T15:00:00.000Z" }),
  ]);

  const cloud = client(fake.fetch);

  await cloud.register("ref-1", record);
  await cloud.put("ref-1", { ...record, status: "failed" });
  await cloud.remove("sandbox", "ref-1");
  await cloud.seen(["ref-1", "ref-2"]);
  await cloud.fleet({ name: "web" });
  await cloud.archive("sbx_abcdefghijklmnopqrst");

  expect(fake.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
    "PUT https://cloud.example.com/api/orgs/org_one/state/sandbox/ref-1",
    "PUT https://cloud.example.com/api/orgs/org_one/state/sandbox/ref-1",
    "DELETE https://cloud.example.com/api/orgs/org_one/state/sandbox/ref-1",
    "POST https://cloud.example.com/api/orgs/org_one/state/sandbox/seen",
    "GET https://cloud.example.com/api/orgs/org_one/fleet?name=web",
    "POST https://cloud.example.com/api/orgs/org_one/sandboxes/sbx_abcdefghijklmnopqrst/archive",
  ]);
  expect(fake.calls[0]?.headers.get("if-none-match")).toBe("*");
  expect(fake.calls[1]?.headers.get("if-none-match")).toBeNull();
  expect(fake.calls[0]?.headers.get("authorization")).toBe("Bearer tok");
  expect(fake.calls[1]?.body).toEqual({ record: { ...record, status: "failed" } });
  expect(fake.calls[3]?.body).toEqual({ refs: ["ref-1", "ref-2"] });
});

test("supports full StateStore operations across sandbox, image and snapshot kinds", async () => {
  const image = {
    format: 1 as const,
    kind: "image" as const,
    name: "node22",
    status: "built",
    provider: "e2b",
    profile: "p",
  };

  const snapshot = {
    format: 1 as const,
    kind: "snapshot" as const,
    name: "snap-1",
    status: "captured",
    provider: "boxd",
  };

  const fake = fakeFetch([
    Response.json({ id: "img_abcdefghijklmnopqrst", version: "v1" }, { status: 201 }),
    Response.json({ id: "img_abcdefghijklmnopqrst", record: image, version: "v1" }),
    Response.json({ id: "img_abcdefghijklmnopqrst", version: "v2" }),
    Response.json({ refs: ["node22"], cursor: "node22" }),
    Response.json({ id: "snp_abcdefghijklmnopqrst", version: "s1" }, { status: 201 }),
    new Response(null, { status: 404 }),
    new Response(null, { status: 204 }),
  ]);

  const cloud = client(fake.fetch);

  expect(await cloud.putRecord("image", "node22", image, { create: true })).toEqual({
    id: "img_abcdefghijklmnopqrst",
    version: "v1",
  });
  expect(await cloud.getRecord("image", "node22")).toEqual({
    id: "img_abcdefghijklmnopqrst",
    record: image,
    version: "v1",
  });
  expect(await cloud.putRecord("image", "node22", image, { version: "v1" })).toEqual({
    id: "img_abcdefghijklmnopqrst",
    version: "v2",
  });
  expect(await cloud.list("image", undefined, 10)).toEqual({ refs: ["node22"], cursor: "node22" });
  expect(await cloud.putRecord("snapshot", "snap-1", snapshot, { create: true })).toEqual({
    id: "snp_abcdefghijklmnopqrst",
    version: "s1",
  });
  expect(await cloud.getRecord("snapshot", "missing")).toBeNull();
  await cloud.remove("snapshot", "snap-1", "s1");

  expect(fake.calls[0]?.headers.get("if-none-match")).toBe("*");
  expect(fake.calls[2]?.headers.get("if-match")).toBe("v1");
  expect(fake.calls[6]?.headers.get("if-match")).toBe("s1");
  expect(fake.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    "PUT https://cloud.example.com/api/orgs/org_one/state/image/node22",
    "GET https://cloud.example.com/api/orgs/org_one/state/image/node22",
    "PUT https://cloud.example.com/api/orgs/org_one/state/image/node22",
    "GET https://cloud.example.com/api/orgs/org_one/state/image?limit=10",
    "PUT https://cloud.example.com/api/orgs/org_one/state/snapshot/snap-1",
    "GET https://cloud.example.com/api/orgs/org_one/state/snapshot/missing",
    "DELETE https://cloud.example.com/api/orgs/org_one/state/snapshot/snap-1",
  ]);
});
