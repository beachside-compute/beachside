import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProviderServer } from "@beachside-internal/provider-fake/server";
import { z } from "zod";

// Failing cloud calls wait out the retry backoff in each CLI process.
setDefaultTimeout(30_000);

const main = join(import.meta.dir, "..", "src", "main.ts");
const fixture = join(import.meta.dir, "fake-adapter.ts");
const providerToken = "local-test-token-12345";
const sessionToken = "cloud-session-token-0123456789abcdef";

let root: string;
let dir: string;
let provider: Awaited<ReturnType<typeof startFakeProviderServer>>;
let cloud: ReturnType<typeof Bun.serve>;

type Seen = { method: string; path: string; status?: string; body: unknown };

let seen: Seen[] = [];

const Sent = z.object({ record: z.object({ status: z.string(), name: z.string() }) });

/** Rows the fake cloud keeps, by org and ref. */
let rows: Map<string, { status: string; name: string }>;

/** Answers for the fake cloud: return a status to fail a call that matches, else undefined. */
let fail: (call: Seen) => number | undefined;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "beachside-cloud-sync-")));
  provider = await startFakeProviderServer({
    hostname: "127.0.0.1",
    port: 0,
    statePath: join(root, "fake.json"),
    token: providerToken,
    testMode: true,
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
        status: record?.status,
        body,
      };

      seen.push(call);

      if (request.headers.get("authorization") !== `Bearer ${sessionToken}`)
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
      const match = /^\/api\/orgs\/([^/]+)\/(.*)$/.exec(pathname);

      if (!match) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      const [, org, rest] = match;

      if (rest === "state/sandbox/seen") return new Response(null, { status: 204 });

      if (rest === "fleet") {
        const name = searchParams.get("name");

        return Response.json({
          orgId: org,
          sandboxes: [...rows]
            .flatMap(([key, row]) => (row.name === name ? [key] : []))
            .map((key, index) => ({
              id: `sbx_${String(index).padStart(20, "0")}`,
              ref: key.split("/")[1],
              name,
              provider: "fake",
              status: "running",
              user: { id: "user_1", name: "Dev" },
              createdAt: "2026-12-02T15:00:00.000Z",
              updatedAt: "2026-12-02T15:00:00.000Z",
              lastSeenAt: "2026-12-02T15:00:00.000Z",
              archivedAt: null,
            })),
          total: 0,
          page: 0,
          pageSize: 50,
        });
      }

      const archive = /^sandboxes\/(sbx_[0-9a-z]{20})\/archive$/.exec(rest!);

      if (archive) return Response.json({ id: archive[1], archivedAt: "2026-12-02T15:00:00.000Z" });
      const ref = /^state\/sandbox\/([a-z0-9_-]+)$/.exec(rest!)?.[1];

      if (!ref) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      const key = `${org}/${ref}`;

      if (request.method === "DELETE") {
        rows.delete(key);

        return new Response(null, { status: 204 });
      }

      if (record) rows.set(key, { status: record.status, name: record.name });

      return Response.json({ id: "sbx_0123456789abcdefghij", version: "v1" }, { status: 201 });
    },
  });
});

afterAll(async () => {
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
  rows = new Map();
  fail = () => undefined;
  await signIn("org_one");
});

async function signIn(org: string | null, url = cloud.url.origin) {
  await writeFile(
    join(dir, "beachside.json"),
    JSON.stringify({
      default: "fake",
      profiles: { fake: { module: fixture, export: "fake" } },
      ...(org && { cloud: { url, token: sessionToken, org } }),
    }),
  );
}

async function cli(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(["bun", main, ...args], {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "",
      BEACHSIDE_TELEMETRY: "0",
      HOME: dir,
      BEACHSIDE_CONFIG: join(dir, "beachside.json"),
      BEACHSIDE_STATE_DIR: join(dir, "state"),
      BEACHSIDE_FAKE_URL: provider.url.origin,
      BEACHSIDE_FAKE_TOKEN: providerToken,
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      NO_PROXY: "127.0.0.1,localhost",
      ...env,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  expect(stdout + stderr).not.toContain(sessionToken);

  return { code, stdout, stderr };
}

async function providerSandboxes(): Promise<{ state: string }[]> {
  const response = await fetch(new URL("/_test/state", provider.url), {
    headers: { Authorization: `Bearer ${providerToken}` },
  });

  return (await response.json()).resources;
}

async function pendingFiles(org = "org_one"): Promise<string[]> {
  return readdir(join(dir, "state", "cloud-pending", org)).catch(() => []);
}

const create = ["create", "--name", "web", "--prepared", "fake-starter"];

const lostConfirm = (call: Seen) =>
  call.method === "PUT" && call.status === "created" ? 503 : undefined;

test("a cloud that is down stops the create before the provider and releases the name", async () => {
  await signIn("org_one", "http://127.0.0.1:9");
  const result = await cli(create, { BEACHSIDE_CLOUD_URL: "http://127.0.0.1:9" });

  expect(result.code).toBe(7);
  expect(result.stderr).toContain("Beachside Cloud is unreachable, retrying (2 of 3)\n");
  expect(result.stderr).toContain("Beachside Cloud is unreachable, retrying (3 of 3)\n");
  expect(result.stderr).toContain(
    "beachside: Beachside Cloud is unreachable (unreachable after 3 tries); try again later, or turn Beachside Cloud sync off with `cloud.reporting: false`\n",
  );
  expect(await providerSandboxes()).toEqual([]);
  expect(await readdir(join(dir, "state", "sandboxes")).catch(() => [])).toEqual([]);
});

test("retry lines are JSON on stderr with --json", async () => {
  let failures = 1;
  fail = (call) => (call.method === "PUT" && failures-- > 0 ? 503 : undefined);
  const result = await cli([...create, "--json"]);

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stderr.trim().split("\n")[0]!)).toEqual({
    event: "cloud_retry",
    attempt: 2,
    attempts: 3,
    cause: "UNAVAILABLE",
  });
  await cli(["rm", "web"]);
});

test("register, create and confirm, then remove destroys first and deletes the record", async () => {
  const created = await cli(create);

  expect(created.code).toBe(0);
  expect(seen.map((call) => `${call.method} ${call.status ?? ""}`)).toEqual([
    "PUT creating",
    "PUT created",
  ]);
  const record = JSON.parse(await readFile(join(dir, "state", "sandboxes", "web.json"), "utf8"));

  expect(record.cloudId).toBe("sbx_0123456789abcdefghij");
  expect(seen[0]?.path).toBe(`/api/orgs/org_one/state/sandbox/${record.id}`);

  seen = [];
  expect((await cli(["rm", "web"])).code).toBe(0);
  expect(await providerSandboxes()).toMatchObject([{ state: "destroyed" }]);
  expect(seen.map((call) => call.method)).toEqual(["DELETE"]);
  expect(rows.size).toBe(0);
});

test("a lost confirm keeps the sandbox, warns, and goes out with the next ls", async () => {
  fail = lostConfirm;
  const created = await cli(create);

  expect(created.code).toBe(0);
  expect(created.stdout).toBe("web\n");
  expect(created.stderr).toContain(
    'warning: web is running, but Beachside Cloud still shows it as "creating" (answered 503 after 3 tries). Run `beachside sync web` to retry now. Otherwise it syncs with your next create, rm, ls or whoami.\n',
  );
  const [file] = await pendingFiles();

  expect((await stat(join(dir, "state", "cloud-pending", "org_one", file!))).mode & 0o777).toBe(
    0o600,
  );
  expect(
    JSON.parse(await readFile(join(dir, "state", "cloud-pending", "org_one", file!), "utf8")),
  ).toMatchObject({ url: cloud.url.origin, org: "org_one", name: "web", op: "put" });

  const listed = await cli(["ls", "--json"]);

  expect(JSON.parse(listed.stdout).data.sandboxes).toMatchObject([{ name: "web", pending: true }]);
  expect(rows.get(`org_one/${file!.slice(0, -5)}`)?.status).toBe("creating");

  fail = () => undefined;
  seen = [];
  const text = await cli(["ls"]);

  expect(text.stdout).toContain("running*");
  expect(seen.map((call) => `${call.method} ${call.path.split("/").at(-1)}`).sort()).toEqual(
    [`PUT ${file!.slice(0, -5)}`, "POST seen"].sort(),
  );
  expect(seen.find((call) => call.path.endsWith("/seen"))?.body).toEqual({
    refs: [file!.slice(0, -5)],
  });
  expect(await pendingFiles()).toEqual([]);
  expect(rows.get(`org_one/${file!.slice(0, -5)}`)?.status).toBe("created");
  expect((await cli(["sync"])).stdout).toBe("Nothing to sync\n");
  await cli(["rm", "web"]);
});

test("a lost delete keeps the destroy and leaves the delete pending for sync", async () => {
  await cli(create);
  fail = (call) => (call.method === "DELETE" ? 503 : undefined);
  const removed = await cli(["rm", "web"]);

  expect(removed.code).toBe(0);
  expect(await providerSandboxes()).toMatchObject([{ state: "destroyed" }]);
  expect(removed.stderr).toContain(
    "warning: web was removed, but Beachside Cloud still shows it as running (answered 503 after 3 tries). Run `beachside sync web` to retry now.",
  );
  expect(await pendingFiles()).toHaveLength(1);

  fail = () => undefined;
  const synced = await cli(["sync", "web"]);

  expect(synced).toMatchObject({ code: 0, stdout: "synced web\n" });
  expect(await pendingFiles()).toEqual([]);
  expect(rows.size).toBe(0);
});

test("a revoked session fails a create at once, and keeps updates pending", async () => {
  fail = lostConfirm;
  await cli(create);
  fail = (call) => (call.method === "PUT" || call.method === "POST" ? 401 : undefined);
  seen = [];
  const second = await cli(["create", "--name", "api", "--prepared", "fake-starter"]);

  expect(second.code).toBe(5);
  expect(second.stderr).toContain(
    "beachside: Beachside Cloud refused the session; run `beachside login`\n",
  );
  expect(second.stderr).not.toContain("retrying");
  expect(seen.map((call) => call.status)).toEqual(["creating"]);
  expect(await providerSandboxes()).toHaveLength(1);

  const listed = await cli(["ls"]);

  expect(listed.code).toBe(0);
  expect(listed.stderr).toContain("note: 1 Beachside Cloud update is still pending");
  expect(await pendingFiles()).toHaveLength(1);
  fail = () => undefined;
  await cli(["rm", "web"]);
});

test("a queue survives sign-out and goes only to the org it was written for", async () => {
  fail = lostConfirm;
  await cli(create);
  fail = () => undefined;

  expect((await cli(["logout"])).code).toBe(0);
  expect(await pendingFiles()).toHaveLength(1);

  seen = [];
  expect((await cli(["ls"])).code).toBe(0);
  expect(seen).toEqual([]);

  await signIn("org_two");
  await cli(["ls"]);

  expect(seen.filter((call) => call.method === "PUT")).toEqual([]);
  expect(await pendingFiles()).toHaveLength(1);

  await signIn("org_one");
  const who = await cli(["whoami"]);

  expect(who.code).toBe(0);
  expect(seen.filter((call) => call.method === "PUT")).toMatchObject([
    { path: expect.stringContaining("/api/orgs/org_one/"), status: "created" },
  ]);
  expect(await pendingFiles()).toEqual([]);
  await cli(["rm", "web"]);
});

test("exec, sh and inspect make no cloud call, even with updates pending", async () => {
  fail = lostConfirm;
  await cli(create);
  fail = () => undefined;
  seen = [];

  await cli(["exec", "web", "--", "true"]);
  await cli(["sh", "web", "-c", "true"]);
  await cli(["inspect", "web"]);

  expect(seen).toEqual([]);
  expect(await pendingFiles()).toHaveLength(1);
  await cli(["rm", "web"]);
});

test("with sync off nothing reaches the cloud", async () => {
  const off = { BEACHSIDE_CLOUD_REPORTING: "0" };

  expect((await cli(create, off)).code).toBe(0);
  expect((await cli(["ls"], off)).code).toBe(0);
  expect((await cli(["rm", "web"], off)).code).toBe(0);
  expect(seen).toEqual([]);
  expect((await cli(["sync"], off)).stderr).toContain("Beachside Cloud sync is off");
});

test("archive resolves a name through the fleet and never touches the provider", async () => {
  await cli(create);
  const archived = await cli(["archive", "web"]);

  expect(archived.code).toBe(0);
  expect(archived.stdout).toBe(
    "archived web (sbx_00000000000000000000)\nThis removes web from the Beachside Cloud fleet and does not touch the sandbox at the provider.\n",
  );
  expect(await providerSandboxes()).toMatchObject([{ state: "running" }]);

  rows.set("org_one/someone-else", { status: "created", name: "web" });
  const ambiguous = await cli(["archive", "web"]);

  expect(ambiguous.code).toBe(1);
  expect(ambiguous.stderr).toContain("2 sandboxes named web in the Beachside Cloud fleet");
  expect(ambiguous.stderr).toContain("sbx_00000000000000000001  Dev");

  expect((await cli(["archive", "sbx_00000000000000000001"])).code).toBe(0);

  await signIn(null);
  const signedOut = await cli(["archive", "web"]);

  expect(signedOut.code).toBe(5);
  expect(signedOut.stderr).toContain("Not signed in to Beachside Cloud");
  await cli(["rm", "web"]);
});
