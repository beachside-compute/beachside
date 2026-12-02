import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxReporter, StateClient } from "beachside/reporting";
// Loads the CLI modules in the order the CLI does; the store and config modules import each other.
import "../src/session";
import { MirroredStateStore } from "../src/mirror";
import { FsStateStore, type SandboxRecord } from "../src/store";

let dir: string;
let cloud: ReturnType<typeof Bun.serve>;
let failing = false;
let hanging = false;
const seen: { method: string; path: string; auth: string | null; body: unknown }[] = [];

beforeAll(() => {
  cloud = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      seen.push({
        method: request.method,
        path: pathname,
        auth: request.headers.get("authorization"),
        body: request.method === "PUT" ? await request.json() : null,
      });

      if (hanging) await Bun.sleep(3000);

      if (failing) return Response.json({ error: { code: "internal" } }, { status: 500 });

      if (request.method === "DELETE") return new Response(null, { status: 204 });

      return Response.json({ version: `v${seen.length}` }, { status: 201 });
    },
  });
});

afterAll(async () => {
  await cloud.stop(true);
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "beachside-mirror-"));
  failing = false;
  hanging = false;
  seen.length = 0;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function mirrored() {
  const client = new StateClient({ url: cloud.url.origin, org: "org_one", token: () => "tok" });
  const reporter = new SandboxReporter(client);

  return { store: new MirroredStateStore(new FsStateStore(dir), reporter), reporter };
}

const record: SandboxRecord = {
  format: 1,
  kind: "sandbox",
  name: "hello",
  status: "creating",
  profile: "work",
  provider: "freestyle",
  createdAt: "2026-12-02T15:00:00.000Z",
  labels: { "beachside.name": "hello" },
  reference: null,
  setup: { digest: null, sources: ["./setup.sh"], state: "ready", steps: [] },
  grant: {
    url: "https://broker.example",
    id: "grant-1",
    integrations: ["openrouter"],
    env: ["OPENROUTER_API_KEY"],
    expiresAt: "2026-12-02T16:00:00.000Z",
  },
};

test("each sandbox write is mirrored in order, without setup, grant or profile", async () => {
  const { store, reporter } = mirrored();
  const { version } = await store.create("sandbox", "hello", record);
  await store.update("sandbox", "hello", { ...record, status: "created" }, version);
  await store.remove("sandbox", "hello");
  await reporter.flush(2000);

  expect(seen.map((call) => `${call.method} ${call.path}`)).toEqual([
    "PUT /api/orgs/org_one/state/sandbox/hello",
    "PUT /api/orgs/org_one/state/sandbox/hello",
    "DELETE /api/orgs/org_one/state/sandbox/hello",
  ]);
  expect(seen[0]?.auth).toBe("Bearer tok");
  expect(seen[1]?.body).toEqual({
    record: {
      format: 1,
      kind: "sandbox",
      name: "hello",
      status: "created",
      provider: "freestyle",
      createdAt: "2026-12-02T15:00:00.000Z",
      labels: { "beachside.name": "hello" },
      reference: null,
    },
  });
});

test("a cloud that fails never fails the local write", async () => {
  failing = true;
  const { store, reporter } = mirrored();
  await store.create("sandbox", "hello", record);
  await reporter.flush(2000);

  expect(seen).toHaveLength(1);
  expect((await store.get("sandbox", "hello"))?.record.name).toBe("hello");
});

test("a custom adapter, an oversized label and a failing callback still leave a report", async () => {
  const client = new StateClient({ url: cloud.url.origin, org: "org_one", token: () => "tok" });

  const reporter = new SandboxReporter(client, () => {
    throw new Error("callback failed");
  });

  const store = new MirroredStateStore(new FsStateStore(dir), reporter);
  failing = true;
  await store.create("sandbox", "first", { ...record, name: "first" });
  await reporter.flush(2000);
  failing = false;
  await store.create("sandbox", "hello", {
    ...record,
    provider: "my-adapter",
    labels: { team: "a", note: "x".repeat(600) },
  });
  await reporter.flush(2000);

  expect(seen.at(-1)?.body).toMatchObject({
    record: { name: "hello", provider: "custom", labels: { team: "a" } },
  });
});

test("a flush that times out stops sending, so the CLI can exit", async () => {
  hanging = true;
  const { store, reporter } = mirrored();
  await store.create("sandbox", "hello", record);
  await store.remove("sandbox", "hello");
  const started = Date.now();

  expect(await reporter.flush(100)).toBe(false);
  expect(Date.now() - started).toBeLessThan(1000);
  expect(seen.map((call) => call.method)).toEqual(["PUT"]);
});
