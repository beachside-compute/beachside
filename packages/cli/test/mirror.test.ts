import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateClient, describeRetry } from "beachside/reporting";
// Loads the CLI modules in the order the CLI does; the store and config modules import each other.
import "../src/session";
import { CloudSync, MirroredStateStore, PendingQueue } from "../src/mirror";
import { CliError, Output } from "../src/output";
import { FsStateStore, newSandboxId, type SandboxRecord } from "../src/store";

let dir: string;
let stderr: string[];

type Call = { method: string; path: string; headers: Headers; body: unknown };

let calls: Call[];

/** How the fake cloud answers: a status per call, in order, then 200/201/204. */
let answers: (number | "reset")[];

async function answer(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  calls.push({
    method: init.method ?? "GET",
    path: url.pathname,
    headers: new Headers(init.headers),
    body: init.body ? JSON.parse(String(init.body)) : null,
  });
  const answer = answers.shift();

  if (answer === "reset") throw new TypeError("connection reset");

  if (answer !== undefined)
    return Response.json({ error: { code: "x", message: "nope" } }, { status: answer });

  if (init.method === "DELETE") return new Response(null, { status: 204 });

  return Response.json({ id: "sbx_0123456789abcdefghij", version: "v1" }, { status: 201 });
}

const fakeFetch: typeof fetch = Object.assign(answer, { preconnect: fetch.preconnect });

/** The CliError a store call failed with. */
async function failure<T>(call: Promise<T>): Promise<CliError> {
  try {
    await call;
  } catch (cause) {
    if (cause instanceof CliError) return cause;
    throw cause;
  }

  throw new Error("expected the call to fail");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "beachside-mirror-"));
  stderr = [];
  calls = [];
  answers = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function connected(
  org = "org_one",
  options: { foreground?: boolean; holds?: (name: string, ref: string) => Promise<boolean> } = {},
) {
  const out = new Output(false, { stdout: () => {}, stderr: (text) => stderr.push(String(text)) });

  const client = new StateClient({
    url: "https://cloud.example.com",
    org,
    token: () => "tok",
    retry: { backoffMs: [1, 1], timeoutMs: 500 },
    fetch: fakeFetch,
    onRetry: (event) => out.event("cloud_retry", {}, describeRetry(event)),
  });

  const queue = new PendingQueue(join(dir, "cloud-pending"));

  const sync = new CloudSync(
    client,
    "https://cloud.example.com",
    org,
    queue,
    out,
    () => options.foreground ?? true,
    options.holds,
  );

  return { sync, queue, store: new MirroredStateStore(new FsStateStore(dir), sync) };
}

const record: SandboxRecord = {
  format: 1,
  kind: "sandbox",
  id: newSandboxId(),
  name: "web",
  status: "creating",
  profile: "work",
  provider: "freestyle",
  createdAt: "2026-12-02T15:00:00.000Z",
  labels: { "beachside.name": "web" },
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

const path = `/api/orgs/org_one/state/sandbox/${record.id}`;

test("a create registers first, keeps the cloud's id, confirms, and deletes on remove", async () => {
  const { store } = connected();
  const { version } = await store.create("sandbox", "web", record);
  const stored = (await store.get("sandbox", "web"))!;

  expect(stored.record.cloudId).toBe("sbx_0123456789abcdefghij");
  expect(stored.version).toBe(version);

  // A write built from the claim keeps the cloud's id; one that changes nothing the cloud keeps
  // (setup state) sends nothing.
  const created = await store.update("sandbox", "web", { ...record, status: "created" }, version);
  await store.update(
    "sandbox",
    "web",
    { ...record, status: "created", setup: { ...record.setup!, state: "failed" } },
    created.version,
  );

  expect((await store.get("sandbox", "web"))?.record.cloudId).toBe("sbx_0123456789abcdefghij");
  await store.remove("sandbox", "web");

  expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
    `PUT ${path}`,
    `PUT ${path}`,
    `DELETE ${path}`,
  ]);
  expect(calls[0]?.headers.get("if-none-match")).toBe("*");
  expect(calls[1]?.headers.get("if-none-match")).toBeNull();
  expect(calls[0]?.headers.get("authorization")).toBe("Bearer tok");
  expect(calls[1]?.body).toEqual({
    record: {
      format: 1,
      kind: "sandbox",
      name: "web",
      status: "created",
      provider: "freestyle",
      createdAt: "2026-12-02T15:00:00.000Z",
      labels: { "beachside.name": "web" },
      reference: null,
    },
  });
});

test("a cloud that cannot be reached fails the create after three tries and releases the name", async () => {
  answers = ["reset", 503, "reset"];
  const { store } = connected();
  const error = await failure(store.create("sandbox", "web", record));

  expect(error.message).toBe(
    "Beachside Cloud is unreachable (unreachable after 3 tries); try again later, or turn Beachside Cloud sync off with `cloud.reporting: false`",
  );
  expect(stderr).toEqual([
    "Beachside Cloud is unreachable, retrying (2 of 3)\n",
    "Beachside Cloud answered 503, retrying (3 of 3)\n",
  ]);
  expect(await store.get("sandbox", "web")).toBeNull();
});

test("a refused session fails the create at once", async () => {
  answers = [401];
  const { store } = connected();

  const error = await failure(store.create("sandbox", "web", record));

  expect(error.code).toBe("UNAUTHENTICATED");
  expect(error.message).toBe("Beachside Cloud refused the session; run `beachside login`");
  expect(calls).toHaveLength(1);
  expect(await store.get("sandbox", "web")).toBeNull();
});

test("a lost confirm is kept on disk with a specific warning, and a resend clears it", async () => {
  const { store, queue, sync } = connected();
  const { version } = await store.create("sandbox", "web", record);
  answers = [503, 503, 503];
  await store.update("sandbox", "web", { ...record, status: "created" }, version);

  expect(stderr.at(-1)).toBe(
    'warning: web is running, but Beachside Cloud still shows it as "creating" (answered 503 after 3 tries). Run `beachside sync web` to retry now. Otherwise it syncs with your next create, rm, ls or whoami.\n',
  );

  const file = join(dir, "cloud-pending", "org_one", `${record.id}.json`);

  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
    url: "https://cloud.example.com",
    org: "org_one",
    ref: record.id,
    name: "web",
    op: "put",
    record: { status: "created" },
    shown: "creating",
  });

  // Another org's queue is separate.
  expect(await connected("org_two").sync.pending()).toEqual([]);

  // The invocation that queued it leaves it to the next command; `sync` sends it.
  expect((await sync.resend()).sent).toEqual([]);
  expect((await sync.resend({ all: true })).sent.map((update) => update.name)).toEqual(["web"]);
  expect(await queue.list("org_one")).toEqual([]);
});

test("the provider destroy comes first; a lost delete replaces a pending put", async () => {
  const { store, queue } = connected();
  const { version } = await store.create("sandbox", "web", record);
  answers = [503, 503, 503];
  await store.update("sandbox", "web", { ...record, status: "created" }, version);
  answers = [503, 503, 503];
  await store.remove("sandbox", "web");

  expect(await store.get("sandbox", "web")).toBeNull();
  expect(stderr.at(-1)).toStartWith(
    'warning: web was removed, but Beachside Cloud still shows it as "creating" (answered 503',
  );
  expect(await queue.list("org_one")).toMatchObject([{ op: "delete", shown: "creating" }]);
});

test("dropping a registered claim confirms the create as failed", async () => {
  const { store } = connected();
  const { version } = await store.create("sandbox", "web", record);
  await store.remove("sandbox", "web", (await store.get("sandbox", "web"))?.version ?? version);

  expect(calls.at(-1)).toMatchObject({ method: "PUT", body: { record: { status: "failed" } } });
});

test("pending files are written whole and the queue folder is private", async () => {
  const { store } = connected();
  const { version } = await store.create("sandbox", "web", record);
  answers = [400];
  await store.update("sandbox", "web", { ...record, status: "created" }, version);

  expect((await stat(join(dir, "cloud-pending", "org_one"))).mode & 0o777).toBe(0o700);
  expect(await readdir(join(dir, "cloud-pending", "org_one"))).toEqual([`${record.id}.json`]);
});

test("a local command queues its updates instead of calling the cloud", async () => {
  const foreground = connected();
  const { version } = await foreground.store.create("sandbox", "web", record);
  const local = connected("org_one", { foreground: false });
  calls = [];
  await local.store.update("sandbox", "web", { ...record, status: "created" }, version);

  expect(calls).toEqual([]);
  expect(stderr).toEqual([]);
  expect(await local.queue.list("org_one")).toMatchObject([
    { op: "put", record: { status: "created" } },
  ]);
});

test("an interrupted update is kept before the command stops", async () => {
  const { store, queue } = connected();
  const { version } = await store.create("sandbox", "web", record);
  answers = [499];
  const interrupted = new AbortController();
  interrupted.abort();

  const client = new StateClient({
    url: "https://cloud.example.com",
    org: "org_one",
    token: () => "tok",
    fetch: fakeFetch,
    signal: interrupted.signal,
  });

  const out = new Output(false, { stdout: () => {}, stderr: () => {} });
  const sync = new CloudSync(client, "https://cloud.example.com", "org_one", queue, out);
  const stopped = new MirroredStateStore(new FsStateStore(dir), sync);

  expect(
    (await failure(stopped.update("sandbox", "web", { ...record, status: "created" }, version)))
      .code,
  ).toBe("INTERRUPTED");
  expect(await queue.list("org_one")).toMatchObject([{ op: "put", record: { status: "created" } }]);
  expect(await store.get("sandbox", "web")).not.toBeNull();
});

test("a resent put for a sandbox removed meanwhile is followed by its delete", async () => {
  const { store, queue } = connected();
  const { version } = await store.create("sandbox", "web", record);
  answers = [503, 503, 503];
  await store.update("sandbox", "web", { ...record, status: "created" }, version);
  // Another command removed the sandbox while this resend was on its way.
  const racing = connected("org_one", { holds: async () => false });
  calls = [];
  await racing.sync.resend({ all: true });

  expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE"]);
  expect(await queue.list("org_one")).toEqual([]);
});

test("a later put never replaces a held delete", async () => {
  const { store, queue } = connected();
  const { version } = await store.create("sandbox", "web", record);
  answers = [503, 503, 503, 503, 503, 503];
  await store.update("sandbox", "web", { ...record, status: "created" }, version);
  await store.remove("sandbox", "web");

  const local = connected("org_one", { foreground: false });
  await local.sync.update({ ...record, status: "created" }, record);

  expect(await queue.list("org_one")).toMatchObject([{ op: "delete" }]);
});
