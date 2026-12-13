import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProviderServer } from "@beachside-internal/provider-fake/server";
import { ResourceReference } from "beachside";
import { ObservedSandboxRecord } from "beachside/reporting";
import { cloudStateTarget } from "../src/cloud-auth";
import { cloudStateClient } from "../src/cloud-state";
import { trySandbox } from "../src/init";
import { Output } from "../src/output";
import { Session } from "../src/session";
import { z } from "zod";
import { runCli } from "./run-cli";

// Failing cloud calls wait out the retry backoff in each CLI run.
setDefaultTimeout(30_000);

const fixture = join(import.meta.dir, "fake-adapter.ts");
const providerToken = "local-test-token-12345";
const sessionToken = "cloud-session-token-0123456789abcdef";
const workflowToken = "bsw_workflow-secret-token-0123456789abcdef";
const oidcRequestToken = "gh-actions-oidc-request-secret-0123456789";

let root: string;
let dir: string;
let provider: Awaited<ReturnType<typeof startFakeProviderServer>>;
let cloud: ReturnType<typeof Bun.serve>;
let githubOidc: ReturnType<typeof Bun.serve>;
let oidcExchangeResult: "ok" | "not_trusted" | "ambiguous" = "ok";

type Seen = { method: string; path: string; kind?: string; status?: string; body: unknown };

const SentRecord = z.looseObject({
  kind: z.string(),
  status: z.string(),
  name: z.string(),
  provider: z.string().optional(),
});

type SentRecord = z.infer<typeof SentRecord>;

type Row = { id: string; record: SentRecord; version: string };

let seen: Seen[] = [];

const Sent = z.object({ record: SentRecord });

/** Active rows the fake cloud keeps, by org/kind/ref. */
let activeRows: Map<string, Row>;

/** Failed or archived rows kept for fleet history. */
let historyRows: { org: string; kind: string; ref: string; row: Row; archivedAt: string | null }[];
let seq = 0;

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

/** Answers for the fake cloud: return a status to fail a call that matches, else undefined. */
let fail: (call: Seen) => number | undefined;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "beachside-cloud-state-")));
  provider = await startFakeProviderServer({
    hostname: "127.0.0.1",
    port: 0,
    statePath: join(root, "fake.json"),
    token: providerToken,
    testMode: true,
  });

  githubOidc = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${oidcRequestToken}`)
        return Response.json({ error: "unauthorized" }, { status: 401 });

      const audience = new URL(request.url).searchParams.get("audience");

      return Response.json({ value: `gh-oidc-jwt:${audience ?? ""}` });
    },
  });

  cloud = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const body = request.method === "GET" ? null : await request.json().catch(() => null);
      const record = Sent.safeParse(body).data?.record;

      const call: Seen = {
        method: request.method,
        path: pathname,
        kind: record?.kind,
        status: record?.status,
        body,
      };

      seen.push(call);

      if (pathname === "/api/auth/github-oidc" && request.method === "POST") {
        if (oidcExchangeResult === "not_trusted")
          return Response.json(
            { error: { code: "workflow_not_trusted", message: "Workflow is not trusted." } },
            { status: 403 },
          );

        if (oidcExchangeResult === "ambiguous")
          return Response.json(
            { error: { code: "ambiguous_org", message: "Multiple orgs match." } },
            { status: 409 },
          );

        return Response.json(
          {
            token: workflowToken,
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
              runId: "12345",
            },
          },
          { headers: { "cache-control": "no-store" } },
        );
      }

      const authHeader = request.headers.get("authorization");

      if (authHeader !== `Bearer ${sessionToken}` && authHeader !== `Bearer ${workflowToken}`)
        return Response.json(
          { error: { code: "unauthenticated", message: "no" } },
          { status: 401 },
        );
      const failed = fail(call);

      if (failed)
        return Response.json({ error: { code: "x", message: "failed" } }, { status: failed });

      if (pathname === "/api/me")
        return Response.json({
          user: { id: "user_1", email: "dev@example.com", name: "" },
          orgs: [
            {
              id: "org_one",
              slug: "one",
              name: "One",
              personal: true,
              role: "owner",
              previousSlugs: [],
            },
          ],
        });

      if (pathname === "/api/auth/sign-out") return Response.json({ success: true });

      if (pathname === "/api/token")
        return Response.json({
          org: { id: "org_one", slug: "one", name: "One" },
          role: "developer",
          name: "ci",
        });
      const match = /^\/api\/orgs\/([^/]+)\/(.*)$/.exec(pathname);

      if (!match) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      const [, org, rest] = match;

      if (rest === "state/sandbox/seen") return new Response(null, { status: 204 });

      if (rest === "fleet") {
        const name = searchParams.get("name");

        const matched = [...activeRows.entries()].flatMap(([key, row]) => {
          if (!key.startsWith(`${org}/sandbox/`) || (name && row.record.name !== name)) return [];

          return [
            {
              id: row.id,
              ref: key.split("/")[2]!,
              name: row.record.name,
              provider: row.record.provider ?? "fake",
              status: row.record.status === "created" ? "running" : row.record.status,
              user: { id: "user_1", name: "Dev" },
              createdAt: "2026-12-02T15:00:00.000Z",
              updatedAt: "2026-12-02T15:00:00.000Z",
              lastSeenAt: "2026-12-02T15:00:00.000Z",
              archivedAt: null,
            },
          ];
        });

        return Response.json({
          orgId: org,
          sandboxes: matched,
          total: matched.length,
          pageSize: 200,
          nextCursor: null,
        });
      }

      const archive = /^sandboxes\/(sbx_[0-9a-z]{20})\/archive$/.exec(rest!);

      if (archive) {
        const targetId = archive[1]!;

        for (const [key, row] of activeRows) {
          if (row.id === targetId && key.startsWith(`${org}/`)) {
            activeRows.delete(key);
            const [, kind, ref] = key.split("/");
            historyRows.push({
              org: org!,
              kind: kind!,
              ref: ref!,
              row,
              archivedAt: "2026-12-02T15:00:00.000Z",
            });

            return Response.json({ id: targetId, archivedAt: "2026-12-02T15:00:00.000Z" });
          }
        }

        return Response.json({ id: targetId, archivedAt: "2026-12-02T15:00:00.000Z" });
      }

      const listMatch = /^state\/(sandbox|image|snapshot)$/.exec(rest!);

      if (listMatch && request.method === "GET") {
        const kind = listMatch[1]!;
        const prefix = `${org}/${kind}/`;
        const cursor = searchParams.get("cursor");

        const refs = [...activeRows.keys()]
          .flatMap((key) => {
            if (!key.startsWith(prefix)) return [];
            const ref = key.slice(prefix.length);

            return !cursor || ref > cursor ? [ref] : [];
          })
          .sort();

        return Response.json({ refs });
      }

      const itemMatch = /^state\/(sandbox|image|snapshot)\/([a-z0-9_-]+)$/.exec(rest!);

      if (!itemMatch) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      const [, kind, ref] = itemMatch;
      const key = `${org}/${kind}/${ref}`;
      const existing = activeRows.get(key);

      if (request.method === "GET") {
        if (!existing) return Response.json({ error: { code: "not_found" } }, { status: 404 });

        return Response.json(existing);
      }

      if (request.method === "DELETE") {
        const ifMatch = request.headers.get("if-match");

        if (existing && ifMatch && existing.version !== ifMatch)
          return Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 });
        activeRows.delete(key);

        return new Response(null, { status: 204 });
      }

      if (request.method === "PUT" && record) {
        const ifNoneMatch = request.headers.get("if-none-match") === "*";
        const ifMatch = request.headers.get("if-match");

        if (ifNoneMatch && existing)
          return Response.json({ error: { code: "conflict", message: "taken" } }, { status: 409 });

        if (ifMatch && (!existing || existing.version !== ifMatch))
          return Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 });

        seq++;
        const id = existing?.id ?? `${idPrefix(kind!)}${String(seq).padStart(20, "0")}`;
        const version = `v${seq}`;
        const next: Row = { id, record, version };

        if (record.status === "failed") {
          activeRows.delete(key);
          historyRows.push({ org: org!, kind: kind!, ref: ref!, row: next, archivedAt: null });
        } else {
          activeRows.set(key, next);
        }

        return Response.json({ id, version }, { status: existing ? 200 : 201 });
      }

      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
  });
});

afterAll(async () => {
  await githubOidc.stop(true);
  await cloud.stop(true);
  await provider.stop(true);
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await fetch(new URL("/_test/reset", provider.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${providerToken}`, "Content-Type": "application/json" },
    body: "{}",
  });
  dir = await mkdtemp(join(root, "case-"));
  seen = [];
  activeRows = new Map();
  historyRows = [];
  seq = 0;
  fail = () => undefined;
  oidcExchangeResult = "ok";
  await writeConfig({ org: "org_one" });
});

async function writeConfig(options: {
  org?: string | null;
  url?: string;
  reporting?: boolean;
  state?: { kind: "fs"; dir?: string } | { kind: "cloud" };
}) {
  const url = options.url ?? cloud.url.origin;
  const org = options.org === undefined ? "org_one" : options.org;

  await writeFile(
    join(dir, "beachside.json"),
    JSON.stringify({
      default: "fake",
      profiles: { fake: { module: fixture, export: "fake" } },
      ...(options.state && { state: options.state }),
      ...(org && {
        cloud: {
          url,
          token: sessionToken,
          org,
          ...(options.reporting !== undefined && { reporting: options.reporting }),
        },
      }),
    }),
  );
}

async function cli(args: string[], env: Record<string, string> = {}) {
  const { code, stdout, stderr } = await runCli(args, {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "",
      BEACHSIDE_TELEMETRY: "0",
      HOME: dir,
      BEACHSIDE_CONFIG: join(dir, "beachside.json"),
      BEACHSIDE_FAKE_URL: provider.url.origin,
      BEACHSIDE_FAKE_TOKEN: providerToken,
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      NO_PROXY: "127.0.0.1,localhost",
      ...env,
    },
  });

  expect(stdout + stderr).not.toContain(sessionToken);
  expect(stdout + stderr).not.toContain(workflowToken);
  expect(stdout + stderr).not.toContain(oidcRequestToken);

  return { code, stdout, stderr };
}

async function providerSandboxes(): Promise<{ state: string }[]> {
  const response = await fetch(new URL("/_test/state", provider.url), {
    headers: { Authorization: `Bearer ${providerToken}` },
  });

  return (await response.json()).resources;
}

const create = ["create", "--name", "web", "--prepared", "fake-starter"];

test("signed-in CLI uses Beachside Cloud as its sole state store without writing local state files", async () => {
  const created = await cli(create);
  expect(created.stderr).toBe("");
  expect(created.code).toBe(0);

  // Cloud holds the full record (including profile); local FsStateStore has nothing.
  const stored = activeRows.get("org_one/sandbox/web");
  expect(stored?.record).toMatchObject({
    name: "web",
    status: "created",
    profile: "fake",
  });
  expect(
    await readdir(join(dir, ".config", "beachside", "state", "sandboxes")).catch(() => []),
  ).toEqual([]);

  // ls, inspect, and rm all operate directly against Cloud state.
  const listed = await cli(["ls", "--json"]);
  expect(listed.code).toBe(0);
  expect(JSON.parse(listed.stdout).data.sandboxes).toEqual([
    expect.objectContaining({ name: "web", profile: "fake" }),
  ]);

  const inspected = await cli(["inspect", "web", "--json"]);
  expect(inspected.code).toBe(0);
  expect(JSON.parse(inspected.stdout).data).toMatchObject({ name: "web", profile: "fake" });

  expect((await cli(["rm", "web"])).code).toBe(0);
  expect(activeRows.size).toBe(0);
  expect((await providerSandboxes()).every((s) => s.state === "destroyed")).toBe(true);
});

test("an org API token in BEACHSIDE_TOKEN signs in without `beachside login`, for CI", async () => {
  await writeConfig({ org: null });
  const env = { BEACHSIDE_TOKEN: sessionToken };

  expect((await cli(create, env)).code).toBe(0);
  expect(activeRows.get("org_one/sandbox/web")?.record).toMatchObject({ status: "created" });
  expect(seen.some((call) => call.path === "/api/token")).toBe(true);

  expect((await cli(["rm", "web"], env)).code).toBe(0);
  expect(activeRows.size).toBe(0);

  const refused = await cli(["ls"], { BEACHSIDE_TOKEN: "bst_wrong" });
  expect(refused.code).not.toBe(0);
  expect(refused.stderr).toContain("refused BEACHSIDE_TOKEN");
  expect(refused.stderr).not.toContain("bst_wrong");
});

test("when Cloud is unreachable, create and ls fail cleanly with local escape hatch hint", async () => {
  await writeConfig({ org: "org_one", url: "http://127.0.0.1:9" });

  const created = await cli(create, { BEACHSIDE_CLOUD_URL: "http://127.0.0.1:9" });
  expect(created.code).toBe(7);
  expect(created.stderr).toContain("Beachside Cloud is unreachable, retrying (2 of 3)");
  expect(created.stderr).toContain("Beachside Cloud is unreachable (unreachable after 3 tries)");
  expect(created.stderr).toContain("--state-dir");
  expect(created.stderr).toContain('"state": { "kind": "fs" }');
  expect(await providerSandboxes()).toEqual([]);

  const listed = await cli(["ls"], { BEACHSIDE_CLOUD_URL: "http://127.0.0.1:9" });
  expect(listed.code).toBe(7);
  expect(listed.stderr).toContain("Beachside Cloud is unreachable");
});

test("a provider refusal settles the Cloud row to failed and frees the name immediately", async () => {
  const refused = await cli(["create", "--name", "web", "--prepared", "missing-image"]);
  expect(refused.code).not.toBe(0);
  expect(activeRows.size).toBe(0);
  expect(historyRows).toEqual([
    expect.objectContaining({
      org: "org_one",
      kind: "sandbox",
      ref: "web",
      row: expect.objectContaining({
        record: expect.objectContaining({ name: "web", status: "failed" }),
      }),
    }),
  ]);

  // Reusing the name succeeds immediately.
  expect((await cli(create)).code).toBe(0);
});

test("rm destroys at the provider first and gives a clear recovery message if Cloud DELETE fails", async () => {
  expect((await cli(create)).code).toBe(0);

  fail = (call) => (call.method === "DELETE" ? 503 : undefined);
  const removed = await cli(["rm", "web"]);

  expect(removed.code).not.toBe(0);
  // Provider sandbox is already destroyed!
  expect((await providerSandboxes()).every((s) => s.state === "destroyed")).toBe(true);
  // Clear recovery message names the sandbox and recovery commands.
  expect(removed.stderr).toContain("Destroyed web at");
  expect(removed.stderr).toContain("beachside rm --force web");
  expect(removed.stderr).toContain("beachside archive web");
});

test("--state-dir, BEACHSIDE_STATE_DIR, state.kind: fs, and legacy cloud.reporting: false force local FsStateStore", async () => {
  // 1. --state-dir overrides Cloud even when signed in.
  const customDir = join(dir, "local-override");
  expect((await cli(["--state-dir", customDir, ...create])).code).toBe(0);
  expect(seen).toEqual([]);
  expect(await readdir(join(customDir, "sandboxes"))).toEqual(["web.json"]);

  // 2. BEACHSIDE_STATE_DIR overrides Cloud even when signed in.
  const envDir = join(dir, "env-override");
  expect(
    (
      await cli(["create", "--name", "env-box", "--prepared", "fake-starter"], {
        BEACHSIDE_STATE_DIR: envDir,
      })
    ).code,
  ).toBe(0);
  expect(seen).toEqual([]);
  expect(await readdir(join(envDir, "sandboxes"))).toEqual(["env-box.json"]);

  // 3. state.kind: "fs" in beachside.json forces local FsStateStore.
  await writeConfig({ org: "org_one", state: { kind: "fs", dir: "fs-state" } });
  expect((await cli(["create", "--name", "local-box", "--prepared", "fake-starter"])).code).toBe(0);
  expect(seen).toEqual([]);
  expect(await readdir(join(dir, "fs-state", "sandboxes"))).toEqual(["local-box.json"]);

  // 4. Legacy cloud.reporting: false opt-out keeps local FsStateStore.
  await writeConfig({ org: "org_one", reporting: false });
  expect((await cli(["create", "--name", "optout-box", "--prepared", "fake-starter"])).code).toBe(
    0,
  );
  expect(seen).toEqual([]);
});

test("state.kind: cloud requires sign-in instead of silently falling back to local state", async () => {
  await writeConfig({ org: null, state: { kind: "cloud" } });
  const res = await cli(["ls"]);

  expect(res.code).toBe(5);
  expect(res.stderr).toContain("Not signed in to Beachside Cloud");
});

test("archive frees the name in Cloud without touching the provider sandbox and lets CLI recreate it", async () => {
  expect((await cli(create)).code).toBe(0);

  const archived = await cli(["archive", "web"]);
  expect(archived.code).toBe(0);
  expect(archived.stdout).toContain("archived web");
  expect(archived.stdout).toContain("does not touch the sandbox at the provider");
  expect(activeRows.size).toBe(0);
  expect(await providerSandboxes()).toHaveLength(1);

  // Archived row is gone from ls and the name can immediately be created again via the CLI.
  const listed = await cli(["ls", "--json"]);
  expect(JSON.parse(listed.stdout).data.sandboxes).toEqual([]);
  expect((await cli(create)).code).toBe(0);
  expect(activeRows.has("org_one/sandbox/web")).toBe(true);
});

test("SDK-created sandboxes stored under sbx_ refs can be inspected and removed by name", async () => {
  expect((await cli(["create", "--name", "tmp-for-ref", "--prepared", "fake-starter"])).code).toBe(
    0,
  );
  const createdRow = activeRows.get("org_one/sandbox/tmp-for-ref")!;
  activeRows.delete("org_one/sandbox/tmp-for-ref");
  const { receipt: _receipt, ...reference } = ResourceReference.parse(createdRow.record.reference);

  // Simulate an SDK ObservedSandboxRecord keyed by an sbx_ ref rather than its user-facing name.
  const sdkRef = "sbx_sdk0123456789abcdefghjkmnp";
  activeRows.set(`org_one/sandbox/${sdkRef}`, {
    id: createdRow.id,
    version: "v99",
    record: ObservedSandboxRecord.parse({
      format: 1,
      kind: "sandbox",
      name: "sdk-worker",
      status: "created",
      provider: "fake",
      createdAt: "2026-12-03T12:00:00.000Z",
      labels: {},
      reference,
    }),
  });

  const inspected = await cli(["inspect", "sdk-worker", "--json"]);
  expect(inspected).toMatchObject({ code: 0 });
  expect(JSON.parse(inspected.stdout).data).toMatchObject({ name: "sdk-worker" });

  expect((await cli(["ls", "--json"])).code).toBe(0);
  expect(seen.find((call) => call.path.endsWith("/seen"))?.body).toEqual({ refs: [sdkRef] });

  expect((await cli(["rm", "sdk-worker"])).code).toBe(0);
  expect(activeRows.has(`org_one/sandbox/${sdkRef}`)).toBe(false);
});

const cacheDir = () => join(dir, ".config", "beachside", "cloud-cache");

async function cachedFiles(): Promise<string[]> {
  const orgs = await readdir(cacheDir()).catch((): string[] => []);

  const found = await Promise.all(
    orgs.map((org) => readdir(join(cacheDir(), org, "sandboxes")).catch((): string[] => [])),
  );

  return found.flat().filter((file) => file.endsWith(".json"));
}

test("inspect finds a recently cached sandbox without asking Beachside Cloud", async () => {
  expect((await cli(create)).code).toBe(0);
  expect(await cachedFiles()).toEqual(["web.json"]);
  const cloudId = activeRows.get("org_one/sandbox/web")!.id;

  seen = [];
  fail = () => 503;
  const inspected = await cli(["inspect", cloudId, "--json"]);

  expect(inspected.code).toBe(0);
  expect(JSON.parse(inspected.stdout).data).toMatchObject({ name: "web" });
  // Fire-and-forget operation summaries flush on exit; no Cloud state lookup should occur.
  expect(seen.filter((call) => !call.path.endsWith("/operations"))).toEqual([]);
});

test("an old cached copy is never used, even when Beachside Cloud is unreachable", async () => {
  expect((await cli(create)).code).toBe(0);
  const [org] = await readdir(cacheDir());
  const file = join(cacheDir(), org!, "sandboxes", "web.json");
  const entry = JSON.parse(await Bun.file(file).text());
  await writeFile(file, JSON.stringify({ ...entry, cachedAt: Date.now() - 6 * 60_000 }));

  seen = [];
  expect((await cli(["inspect", "web"])).code).toBe(0);
  expect(
    seen.some((call) => call.method === "GET" && call.path.endsWith("/state/sandbox/web")),
  ).toBe(true);

  await writeFile(file, JSON.stringify({ ...entry, cachedAt: Date.now() - 6 * 60_000 }));
  fail = () => 503;
  const offline = await cli(["inspect", "web"]);

  expect(offline.code).toBe(7);
  expect(offline.stderr).toContain("Beachside Cloud is unreachable");
  // The expired copy is gone from disk, not just ignored.
  expect(await cachedFiles()).toEqual([]);
});

test("ls drops cached records Beachside Cloud no longer has", async () => {
  expect((await cli(create)).code).toBe(0);
  activeRows.delete("org_one/sandbox/web");

  expect((await cli(["ls", "--offline"])).code).toBe(0);
  expect(await cachedFiles()).toEqual([]);
});

test("a cached record for a sandbox the provider no longer has is dropped with a clear error", async () => {
  expect((await cli(create)).code).toBe(0);
  const [org] = await readdir(cacheDir());
  const file = join(cacheDir(), org!, "sandboxes", "web.json");
  const entry = await Bun.file(file).text();

  // A teammate removed it: the provider sandbox and cloud record are gone, this copy is not.
  expect((await cli(["rm", "web"])).code).toBe(0);
  await writeFile(file, entry);

  const inspected = await cli(["inspect", "web"]);

  expect(inspected.code).toBe(3);
  expect(inspected.stderr).toContain("no longer has sandbox web");
  expect(await cachedFiles()).toEqual([]);

  // The next lookup asks Beachside Cloud, which no longer knows the name.
  expect((await cli(["inspect", "web"])).stderr).toContain("No sandbox named web");
});

test("logout removes cached records", async () => {
  expect((await cli(create)).code).toBe(0);
  expect((await cli(["logout"])).code).toBe(0);
  expect(await readdir(cacheDir()).catch(() => null)).toBeNull();
});

test("GitHub Actions OIDC never auto-sends tokens to custom BEACHSIDE_CLOUD_URL, works explicitly, and honors BEACHSIDE_ORG when OIDC is missing", async () => {
  await writeConfig({ org: null });

  const oidcEnv = {
    ACTIONS_ID_TOKEN_REQUEST_URL: `${githubOidc.url.origin}/oidc`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcRequestToken,
  };

  // Custom BEACHSIDE_CLOUD_URL in implicit mode must NOT send GitHub OIDC tokens; falls back locally.
  const customImplicit = await cli(
    ["create", "--name", "local-ci", "--prepared", "fake-starter"],
    oidcEnv,
  );

  expect(customImplicit.code, customImplicit.stderr).toBe(0);
  expect(seen).toEqual([]);
  expect(activeRows.size).toBe(0);
  expect(await readdir(join(dir, ".config", "beachside", "state", "sandboxes"))).toEqual([
    "local-ci.json",
  ]);

  // Explicit BEACHSIDE_ORG exchanges OIDC against custom BEACHSIDE_CLOUD_URL and caches records.
  const explicitEnv = { ...oidcEnv, BEACHSIDE_ORG: "one" };
  const created = await cli(create, explicitEnv);
  expect(created.code, created.stderr).toBe(0);
  expect(activeRows.get("org_one/sandbox/web")?.record).toMatchObject({ status: "created" });
  expect(seen.some((call) => call.path === "/api/auth/github-oidc")).toBe(true);
  expect(await cachedFiles()).toEqual(["web.json"]);

  const removed = await cli(["rm", "web"], explicitEnv);
  expect(removed.code, removed.stderr).toBe(0);
  expect(activeRows.size).toBe(0);

  // Explicit BEACHSIDE_ORG or state.kind: "cloud" fails loudly when untrusted.
  oidcExchangeResult = "not_trusted";
  const explicitOrg = await cli(["ls"], explicitEnv);
  expect(explicitOrg.code).not.toBe(0);
  expect(explicitOrg.stderr).toContain("not trusted");

  await writeConfig({ org: null, state: { kind: "cloud" } });
  const explicitState = await cli(["ls"], oidcEnv);
  expect(explicitState.code).not.toBe(0);
  expect(explicitState.stderr).toContain("not trusted");

  // BEACHSIDE_ORG set without OIDC credentials or BEACHSIDE_TOKEN fails loudly instead of falling back locally.
  await writeConfig({ org: null });
  const missingOidc = await cli(["ls"], { BEACHSIDE_ORG: "one" });
  expect(missingOidc.code).not.toBe(0);
  expect(missingOidc.stderr).toContain("BEACHSIDE_ORG");

  // BEACHSIDE_CLOUD=1 in GitHub Actions without id-token: write fails loudly with an actionable hint.
  const missingOidcInActions = await cli(["ls"], {
    BEACHSIDE_CLOUD: "1",
    GITHUB_ACTIONS: "true",
  });

  expect(missingOidcInActions.code).not.toBe(0);
  expect(missingOidcInActions.stderr).toContain("id-token: write");

  // BEACHSIDE_CLOUD_REPORTING=0 skips OIDC completely.
  seen = [];
  oidcExchangeResult = "ok";
  const optedOut = await cli(["ls"], { ...explicitEnv, BEACHSIDE_CLOUD_REPORTING: "0" });
  expect(optedOut.code, optedOut.stderr).toBe(0);
  expect(seen).toEqual([]);
});

test("GitHub Actions OIDC requires explicit opt-in (BEACHSIDE_CLOUD=1) against default Beachside Cloud URL and populates cloudStateTarget", async () => {
  await writeConfig({ org: null });
  const realFetch = globalThis.fetch;

  const makeSession = (extraEnv: Record<string, string> = {}) =>
    new Session({
      env: {
        HOME: dir,
        BEACHSIDE_CONFIG: join(dir, "beachside.json"),
        ACTIONS_ID_TOKEN_REQUEST_URL: `${githubOidc.url.origin}/oidc`,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcRequestToken,
        ...extraEnv,
      },
      cwd: dir,
      out: new Output(false, { stdout: () => undefined, stderr: () => undefined }),
      flags: { json: false },
      signal: new AbortController().signal,
      stdin: async function* () {},
    });

  let fetchCalls = 0;

  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls++;
      const target = new URL(String(input));

      if (target.origin === "https://cloud.beachsidecompute.com")
        return realFetch(new URL(`${target.pathname}${target.search}`, cloud.url.origin), init);

      return realFetch(input, init);
    },
    { preconnect: realFetch.preconnect },
  );

  try {
    // Without explicit opt-in, ACTIONS_ID_TOKEN_REQUEST_URL alone does NOT request OIDC or contact Cloud.
    const implicit = makeSession();
    expect(await cloudStateClient(implicit)).toBeNull();
    expect(await cloudStateTarget(implicit)).toBeUndefined();
    expect(fetchCalls).toBe(0);

    // With BEACHSIDE_CLOUD=1, trusted workflow exchanges OIDC against default URL and sets cloudStateTarget.
    const trusted = makeSession({ BEACHSIDE_CLOUD: "1" });
    const client = await cloudStateClient(trusted);
    expect(client).not.toBeNull();
    expect(await cloudStateTarget(trusted)).toEqual({
      url: "https://cloud.beachsidecompute.com",
      org: "org_one",
    });

    // Untrusted workflow with explicit BEACHSIDE_CLOUD=1 fails loudly.
    oidcExchangeResult = "not_trusted";
    const untrusted = makeSession({ BEACHSIDE_CLOUD: "1" });
    await expect(cloudStateClient(untrusted)).rejects.toThrow(/not trusted/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('explicit state.kind: "cloud" still writes and deletes Cloud sandbox records when BEACHSIDE_CLOUD_REPORTING=0 or cloud.reporting is false, with zero traces', async () => {
  const spans: unknown[] = [];

  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      spans.push(await req.json().catch(() => null));

      return Response.json({});
    },
  });

  try {
    // 1. Explicit state.kind: "cloud" + BEACHSIDE_CLOUD_REPORTING=0
    await writeConfig({ org: "org_one", state: { kind: "cloud" } });

    const envReportingOff = {
      BEACHSIDE_CLOUD_REPORTING: "0",
      BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces`,
    };

    const created1 = await cli(
      ["create", "--name", "rep-off-env", "--prepared", "fake-starter"],
      envReportingOff,
    );

    expect(created1.code, created1.stderr).toBe(0);
    expect(activeRows.get("org_one/sandbox/rep-off-env")?.record).toMatchObject({
      name: "rep-off-env",
      status: "created",
    });

    const removed1 = await cli(["rm", "rep-off-env"], envReportingOff);
    expect(removed1.code, removed1.stderr).toBe(0);
    expect(activeRows.has("org_one/sandbox/rep-off-env")).toBe(false);

    // 2. Explicit state.kind: "cloud" + cloud.reporting: false
    await writeConfig({ org: "org_one", reporting: false, state: { kind: "cloud" } });

    const created2 = await cli(["create", "--name", "rep-off-cfg", "--prepared", "fake-starter"], {
      BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces`,
    });

    expect(created2.code, created2.stderr).toBe(0);
    expect(activeRows.get("org_one/sandbox/rep-off-cfg")?.record).toMatchObject({
      name: "rep-off-cfg",
      status: "created",
    });

    const removed2 = await cli(["rm", "rep-off-cfg"], {
      BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces`,
    });

    expect(removed2.code, removed2.stderr).toBe(0);
    expect(activeRows.has("org_one/sandbox/rep-off-cfg")).toBe(false);

    expect(seen.some((call) => call.path.includes("/traces/tokens"))).toBe(false);
    expect(seen.some((call) => call.path.includes("/operations"))).toBe(false);
    expect(spans).toHaveLength(0);
  } finally {
    await collector.stop(true);
  }
});

test("beachside run and init trySandbox destroy leaked provider sandboxes on post-create CLOUD_WRITE_FAILED", async () => {
  fail = (call) =>
    call.method === "PUT" && call.kind === "sandbox" && call.status === "created" ? 500 : undefined;

  const runResult = await cli([
    "run",
    "--name",
    "ephemeral-cloud-fail",
    "--prepared",
    "fake-starter",
    "--",
    "echo",
    "hi",
  ]);

  expect(runResult.code).not.toBe(0);
  expect(runResult.stderr).toContain("the sandbox was destroyed, so nothing was run");
  expect(activeRows.has("org_one/sandbox/ephemeral-cloud-fail")).toBe(false);

  // Confirm the leaked sandbox was destroyed on the fake provider (zero running sandboxes remain).
  fail = () => undefined;
  const remoteAfterRun = await cli(["ls", "--remote", "--json"]);
  expect(remoteAfterRun.code, remoteAfterRun.stderr).toBe(0);

  const parsedRunRemote = z
    .object({ data: z.object({ sandboxes: z.array(z.object({ state: z.string() })) }) })
    .parse(JSON.parse(remoteAfterRun.stdout));

  expect(parsedRunRemote.data.sandboxes.map((s) => s.state)).toEqual(["destroyed"]);

  // Also verify init's trySandbox destroys the leaked sandbox on post-create CLOUD_WRITE_FAILED.
  const initFixture = join(import.meta.dir, "init-adapter.ts");

  await writeFile(
    join(dir, "beachside.json"),
    JSON.stringify({
      default: "fake-try",
      profiles: {
        "fake-try": {
          module: initFixture,
          export: "initable",
          config: {
            region: "north",
            environment: { kind: "prepared", value: "fake-starter" },
          },
          credentials: { token: `env:BEACHSIDE_FAKE_TOKEN` },
        },
      },
      cloud: { url: cloud.url.origin, token: sessionToken, org: "org_one" },
    }),
  );

  fail = (call) =>
    call.method === "PUT" && call.kind === "sandbox" && call.status === "created" ? 500 : undefined;

  const session = new Session({
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      BEACHSIDE_CONFIG: join(dir, "beachside.json"),
      BEACHSIDE_FAKE_URL: provider.url.origin,
      BEACHSIDE_FAKE_TOKEN: providerToken,
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      BEACHSIDE_TELEMETRY: "0",
    },
    cwd: dir,
    out: new Output(false, { stdout: () => undefined, stderr: () => undefined }),
    flags: { json: false },
    signal: new AbortController().signal,
    stdin: async function* () {},
  });

  const prevFakeUrl = process.env.BEACHSIDE_FAKE_URL;
  const prevFakeToken = process.env.BEACHSIDE_FAKE_TOKEN;
  process.env.BEACHSIDE_FAKE_URL = provider.url.origin;
  process.env.BEACHSIDE_FAKE_TOKEN = providerToken;

  try {
    const profile = await session.profile();
    const client = await session.connect(profile);

    const tried = await trySandbox(
      session,
      {
        name: profile.name,
        target: {
          id: profile.name,
          official: null,
          module: fixture,
          export: "fake",
          label: "fake",
        },
        setup: null,
        credentials: {},
        secrets: {},
        config: {},
        previous: null,
        keychainId: "test0001",
      },
      client,
    );

    expect(tried).toMatchObject({
      status: "failed",
      phase: "create",
      destroyed: true,
      leftover: null,
      recordedInCloud: false,
    });
  } finally {
    await session.close();

    if (prevFakeUrl === undefined) delete process.env.BEACHSIDE_FAKE_URL;
    else process.env.BEACHSIDE_FAKE_URL = prevFakeUrl;

    if (prevFakeToken === undefined) delete process.env.BEACHSIDE_FAKE_TOKEN;
    else process.env.BEACHSIDE_FAKE_TOKEN = prevFakeToken;
  }

  fail = () => undefined;
  const remoteAfterTry = await cli(["ls", "--remote", "--json"]);
  expect(remoteAfterTry.code, remoteAfterTry.stderr).toBe(0);

  const parsedTryRemote = z
    .object({ data: z.object({ sandboxes: z.array(z.object({ state: z.string() })) }) })
    .parse(JSON.parse(remoteAfterTry.stdout));

  expect(parsedTryRemote.data.sandboxes.map((s) => s.state)).toEqual(["destroyed", "destroyed"]);
  expect(activeRows.size).toBe(0);
});

test("aborting session.ctx.signal does not block box.destroy() Cloud precheck or Cloud record deletion", async () => {
  await writeConfig({ org: "org_one", state: { kind: "cloud" } });

  const abortController = new AbortController();

  const session = new Session({
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      BEACHSIDE_CONFIG: join(dir, "beachside.json"),
      BEACHSIDE_FAKE_URL: provider.url.origin,
      BEACHSIDE_FAKE_TOKEN: providerToken,
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      BEACHSIDE_TELEMETRY: "0",
    },
    cwd: dir,
    out: new Output(false, { stdout: () => undefined, stderr: () => undefined }),
    flags: { json: false },
    signal: abortController.signal,
    stdin: async function* () {},
  });

  const prevFakeUrl = process.env.BEACHSIDE_FAKE_URL;
  const prevFakeToken = process.env.BEACHSIDE_FAKE_TOKEN;
  process.env.BEACHSIDE_FAKE_URL = provider.url.origin;
  process.env.BEACHSIDE_FAKE_TOKEN = providerToken;

  try {
    const profile = await session.profile();
    const client = await session.connect(profile);

    const box = await client.sandboxes.create({
      name: "ctrl-c-cleanup",
      environment: { kind: "prepared", value: "fake-starter" },
      cloud: { fields: { profile: profile.name } },
    });

    expect(activeRows.has("org_one/sandbox/ctrl-c-cleanup")).toBe(true);

    // Simulate SIGINT / Ctrl-C aborting the session's signal before cleanup runs.
    abortController.abort(new Error("SIGINT"));

    // Cleanup calls box.destroy() without a signal; StateClient must still complete precheck + DELETE.
    await box.destroy();

    expect(activeRows.has("org_one/sandbox/ctrl-c-cleanup")).toBe(false);
  } finally {
    await session.close();

    if (prevFakeUrl === undefined) delete process.env.BEACHSIDE_FAKE_URL;
    else process.env.BEACHSIDE_FAKE_URL = prevFakeUrl;

    if (prevFakeToken === undefined) delete process.env.BEACHSIDE_FAKE_TOKEN;
    else process.env.BEACHSIDE_FAKE_TOKEN = prevFakeToken;
  }

  const remoteAfterDestroy = await cli(["ls", "--remote", "--json"]);
  expect(remoteAfterDestroy.code, remoteAfterDestroy.stderr).toBe(0);

  const parsedRemote = z
    .object({ data: z.object({ sandboxes: z.array(z.object({ state: z.string() })) }) })
    .parse(JSON.parse(remoteAfterDestroy.stdout));

  expect(parsedRemote.data.sandboxes.map((s) => s.state)).toEqual(["destroyed"]);
});
