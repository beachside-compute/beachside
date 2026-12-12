import { expect, test } from "bun:test";
import {
  cloudCause,
  createGitHubOidcTokenProvider,
  describeRetry,
  isGitHubActionsOidcAvailable,
  isGitHubOidcNotTrustedError,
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

test("getRecord, putRecord and cursor fleet pagination handle full records and 404 misses", async () => {
  const image = {
    format: 1 as const,
    kind: "image" as const,
    name: "node22",
    status: "built",
    provider: "e2b",
    profile: "p",
  };

  const fake = fakeFetch([
    Response.json({ id: "img_abcdefghijklmnopqrst", version: "v1" }, { status: 201 }),
    Response.json({ id: "img_abcdefghijklmnopqrst", record: image, version: "v1" }),
    new Response(null, { status: 404 }),
    Response.json({
      orgId: "org_one",
      sandboxes: [],
      total: 0,
      pageSize: 25,
      nextCursor: "1733151600000.sbx_abc",
    }),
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
  expect(await cloud.getRecord("snapshot", "missing")).toBeNull();
  expect(await cloud.fleet({ cursor: "1733151600000.sbx_000", limit: 25 })).toMatchObject({
    pageSize: 25,
    nextCursor: "1733151600000.sbx_abc",
  });

  expect(fake.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    "PUT https://cloud.example.com/api/orgs/org_one/state/image/node22",
    "GET https://cloud.example.com/api/orgs/org_one/state/image/node22",
    "GET https://cloud.example.com/api/orgs/org_one/state/snapshot/missing",
    "GET https://cloud.example.com/api/orgs/org_one/fleet?cursor=1733151600000.sbx_000&limit=25",
  ]);
});

test("GitHubOidcTokenProvider exchanges, caches, deduplicates, and proactively refreshes before expiry", async () => {
  expect(isGitHubActionsOidcAvailable({})).toBe(false);
  expect(
    isGitHubActionsOidcAvailable({
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.test/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-req-token",
    }),
  ).toBe(true);

  let now = Date.parse("2026-12-04T12:00:00.000Z");
  let exchanges = 0;
  const calls: Call[] = [];

  const fetcher: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      calls.push({
        method: init.method ?? "GET",
        url,
        headers: new Headers(init.headers),
        body: init.body ? JSON.parse(String(init.body)) : null,
      });

      if (url.startsWith("https://oidc.github.test/token"))
        return Response.json({ value: `gh-oidc-jwt-${exchanges + 1}` });

      if (url === "https://cloud.example.com/api/auth/github-oidc") {
        exchanges++;

        return Response.json({
          token: `bsw_token_${exchanges}`,
          expiresAt: new Date(now + 15 * 60_000).toISOString(),
          org: { id: "org_one", slug: "one", name: "One" },
          role: "developer",
          integrations: ["openrouter"],
          workflow: {
            repository: "acme/web",
            workflowRef: "acme/web/.github/workflows/ci.yml@refs/heads/main",
            workflowPath: ".github/workflows/ci.yml",
            ref: "refs/heads/main",
            event: "push",
            runId: "12345",
          },
        });
      }

      return Response.json({ id: "sbx_abcdefghijklmnopqrst", version: "v1" }, { status: 201 });
    },
    { preconnect: fetch.preconnect },
  );

  const provider = createGitHubOidcTokenProvider({
    url: "https://cloud.example.com/some/path",
    org: "one",
    env: {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.test/token?foo=bar",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-req-token",
    },
    fetch: fetcher,
    retry: fast,
    now: () => now,
  });

  // Concurrent calls deduplicate into a single OIDC + exchange round-trip.
  const [first, second] = await Promise.all([provider.exchange(), provider.exchange()]);
  expect(first.token).toBe("bsw_token_1");
  expect(second.token).toBe("bsw_token_1");
  expect(exchanges).toBe(1);
  expect(calls[0]?.url).toBe(
    "https://oidc.github.test/token?foo=bar&audience=https%3A%2F%2Fcloud.example.com",
  );
  expect(calls[0]?.headers.get("authorization")).toBe("Bearer gh-req-token");
  expect(calls[1]?.body).toEqual({ token: "gh-oidc-jwt-1", org: "one" });

  // Cached while more than 2 minutes remain.
  now += 12 * 60_000;
  expect(await provider.token()).toBe("bsw_token_1");
  expect(exchanges).toBe(1);

  // Within 2 minutes of expiry, refreshes automatically and StateClient picks up the new token.
  now += 2 * 60_000;

  const state = new StateClient({
    url: "https://cloud.example.com",
    findOrg: (signal) => provider.orgId(signal),
    token: (signal) => provider.token(signal),
    cacheToken: false,
    fetch: fetcher,
    retry: fast,
  });

  await state.register("ref-1", record);
  expect(exchanges).toBe(2);
  expect(calls.at(-1)?.headers.get("authorization")).toBe("Bearer bsw_token_2");
});

test("GitHubOidcTokenProvider classifies only workflow_not_trusted as not-trusted", async () => {
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.test/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-req-token",
  };

  for (const [status, code, expectedNotTrusted] of [
    [403, "workflow_not_trusted", true],
    [404, "not_found", false],
    [403, "org_disabled", false],
    [409, "ambiguous_org", false],
  ] as const) {
    const fake = fakeFetch([
      Response.json({ value: "gh-oidc-jwt" }),
      Response.json({ error: { code, message: `err ${code}` } }, { status }),
    ]);

    const provider = createGitHubOidcTokenProvider({
      url: "https://cloud.example.com",
      env,
      fetch: fake.fetch,
      retry: fast,
    });

    const error = await rejection(provider.exchange());
    expect(error.status).toBe(status);
    expect(error.errorCode).toBe(code);
    expect(isGitHubOidcNotTrustedError(error)).toBe(expectedNotTrusted);
  }
});

test("GitHubOidcTokenProvider cancels underlying fetch when sole caller aborts, and isolates concurrent caller aborts", async () => {
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.test/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-req-token",
  };

  // 1. Sole caller abort cancels underlying fetch and leaves cache empty.
  let fetchAborted = false;
  let markStarted!: () => void;

  const fetchStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  const hangingFetch: typeof fetch = Object.assign(
    (_input: RequestInfo | URL, init: RequestInit = {}) => {
      markStarted();

      return new Promise<Response>((_, reject) => {
        if (init.signal?.aborted) {
          fetchAborted = true;
          reject(init.signal.reason ?? new Error("aborted"));

          return;
        }

        init.signal?.addEventListener(
          "abort",
          () => {
            fetchAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      });
    },
    { preconnect: fetch.preconnect },
  );

  const sole = createGitHubOidcTokenProvider({
    url: "https://cloud.example.com",
    env,
    fetch: hangingFetch,
    retry: fast,
  });

  const c1 = new AbortController();
  const solePromise = sole.exchange(c1.signal);
  await fetchStarted;
  c1.abort();
  const soleError = await rejection(solePromise);
  expect(soleError.code).toBe("INTERRUPTED");
  expect(fetchAborted).toBe(true);
  expect(sole.peek()).toBeUndefined();

  // 2. Concurrent callers sharing exchange and StateClient.orgId: aborting caller 1 does not cancel caller 2.
  let releaseOidc!: () => void;

  const gate = new Promise<void>((resolve) => {
    releaseOidc = resolve;
  });

  const gatedFetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.startsWith("https://oidc.github.test/token")) {
        await gate;

        return Response.json({ value: "gh-oidc-jwt" });
      }

      return Response.json({
        token: "bsw_shared",
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        org: { id: "org_shared", slug: "shared", name: "Shared" },
        role: "developer",
        integrations: ["openrouter"],
        workflow: {
          repository: "acme/web",
          workflowRef: "acme/web/.github/workflows/ci.yml@refs/heads/main",
          workflowPath: ".github/workflows/ci.yml",
          ref: "refs/heads/main",
          event: "push",
          runId: "42",
        },
      });
    },
    { preconnect: fetch.preconnect },
  );

  const shared = createGitHubOidcTokenProvider({
    url: "https://cloud.example.com",
    env,
    fetch: gatedFetch,
    retry: fast,
  });

  const state = new StateClient({
    url: "https://cloud.example.com",
    findOrg: (signal) => shared.orgId(signal),
    token: (signal) => shared.token(signal),
    cacheToken: false,
    fetch: gatedFetch,
    retry: fast,
  });

  const abortFirst = new AbortController();
  const firstLookup = state.orgId(abortFirst.signal);
  const secondLookup = state.orgId();
  abortFirst.abort();
  releaseOidc();

  expect((await rejection(firstLookup)).code).toBe("INTERRUPTED");
  expect(await secondLookup).toBe("org_shared");
});

test("StateClient.touchSnapshotUse posts to /state/snapshot/:ref/use and drains the response body", async () => {
  let drained = false;

  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("ok"));
        controller.close();
      },
      cancel() {
        drained = true;
      },
    }),
    { status: 204 },
  );

  const fake = fakeFetch([response]);

  const state = new StateClient({
    url: "https://cloud.example.com",
    org: "org_one",
    token: () => "bst_test",
    fetch: fake.fetch,
    retry: fast,
  });

  await state.touchSnapshotUse("cache-abc123");

  expect(fake.calls).toHaveLength(1);
  expect(fake.calls[0]?.method).toBe("POST");
  expect(fake.calls[0]?.url).toBe(
    "https://cloud.example.com/api/orgs/org_one/state/snapshot/cache-abc123/use",
  );
  expect(drained || response.bodyUsed).toBe(true);
});

test("StateClient.updateRecord sends If-Match CAS header, preserves extra fields, and rejects empty version or conflicts", async () => {
  const fake = fakeFetch([
    Response.json({ id: "sbx_0123456789abcdefghij", version: "v2" }),
    Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 }),
  ]);

  const state = client(fake.fetch);

  const cliRecord = {
    ...record,
    status: "created",
    profile: "dev-boxd",
    setup: { digest: "abc", state: "ready" },
  };

  const updated = await state.updateRecord("sandbox", "web", cliRecord, "v1");

  expect(updated).toEqual({
    id: "sbx_0123456789abcdefghij",
    record: cliRecord,
    version: "v2",
  });
  expect(fake.calls[0]?.method).toBe("PUT");
  expect(fake.calls[0]?.url).toBe("https://cloud.example.com/api/orgs/org_one/state/sandbox/web");
  expect(fake.calls[0]?.headers.get("if-match")).toBe("v1");
  expect(fake.calls[0]?.headers.get("if-none-match")).toBeNull();
  expect(fake.calls[0]?.body).toEqual({ record: cliRecord });

  // Stale CAS version returns CONFLICT without retries.
  const conflict = await rejection(state.updateRecord("sandbox", "web", cliRecord, "v1"));

  expect(conflict.code).toBe("CONFLICT");
  expect(conflict.retryable).toBe(false);
  expect(fake.calls).toHaveLength(2);

  // Empty version is refused locally before any HTTP call.
  const empty = await rejection(state.updateRecord("sandbox", "web", cliRecord, "   "));

  expect(empty.code).toBe("REFUSED");
  expect(fake.calls).toHaveLength(2);
});

test("StateClient.updateRecord reconciles CONFLICT after a retry when the prior attempt already committed", async () => {
  const targetRecord = {
    ...record,
    status: "created",
    labels: { b: "2", a: "1" },
  };

  // Stored record has identical contents with different JSON key order and bumped version v2.
  const storedRecord = {
    labels: { a: "1", b: "2" },
    status: "created",
    reference: record.reference,
    createdAt: record.createdAt,
    provider: record.provider,
    name: record.name,
    kind: record.kind,
    format: record.format,
  };

  // 1. Attempt 1 fails with transient 503 (lost response after server committed),
  //    attempt 2 receives 412 CONFLICT, and GET confirms the committed record matches.
  const reconciledFetch = fakeFetch([
    Response.json({ error: { message: "gateway timeout" } }, { status: 503 }),
    Response.json({ error: { code: "conflict", message: "stale" } }, { status: 412 }),
    Response.json({
      id: "sbx_0123456789abcdefghij",
      version: "v2",
      record: storedRecord,
    }),
  ]);

  const reconciled = await client(reconciledFetch.fetch).updateRecord(
    "sandbox",
    "web",
    targetRecord,
    "v1",
    { expectedId: "sbx_0123456789abcdefghij" },
  );

  expect(reconciled).toEqual({
    id: "sbx_0123456789abcdefghij",
    record: targetRecord,
    version: "v2",
  });
  expect(reconciledFetch.calls.map((c) => c.method)).toEqual(["PUT", "PUT", "GET"]);

  // 2. Retry CONFLICT where stored record differs (or has a different id) still throws CONFLICT.
  const mismatchFetch = fakeFetch([
    Response.json({ error: { message: "gateway timeout" } }, { status: 503 }),
    Response.json({ error: { code: "conflict", message: "stale" } }, { status: 412 }),
    Response.json({
      id: "sbx_0123456789abcdefghij",
      version: "v2",
      record: { ...storedRecord, status: "suspended" },
    }),
  ]);

  const mismatchErr = await rejection(
    client(mismatchFetch.fetch).updateRecord("sandbox", "web", targetRecord, "v1", {
      expectedId: "sbx_0123456789abcdefghij",
    }),
  );

  expect(mismatchErr.code).toBe("CONFLICT");

  const wrongIdFetch = fakeFetch([
    Response.json({ error: { message: "gateway timeout" } }, { status: 503 }),
    Response.json({ error: { code: "conflict", message: "stale" } }, { status: 412 }),
    Response.json({
      id: "sbx_replacement000000000",
      version: "v2",
      record: storedRecord,
    }),
  ]);

  const wrongIdErr = await rejection(
    client(wrongIdFetch.fetch).updateRecord("sandbox", "web", targetRecord, "v1", {
      expectedId: "sbx_0123456789abcdefghij",
    }),
  );

  expect(wrongIdErr.code).toBe("CONFLICT");
});
