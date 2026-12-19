import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateClient, StateClientError, StateRecordPayload } from "beachside/reporting";
import { z } from "zod";
import { Session } from "../src/session";
import { CloudStateStore, cloudError } from "../src/cloud-store";
import { CliError, Output, describeError, managementExitCode } from "../src/output";
import { type ImageRecord, type SandboxRecord, type SnapshotRecord } from "../src/store";

type StoredRow = { id: string; record: StateRecordPayload; version: string };

const PutBody = z.object({ record: StateRecordPayload });

function idPrefix(kind: string): string {
  switch (kind) {
    case "sandbox":
      return "sbx_";
    case "image":
      return "img_";
    default:
      return "snp_";
  }
}

/** In-memory fake Beachside Cloud StateStore backend matching the org-wide active_ref contract. */
function fakeCloudFetch() {
  const active = new Map<string, StoredRow>();
  const failed: { kind: string; ref: string; record: StateRecordPayload }[] = [];
  const calls: { method: string; path: string; headers: Headers; body: unknown }[] = [];
  let seq = 0;

  const fetcher = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init.method ?? "GET", path: url.pathname, headers, body });

    const seenMatch = /^\/api\/orgs\/[^/]+\/state\/sandbox\/seen$/.exec(url.pathname);

    if (seenMatch) return new Response(null, { status: 204 });

    const listMatch = /^\/api\/orgs\/[^/]+\/state\/(sandbox|image|snapshot)$/.exec(url.pathname);

    if (listMatch && (init.method ?? "GET") === "GET") {
      const kind = listMatch[1]!;
      const cursor = url.searchParams.get("cursor");
      const limit = Number(url.searchParams.get("limit")) || 1000;

      const refs = [...active.keys()]
        .flatMap((k) => {
          if (!k.startsWith(`${kind}/`)) return [];
          const ref = k.slice(kind.length + 1);

          return !cursor || ref > cursor ? [ref] : [];
        })
        .sort();

      const page = refs.slice(0, limit);

      return Response.json({
        refs: page,
        ...(refs.length > limit && { cursor: page.at(-1) }),
      });
    }

    const itemMatch = /^\/api\/orgs\/[^/]+\/state\/(sandbox|image|snapshot)\/([^/]+)$/.exec(
      url.pathname,
    );

    if (!itemMatch) return Response.json({ error: { code: "not_found" } }, { status: 404 });
    const [, kind, ref] = itemMatch;
    const key = `${kind}/${ref}`;
    const existing = active.get(key);

    if ((init.method ?? "GET") === "GET") {
      if (!existing) return Response.json({ error: { code: "not_found" } }, { status: 404 });

      return Response.json(existing);
    }

    if (init.method === "DELETE") {
      const ifMatch = headers.get("if-match");

      if (!existing) return new Response(null, { status: 204 });

      if (ifMatch && existing.version !== ifMatch)
        return Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 });
      active.delete(key);

      return new Response(null, { status: 204 });
    }

    if (init.method === "PUT") {
      const ifNoneMatch = headers.get("if-none-match") === "*";
      const ifMatch = headers.get("if-match");
      const record = PutBody.parse(body).record;

      if (ifNoneMatch && existing)
        return Response.json({ error: { code: "conflict", message: "taken" } }, { status: 409 });

      if (ifMatch && (!existing || existing.version !== ifMatch))
        return Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 });

      seq++;
      const prefix = idPrefix(kind!);
      const id = existing?.id ?? `${prefix}${String(seq).padStart(20, "0")}`;
      const version = `v${seq}`;

      if (record.status === "failed") {
        active.delete(key);
        failed.push({ kind: kind!, ref: ref!, record });
      } else {
        active.set(key, { id, record, version });
      }

      return Response.json({ id, version }, { status: existing ? 200 : 201 });
    }

    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  };

  const fake: typeof fetch = Object.assign(fetcher, { preconnect: fetch.preconnect });

  return { active, failed, calls, fetch: fake };
}

function sandbox(name: string, status: SandboxRecord["status"] = "created"): SandboxRecord {
  return {
    format: 1,
    kind: "sandbox",
    id: "sbx_0123456789abcdefghjkmnpqrs",
    name,
    status,
    profile: "my-boxd",
    provider: "boxd",
    createdAt: "2026-12-03T12:00:00.000Z",
    labels: { env: "dev" },
    reference:
      status === "created"
        ? {
            version: 1,
            kind: "sandbox",
            provider: "boxd",
            scope: { authority: { kind: "org", id: "org-1" }, partition: {} },
            nativeId: "vm-1",
            ownership: "verified-created",
          }
        : null,
  };
}

function image(name: string): ImageRecord {
  return {
    format: 1,
    kind: "image",
    name,
    status: "built",
    profile: "my-e2b",
    provider: "e2b",
    createdAt: "2026-12-03T12:00:00.000Z",
    source: "node:22-slim",
    prepared: {
      kind: "prepared",
      value: "tpl-1",
      provider: "e2b",
      scope: { authority: { kind: "account", id: "acct" }, partition: {} },
    },
    retainedResources: [],
  };
}

function snapshot(name: string): SnapshotRecord {
  return {
    format: 1,
    kind: "snapshot",
    name,
    status: "captured",
    profile: "my-boxd",
    provider: "boxd",
    createdAt: "2026-12-03T12:00:00.000Z",
    sandbox: "web",
    preserve: "filesystem",
    reference: {
      version: 1,
      kind: "snapshot",
      provider: "boxd",
      scope: { authority: { kind: "org", id: "org-1" }, partition: {} },
      nativeId: "snap-1",
      ownership: "verified-created",
    },
  };
}

function makeStore(fetcher: typeof fetch) {
  return new CloudStateStore(
    new StateClient({
      url: "https://cloud.example.com",
      org: "org_one",
      token: () => "tok",
      retry: { backoffMs: [1, 1], timeoutMs: 200, budgetMs: 1000 },
      fetch: fetcher,
    }),
  );
}

test("CloudStateStore supports full CRUD, CAS, and listing across sandbox, image, and snapshot", async () => {
  const fake = fakeCloudFetch();
  const store = makeStore(fake.fetch);

  // Create sandbox -> attaches cloudId on update, omits 26-char client id in Cloud, and preserves full fields.
  const creating = sandbox("web", "creating");
  const { version: v1 } = await store.create("sandbox", "web", creating);

  expect("id" in (fake.active.get("sandbox/web")?.record ?? {})).toBe(false);
  expect("cloudId" in (fake.active.get("sandbox/web")?.record ?? {})).toBe(false);

  await expect(store.create("sandbox", "web", creating)).rejects.toMatchObject({
    code: "CONFLICT",
    message: "Name web is already in use",
  });

  const confirmed = sandbox("web", "created");
  const { version: v2 } = await store.update("sandbox", "web", confirmed, v1);

  expect("id" in (fake.active.get("sandbox/web")?.record ?? {})).toBe(false);
  expect("cloudId" in (fake.active.get("sandbox/web")?.record ?? {})).toBe(false);
  expect(fake.calls.at(-1)?.headers.get("if-match")).toBe(v1);

  await expect(store.update("sandbox", "web", confirmed, v1)).rejects.toMatchObject({
    code: "CONFLICT",
  });

  const loaded = await store.get("sandbox", "web");

  expect(loaded?.version).toBe(v2);
  expect(loaded?.record.cloudId).toBe("sbx_00000000000000000001");
  expect(loaded?.record.profile).toBe("my-boxd");
  expect(await store.list("sandbox")).toEqual({ names: ["web"], cursor: undefined });

  // Images and snapshots work on the exact same StateStore contract.
  await store.create("image", "node22", image("node22"));
  expect((await store.get("image", "node22"))?.record.source).toBe("node:22-slim");
  expect(await store.list("image")).toEqual({ names: ["node22"], cursor: undefined });

  await store.create("snapshot", "cp1", snapshot("cp1"));
  expect((await store.get("snapshot", "cp1"))?.record.sandbox).toBe("web");
  expect(await store.list("snapshot")).toEqual({ names: ["cp1"], cursor: undefined });

  // Remove with current version removes the record.
  await store.remove("sandbox", "web", v2);
  expect(await store.get("sandbox", "web")).toBeNull();
});

test("CloudStateStore.remove deletes a sandbox record directly and frees the name immediately", async () => {
  const fake = fakeCloudFetch();
  const store = makeStore(fake.fetch);

  const { version } = await store.create("sandbox", "web", sandbox("web", "created"));
  await store.remove("sandbox", "web", version);

  expect(await store.get("sandbox", "web")).toBeNull();

  // Name is immediately reusable.
  const reused = await store.create("sandbox", "web", sandbox("web", "created"));

  expect(reused.version).toBeTruthy();
});

test("Cloud keeps setup outcomes without sharing inline commands or local script paths", async () => {
  const fake = fakeCloudFetch();
  const store = makeStore(fake.fetch);
  const record = sandbox("web", "created");

  record.setup = {
    digest: "setup-digest",
    state: "ready",
    sources: ["base", "private.sh", "cmd"],
    request: {
      setups: ["/home/dev/private.sh"],
      commands: ["export TOKEN=test-secret"],
      startups: [],
      startupCommands: ["echo test-startup-secret"],
      defaults: ["base"],
    },
    steps: [{ phase: "setup", name: "export TOKEN=test-secret", status: "ran" }],
  };

  await store.create("sandbox", "web", record);
  const stored = fake.active.get("sandbox/web")?.record;

  expect(stored?.setup).toEqual({
    digest: "setup-digest",
    state: "ready",
    sources: ["base", "cmd"],
    steps: [{ phase: "setup", name: "step 1", status: "ran" }],
  });
  expect(JSON.stringify(stored)).not.toContain("test-secret");
  expect(JSON.stringify(stored)).not.toContain("private.sh");
});

test("CloudStateStore projects SDK ObservedSandboxRecord entries onto their provider profile", async () => {
  const fake = fakeCloudFetch();

  fake.active.set("sandbox/sbx_sdk1234567890abcdef123456", {
    id: "sbx_00000000000000000099",
    version: "v99",
    record: {
      format: 1,
      kind: "sandbox",
      name: "sdk-box",
      status: "created",
      provider: "freestyle",
      createdAt: "2026-12-03T12:00:00.000Z",
      labels: {},
      reference: {
        version: 1,
        kind: "sandbox",
        provider: "freestyle",
        scope: { authority: { kind: "account", id: "acct" }, partition: {} },
        nativeId: "vm-sdk",
        ownership: "verified-created",
      },
    },
  });

  const store = makeStore(fake.fetch);
  const loaded = await store.get("sandbox", "sbx_sdk1234567890abcdef123456");

  expect(loaded?.record.profile).toBe("freestyle");
  expect(loaded?.record.cloudId).toBe("sbx_00000000000000000099");
  expect(loaded?.ref).toBe("sbx_sdk1234567890abcdef123456");
});

test("Session.profileNamed resolves profiles across machines by local name, unique provider, env-only fallback, or explicit --profile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "beachside-profile-named-"));

  try {
    const makeSession = (
      configPath: string,
      flags: { profile?: string; provider?: string } = {},
      env: Record<string, string> = {},
    ) =>
      new Session({
        env: { BEACHSIDE_CONFIG: configPath, ...env },
        cwd: dir,
        out: new Output(false, { stdout: () => {}, stderr: () => {} }),
        flags: { json: false, ...flags },
        signal: new AbortController().signal,
        stdin: async function* () {},
      });

    // 1. Single local profile matching record.provider resolves automatically when record.profile is absent.
    const singlePath = join(dir, "single.json");
    await writeFile(
      singlePath,
      JSON.stringify({
        profiles: {
          "laptop-b-boxd": { provider: "boxd", credentials: { apiKey: "k" }, config: { org: "o" } },
          "laptop-b-e2b": { provider: "e2b", credentials: { apiKey: "k" } },
        },
      }),
    );

    const singleSession = makeSession(singlePath);
    expect((await singleSession.profileNamed("laptop-a-boxd", "boxd")).name).toBe("laptop-b-boxd");

    // 2. Zero local profiles matching official provider falls back to env-only provider resolution.
    const envOnlyPath = join(dir, "empty.json");
    await writeFile(envOnlyPath, JSON.stringify({ profiles: {} }));

    const envOnlySession = makeSession(envOnlyPath, {}, { E2B_API_KEY: "test-key" });
    const fallback = await envOnlySession.profileNamed("laptop-a-e2b", "e2b");
    expect(fallback.provider).toBe("e2b");
    expect(fallback.name).toBe("e2b");

    // 3. Multiple local profiles matching record.provider throws clear USAGE asking for --profile.
    const multiPath = join(dir, "multi.json");
    await writeFile(
      multiPath,
      JSON.stringify({
        profiles: {
          "boxd-work": { provider: "boxd", credentials: { apiKey: "k1" }, config: { org: "o1" } },
          "boxd-home": { provider: "boxd", credentials: { apiKey: "k2" }, config: { org: "o2" } },
        },
      }),
    );

    const multiSession = makeSession(multiPath);
    let caught: unknown;

    try {
      await multiSession.profileNamed("laptop-a-boxd", "boxd");
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof CliError)) throw new Error("expected CliError");
    expect(caught.code).toBe("USAGE");
    expect(caught.message).toContain("boxd-work, boxd-home");
    expect(caught.hint).toContain("--profile");

    // 4. Explicit --profile disambiguates, and mismatched provider is refused.
    const disambiguated = makeSession(multiPath, { profile: "boxd-work" });
    expect((await disambiguated.profileNamed("laptop-a-boxd", "boxd")).name).toBe("boxd-work");

    const mismatched = makeSession(singlePath, { profile: "laptop-b-e2b" });
    await expect(mismatched.profileNamed("laptop-a-boxd", "boxd")).rejects.toMatchObject({
      code: "USAGE",
    });

    // 5. Local profile sharing the same name but configured for a different provider falls through
    //    to the provider-compatible local profile instead of silently using the wrong provider.
    const sameNameWrongProvider = join(dir, "wrong-provider.json");
    await writeFile(
      sameNameWrongProvider,
      JSON.stringify({
        profiles: {
          work: { provider: "e2b", credentials: { apiKey: "k1" } },
          "my-boxd": { provider: "boxd", credentials: { apiKey: "k2" }, config: { org: "o2" } },
        },
      }),
    );

    const wrongProviderSession = makeSession(sameNameWrongProvider);
    expect((await wrongProviderSession.profileNamed("work", "boxd")).name).toBe("my-boxd");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cloudError delegates retryability to StateClientError.retryable", () => {
  for (const code of ["UNAVAILABLE", "TIMEOUT", "UNREACHABLE"] as const) {
    const report = describeError(cloudError(new StateClientError(code, "transient"), "box"));

    expect(report).toMatchObject({ code: "UNAVAILABLE", retryable: true, outcome: "rejected" });
    expect(managementExitCode(report)).toBe(7);
  }

  const unauth = describeError(
    cloudError(new StateClientError("UNAUTHENTICATED", "expired"), "box"),
  );

  const refused = describeError(cloudError(new StateClientError("REFUSED", "bad request"), "box"));

  expect(unauth).toMatchObject({ code: "UNAUTHENTICATED", retryable: false, outcome: "rejected" });
  expect(managementExitCode(unauth)).toBe(5);
  expect(refused).toMatchObject({ code: "CLOUD_REFUSED", retryable: false, outcome: "rejected" });
  expect(managementExitCode(refused)).toBe(1);
});

test("CloudStateStore.get preserves reference.receipt when projecting SDK-written records", async () => {
  const cloud = fakeCloudFetch();
  const receipt = JSON.stringify({ operation: "op_sdk", submission: "sub_sdk" });

  cloud.active.set("sandbox/sdk-box", {
    id: "sbx_00000000000000000099",
    version: "v1",
    record: {
      format: 1,
      kind: "sandbox",
      name: "sdk-box",
      status: "created",
      provider: "e2b",
      createdAt: "2026-12-18T00:00:00.000Z",
      labels: {},
      reference: {
        version: 1,
        kind: "sandbox",
        provider: "e2b",
        scope: { authority: { kind: "account", id: "acc-1" }, partition: { region: "us-east-1" } },
        nativeId: "sbx-e2b-1",
        ownership: "verified-created",
        receipt,
      },
    },
  });

  const client = new StateClient({
    url: "https://cloud.beachsidecompute.com",
    org: "org_1",
    token: () => "bst_test",
    fetch: cloud.fetch,
    retry: { attempts: 1, timeoutMs: 2000, budgetMs: 2000, backoffMs: [1] },
  });

  const store = new CloudStateStore(client);
  const found = await store.get("sandbox", "sdk-box");

  expect(found?.record.profile).toBe("e2b");
  expect(found?.record.reference?.receipt).toBe(receipt);

  for (const [name, badReceipt] of [
    ["sdk-empty-receipt", ""],
    ["sdk-long-receipt", "r".repeat(5000)],
  ] as const) {
    cloud.active.set(`sandbox/${name}`, {
      id: `sbx_0000000000000000010${name.length % 10}`,
      version: "v1",
      record: {
        format: 1,
        kind: "sandbox",
        name,
        status: "created",
        provider: "e2b",
        createdAt: "2026-12-18T00:00:00.000Z",
        labels: {},
        reference: {
          version: 1,
          kind: "sandbox",
          provider: "e2b",
          scope: {
            authority: { kind: "account", id: "acc-1" },
            partition: { region: "us-east-1" },
          },
          nativeId: `sbx-${name}`,
          ownership: "verified-created",
          receipt: badReceipt,
        },
      },
    });

    const projected = await store.get("sandbox", name);

    expect(projected?.record.profile).toBe("e2b");
    expect(projected?.record.reference?.receipt).toBeUndefined();
  }
});
