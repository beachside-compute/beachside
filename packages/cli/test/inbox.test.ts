import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { redact } from "../src/output";
import { runCli } from "./run-cli";

const token = "personal-cloud-login-fixture";
const inboxKey = "bst_" + "a".repeat(40);
const hidden = "private-raw-webhook-value";
const org = { id: "org_sandcastle", slug: "sandcastle", name: "Sandcastle", personal: false };
const user = { id: "owner-1", email: "owner@example.test", name: "Riley" };

const inboxId = crypto.randomUUID();
const lease = crypto.randomUUID();
const initialOperation = crypto.randomUUID();
const route = "/api/hooks/inboxes/" + crypto.randomUUID();
const name = "build-alerts";
const root = "/api/orgs/" + org.id + "/inboxes";
const path = root + "/" + name;
const subscription = "sub_" + "b".repeat(48);
const reader = "bci_" + randomBytes(32).toString("base64url");
const key = randomBytes(32).toString("base64url");
const hookKey = "whsec_" + randomBytes(32).toString("base64");
const privateUrl = "https://agent.example.com/events?code=" + hidden;
const eventId = "01JCFBGC00VAVADX1MMMQK11Y7";

const limits = {
  slots: 2,
  events: 2000,
  reserve: 0,
  days: 1,
  streams: 2,
  callbacks: 1,
  replays: 10,
  retained: 10000,
  bytes: 134217728,
};

const time = new Date().toISOString();

const receipt = {
  seq: 7,
  eventId,
  name: "build.failed",
  acceptedAt: 1,
  expiresAt: 86400001,
  bytes: 11,
};

const event = {
  orgId: org.id,
  inboxId,
  name,
  event: receipt,
  attempts: [
    {
      id: 2,
      target: subscription,
      messageId: "msg_" + "f".repeat(32),
      kind: "event",
      status: 200,
      error: null,
      startedAt: 6,
      finishedAt: 7,
      headers: hidden,
    },
  ],
  data: { build: 45 },
  deliveries: [
    { target: subscription, attempts: 1, at: 7, error: null, state: "delivered", response: hidden },
  ],
  outcome: "unknown",
};

const usage = {
  period: 0,
  resetAt: 86400000,
  events: 2000,
  reserve: 0,
  spent: 120,
  outstanding: 8,
  remaining: 1872,
  warning: null,
  overageCents: 0,
  spike: true,
  recent: 120,
  projectedAt: 123456,
};

const initial = {
  orgId: org.id,
  inboxId,
  name,
  operationId: initialOperation,
  version: 3,
  state: "paused",
  kind: "custom",
  source: { kind: "custom", name: "build.failed", auth: "hmac", fields: { build: "integer" } },
  readers: [{ id: crypto.randomUUID(), label: "watcher", webhook: true, token: hidden }],
  destinations: [
    {
      id: subscription,
      label: "dispatch",
      host: "agent.example.com:9443",
      mode: "managed",
      expiresAt: null,
      pending: 0,
      gap: false,
      status: { active: false, lastDeliveryAt: null, lastError: null },
      url: privateUrl,
    },
  ],
  stats: {
    head: 7,
    retained: 1,
    bytes: 11,
    physicalBytes: 20480,
    period: 0,
    accepted: 1,
    credits: 31,
  },
  events: [receipt],
  raw: hidden,
};

const batch = {
  inboxId,
  events: [{ name: "build.failed", eventId, timestamp: time, data: { build: 45 }, raw: hidden }],
  lease,
  expiresAt: Date.now() + 60000,
  truncated: false,
  hasMore: false,
};

let dir: string;
let server: ReturnType<typeof Bun.serve>;
let role: string;
let actor: string;
let view: typeof initial & { endpoint: string; mcp: string; nextBefore?: number };
let calls: string[];

const envelope = z.object({
  input: z.looseObject({ action: z.string() }),
  plan: z.string().optional(),
  dryRun: z.boolean().optional(),
  expected: z.object({ inboxId: z.uuid(), version: z.int() }).optional(),
  confirm: z.string().optional(),
  secret: z.string().optional(),
});

let submitted: Array<z.infer<typeof envelope>>;
let previews: Array<z.infer<typeof envelope>>;
let override: ((request: Request) => Response | undefined) | undefined;

let modifyPreview:
  | Partial<{
      actorId: string;
      version: number;
      input: { action: string; source?: unknown };
      expiresAt: number;
      needsSecret: boolean;
      inboxId: string;
    }>
  | undefined;

let modifyReceipt:
  | Partial<{
      orgId: string;
      version: number;
      operationId: string;
      impact: { newCredential: boolean };
      eventName: string;
      endpoint: string;
      mcp: string;
      subscription: unknown;
      action: string;
      inboxId: string;
    }>
  | undefined;

let postStatus: number | undefined;
let lastSignatureValid: boolean;
let lastSample: string | undefined;
let granted: string;
let keyring: Map<string, string>;
let mismatch: boolean;
let locked: boolean;

// Exercise the real stdin-only keychain protocol against an in-memory test double.
async function keychain() {
  const tool = process.platform === "darwin" ? "security" : "secret-tool";
  await writeFile(
    join(dir, tool),
    `#!${process.execPath}
const args=process.argv.slice(2);
if (args.some(arg=>arg.includes("bci_"))) process.exit(1);
const input=["-i","store"].includes(args[0]) ? await Bun.stdin.text() : "";
const response=await fetch(process.env.BEACHSIDE_CLOUD_URL+"/keyring",{
  method:"POST",body:JSON.stringify({args,input}),
});
if (!response.ok) process.exit(1);
process.stdout.write(await response.text());
`,
    { mode: 0o700 },
  );

  return { PATH: dir };
}

async function keyringRequest(req: Request) {
  const { args, input } = z
    .object({ args: z.array(z.string()), input: z.string() })
    .parse(await req.json());

  if (locked) return new Response(null, { status: 403 });
  const action = args[0];
  const mac = action === "-i";

  const account = mac
    ? /-a "([^"]+)"/.exec(input)?.[1]
    : args[args.indexOf(process.platform === "darwin" ? "-a" : "account") + 1];

  if (!account) return new Response(null, { status: 400 });

  if (mac || action === "store") {
    const token = mac ? /-w "([^"]+)"/.exec(input)?.[1] : input;

    if (!token || !/^bci_[A-Za-z0-9_-]{43}$/.test(token))
      return new Response(null, { status: 400 });
    keyring.set("keychain://beachside/" + account, token);

    return new Response(null);
  }

  const ref = "keychain://beachside/" + account;

  if (action === "clear" || action === "delete-generic-password") {
    keyring.delete(ref);

    return new Response(null);
  }

  const value = keyring.get(ref);

  return value ? new Response(mismatch ? "wrong" : value) : new Response(null, { status: 404 });
}

const response = <T>(data: T, status = 200) =>
  Response.json({ ...data, additional: hidden }, { status });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "beachside-inbox-"));
  role = "owner";
  actor = user.id;
  calls = [];
  submitted = [];
  previews = [];
  override = undefined;
  modifyPreview = undefined;
  modifyReceipt = undefined;
  postStatus = undefined;
  lastSignatureValid = false;
  lastSample = undefined;
  granted = reader;
  keyring = new Map();
  mismatch = false;
  locked = false;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname;

      if (p === "/keyring") return keyringRequest(req);
      calls.push(req.method + " " + p + url.search);
      const replace = override?.(req);

      if (replace) return replace;
      const auth = req.headers.get("authorization");

      if (p.startsWith("/api/inboxes/")) {
        if (auth !== "Bearer " + granted) return new Response(null, { status: 401 });

        const input = z
          .object({
            lease: z.string().optional(),
            maxEvents: z.int().optional(),
            acceptGap: z.boolean().optional(),
          })
          .parse(await req.json());

        if (p === "/api/inboxes/" + inboxId + "/claim" && input.maxEvents === 1)
          return response(batch);

        if (p === "/api/inboxes/" + inboxId + "/ack" && input.lease === lease && input.acceptGap)
          return new Response(null, {
            status: 204,
            headers: { "Inbox-Id": inboxId, "Inbox-Lease": lease },
          });

        return new Response(null, { status: 409 });
      }

      if (p === route) {
        const t = req.headers.get("x-beachside-timestamp");
        const id = req.headers.get("idempotency-key");
        const body = await req.text();
        lastSample = body;
        lastSignatureValid =
          auth === null &&
          req.headers.get("x-beachside-signature") ===
            "sha256=" +
              createHmac("sha256", key)
                .update(t + "." + id + "." + body)
                .digest("hex");

        return response({ eventId, duplicate: false, expiresAt: 123456 }, 202);
      }

      if (auth === "Bearer " + inboxKey && p === "/api/token")
        return response({
          org,
          id: "agent",
          role:
            new Map([
              ["owner", "inboxes:manage"],
              ["developer", "inboxes:read"],
            ]).get(role) ?? "viewer",
        });

      if (auth !== "Bearer " + token && auth !== "Bearer " + inboxKey)
        return new Response(null, { status: 401 });

      if (p === "/api/me")
        return response({ user: { ...user, id: actor }, orgs: [{ ...org, role }] });

      if (p === root)
        return response({
          orgId: org.id,
          plan: "free",
          limits,
          usage,
          inboxes: [
            {
              inboxId,
              name,
              state: "active",
              updatedAt: time,
              usage: { inboxId, accepted: 120, updatedAt: time },
            },
          ],
        });

      if (p !== path) return new Response(null, { status: 404 });

      if (req.method === "GET") {
        if (url.searchParams.has("event"))
          return response({ ...event, data: role === "owner" ? event.data : undefined });

        if (role === "developer")
          return response({
            ...view,
            endpoint: undefined,
            source: undefined,
            readers: undefined,
            destinations: undefined,
          });

        return response(view);
      }

      const post = envelope.parse(await req.json());
      const action = post.input.action;
      const version = action === "create" ? 0 : view.version;

      const source =
        action === "update"
          ? z.object({ kind: z.string(), auth: z.string().optional() }).parse(post.input.source)
          : undefined;

      const impact = source
        ? {
            previous: "build.failed",
            name: source.kind === "github" ? "github.push" : "build.failed.v4",
            retained: false,
            newSender: source.kind !== view.source.kind,
            newCredential: source.kind !== view.source.kind || source.auth !== view.source.auth,
            ending: view.destinations.filter((d) => d.mode === "mcp").map((d) => d.id),
          }
        : undefined;

      if (post.dryRun) {
        previews.push(post);
        const operationId = crypto.randomUUID();
        const expiresAt = Date.now() + 600000;

        const result = {
          orgId: org.id,
          actorId: auth === "Bearer " + inboxKey ? "key:agent" : actor,
          inboxId: action === "create" ? null : inboxId,
          name,
          version,
          operationId,
          expiresAt,
          plan: [operationId, expiresAt, "s".repeat(43)].join("."),
          planName: "free",
          impact,
          input: post.input,
          limits,
          needsSecret:
            impact?.newCredential ?? ["create", "rotate", "connect", "grant"].includes(action),
        };

        Object.assign(result, modifyPreview);

        return response(result);
      }

      submitted.push(post);

      if (action === "grant" && post.secret && !postStatus) granted = post.secret;

      const created =
        action === "create"
          ? z
              .object({
                kind: z.string(),
                name: z.string().optional(),
                event: z.string().optional(),
              })
              .parse(post.input.source)
          : undefined;

      const ack = {
        endpoint: created ? view.endpoint : undefined,
        mcp: created ? view.mcp : undefined,
        subscription: created
          ? {
              name:
                created.kind === "sentry"
                  ? "sentry.issue"
                  : created.kind === "github"
                    ? "github." + created.event
                    : created.name,
              arguments: { inboxId },
            }
          : undefined,
        orgId: org.id,
        inboxId,
        name,
        action,
        impact,
        version: version + 1,
        operationId: post.plan?.split(".")[0] ?? crypto.randomUUID(),
        target: action === "connect" ? subscription : undefined,
      };

      const { impact: changedImpact, ...receiptOverrides } = modifyReceipt ?? {};
      Object.assign(ack, receiptOverrides);

      if (ack.impact && changedImpact) Object.assign(ack.impact, changedImpact);

      return response(ack, postStatus ?? (action === "create" ? 201 : 200));
    },
  });
  view = {
    ...structuredClone(initial),
    endpoint: server.url.origin + route,
    mcp: server.url.origin + "/api/inboxes/" + inboxId + "/mcp",
  };
  await writeFile(
    join(dir, "beachside.json"),
    JSON.stringify({ cloud: { url: server.url.origin, token, org: org.id } }),
  );
});

afterEach(async () => {
  await server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

type Options = {
  stdin?: string;
  stdinTerminal?: boolean;
  env?: Record<string, string | undefined>;
  human?: boolean;
};

async function invoke(args: string[], options: Options = {}) {
  const result = await runCli(["inbox", ...args, ...(options.human ? [] : ["--json"])], {
    cwd: dir,
    env: {
      HOME: dir,
      BEACHSIDE_CONFIG: join(dir, "beachside.json"),
      BEACHSIDE_CLOUD_URL: server.url.origin,
      NO_PROXY: "127.0.0.1",
      BEACHSIDE_TELEMETRY: "0",
      ...options.env,
    },
    stdin: options.stdin,
    stdinTerminal: options.stdinTerminal,
  });

  for (const secret of [
    hidden,
    user.email,
    token,
    key,
    reader,
    hookKey,
    inboxKey,
    granted,
    ...keyring.values(),
  ])
    expect(result.stdout + result.stderr).not.toContain(secret);

  return result;
}

async function cli(args: string[], options?: Options) {
  const result = await invoke(args, options);

  return { ...JSON.parse(result.stdout), exit: result.code };
}

async function preview(args: string[], options?: Options) {
  const result = await cli([...args, "--dry-run"], options);
  expect(result.exit).toBe(0);

  return z.string().parse(result.data.planId);
}

const confirm = (args: string[], plan: string, secret = false) => [
  ...args,
  "--apply",
  plan,
  ...(secret ? ["--secret-stdin"] : []),
];

const create = [
  "create",
  name,
  "--source",
  "custom",
  "--event-name",
  "build.failed",
  "--field",
  "build:integer",
];

const connect = ["connect", name, "--label", "dispatch", "--url-env", "CALLBACK"];
const callback = { env: { CALLBACK: privateUrl } };

test("organization storage is opt-in and cannot present partial readings as a full total", async () => {
  const totals = { retained: 7000, bytes: 500000, physicalBytes: 1000000 };

  const sample = {
    inboxId,
    ...totals,
    warning: { limit: "events", threshold: "70%" },
    extra: hidden,
  };

  const report = { checkedAt: 1, active: 1, totals, samples: [sample] };

  type Snapshot = Omit<typeof report, "totals"> & { totals: typeof totals | null };

  let storage: Snapshot | undefined = report;
  const row = { inboxId, name, state: "active", updatedAt: time, usage: null };
  override = (req) => {
    const url = new URL(req.url);

    if (url.pathname === root && url.search === "?storage=1")
      return response({ orgId: org.id, plan: "free", limits, usage, storage, inboxes: [row] });

    return undefined;
  };

  const ordinary = await cli(["list"]);
  expect(ordinary.data).not.toHaveProperty("storage");
  expect(calls).not.toContain("GET " + root + "?storage=1");
  role = "developer";
  const args = ["list", "--storage"];
  const full = await cli(args);
  expect(full.data.storage).toMatchObject({
    totals,
    samples: [{ inboxId, warning: sample.warning }],
  });
  expect(calls.at(-1)).toBe("GET " + root + "?storage=1");
  const human = await invoke(args, { human: true });
  expect(human.stdout).toContain("events at or above 70%");
  expect(human.stdout).toContain("1000000 bytes on disk");
  storage = { ...report, totals: null, samples: [] };
  const partial = await invoke(args, { human: true });
  expect(partial.stdout).toContain("0/1 active inboxes reported");
  expect(partial.stdout).toContain("total unavailable");
  expect(partial.stdout).toContain("storage unavailable");

  for (const invalid of [
    undefined,
    { ...report, active: 2 },
    { ...report, totals: null },
    { ...report, totals: { ...totals, bytes: 0 } },
    { ...report, samples: [] },
    { ...report, samples: [sample, sample] },
    { ...report, samples: [{ ...sample, inboxId: crypto.randomUUID() }] },
  ]) {
    storage = invalid;
    expect((await cli(args)).error.code).toBe("UNAVAILABLE");
  }
});

test("list and inspect expose scoped usage, MCP subscription details and redacted receipts", async () => {
  const summary = await cli(["list"]);
  expect(summary.data).toMatchObject({
    org: org.slug,
    usage: { spike: true, outstanding: 8 },
    inboxes: [{ inboxId, name }],
  });
  const owner = await cli(["inspect", name]);
  expect(owner.data).toMatchObject({
    endpoint: view.endpoint,
    mcp: view.mcp,
    subscription: { name: "build.failed", arguments: { inboxId } },
  });
  const text = await invoke(["inspect", name], { human: true });
  expect(text.stdout).toContain(subscription);
  expect(text.stdout).toContain(view.mcp);
  const args = ["inspect", name, "--event", eventId];
  const result = await cli(args);
  expect(result.data).toMatchObject({ outcome: "unknown", deliveries: [{ state: "delivered" }] });
  expect(result.data).not.toHaveProperty("data");
  expect(result.data.attempts[0].status).toBe(200);
  expect((await cli([...args, "--attempt-before", "2"])).error.code).toBe("UNAVAILABLE");
  expect((await cli([...args, "--attempt-before", "3"])).ok).toBe(true);
  expect(calls.at(-1)).toContain("&attemptBefore=3");
  const explicit = await invoke([...args, "--data", "--json"], { human: true });
  expect(JSON.parse(explicit.stdout).data.data).toEqual({ build: 45 });
  expect((await invoke([...args, "--data"], { human: true })).code).not.toBe(0);
  role = "developer";
  expect((await cli(args)).data).not.toHaveProperty("data");
  expect((await cli([...args, "--data"])).error.code).toBe("FORBIDDEN");
  expect((await cli(["inspect", name])).data).not.toHaveProperty("endpoint");
  expect((await cli([...create, "--dry-run"])).error.code).toBe("FORBIDDEN");
  role = "viewer";
  expect((await cli(["list"])).error.code).toBe("FORBIDDEN");
  expect(previews).toHaveLength(0);
});

test("activity verifies inbox identity, separates missing data from failed reporting and checks UTC ranges", async () => {
  const asOf = Date.UTC(2026, 11, 16, 12);

  const point = {
    bucket: asOf / 1000 - 3600,
    latest: asOf / 1000 - 300,
    accepted: 9,
    accepted_bytes: 1024,
    polled: 11,
    streamed: 3,
    claimed: 0,
    duplicates: 2,
    callbacks: 4,
    retries: 1,
    failures: 1,
    under_1s: 2,
    under_5s: 1,
    slower: 1,
    body: hidden,
  };

  const args = ["activity", name];
  const base = { orgId: org.id, inboxId, name, asOf, days: 1, status: "ready", points: [point] };
  let data = base;
  override = (req) =>
    new URL(req.url).pathname === path + "/metrics" ? response(data) : undefined;
  role = "developer";
  expect((await cli(args)).data).toMatchObject({
    org: org.slug,
    days: 1,
    status: "ready",
    points: [{ accepted: 9, polled: 11 }],
  });
  expect(calls.at(-1)).toBe("GET " + path + "/metrics?days=1");
  const human = await invoke(args, { human: true });
  expect(human.stdout).toContain("9 accepted");
  expect(human.stdout).toContain("4 results · retries 1 · failed 1");

  for (const days of [7, 30]) {
    for (const status of ["ready", "disabled", "unavailable"]) {
      data = { ...base, days, status, points: [] };
      expect((await cli([...args, "--days", String(days)])).data).toMatchObject({
        days,
        status,
        points: [],
      });
      expect(calls.at(-1)).toBe("GET " + path + "/metrics?days=" + days);
    }
  }

  for (const invalid of [
    { orgId: "another" },
    { inboxId: crypto.randomUUID() },
    { name: "other" },
    { days: 7 },
    { status: "disabled" },
    { points: [point, point] },
    { points: [{ ...point, failures: 10 }] },
    { points: [{ ...point, latest: asOf / 1000 }] },
  ]) {
    data = { ...base, ...invalid };
    expect((await cli(args)).error.code).toBe("UNAVAILABLE");
  }

  role = "viewer";
  expect((await cli(args)).error.code).toBe("FORBIDDEN");
  expect(submitted).toEqual([]);
});

test("inspect accepts server-issued UUIDv7 values with matching inbox identity and route", async () => {
  const next = "018f72f3-783e-7101-986d-20d24700f112";
  const endpoint = view.endpoint.slice(0, -36) + "018f72f3-783e-7101-986d-20d24700f113";
  const mcp = view.mcp.replace(inboxId, next);
  override = (req) =>
    new URL(req.url).pathname === path
      ? response({ ...view, inboxId: next, mcp, endpoint })
      : undefined;
  expect((await cli(["inspect", name])).data).toMatchObject({ inboxId: next, mcp, endpoint });
});

test("inspect rejects duplicate reader IDs, control characters and invalid date ranges", async () => {
  for (const patch of [
    { readers: [initial.readers[0], { ...initial.readers[0], label: "agent-two" }] },
    { readers: [initial.readers[0], { ...initial.readers[0], id: crypto.randomUUID() }] },
    { readers: [{ ...initial.readers[0], label: "agent\nline" }] },
    { events: [{ ...receipt, acceptedAt: Number.MAX_SAFE_INTEGER }] },
  ]) {
    override = (req) =>
      new URL(req.url).pathname === path ? response({ ...view, ...patch }) : undefined;
    expect((await cli(["inspect", name])).error.code).toBe("UNAVAILABLE");
  }
});

test("reject mismatched scope, repeated pages, unexpected credentials and off-origin URLs", async () => {
  const inspect = ["inspect", name];
  expect((await cli([...inspect, "--before", "8"])).ok).toBe(true);
  expect((await cli([...inspect, "--before", "7"])).error.code).toBe("UNAVAILABLE");
  expect((await cli([...inspect, "--event", "0".repeat(26)])).error.code).toBe("UNAVAILABLE");

  for (const change of [
    { nextBefore: 6 },
    { orgId: "wrong" },
    { name: "wrong" },
    { inboxId: crypto.randomUUID() },
    { endpoint: "https://foreign.example" + route },
    { endpoint: view.endpoint + "?q=" + hidden },
    { endpoint: view.endpoint.slice(0, -36) + "018f72f3-783e-7101-086d-20d24700f112" },
    { endpoint: view.endpoint + "/extra" },
    { mcp: view.mcp + "#extra" },
  ]) {
    const original = view;
    view = { ...view, ...change };
    expect((await cli(inspect)).error.code).toBe("UNAVAILABLE");
    view = original;
  }

  role = "developer";
  override = (req) => (new URL(req.url).pathname === path ? response(view) : undefined);
  expect((await cli(inspect)).error.code).toBe("UNAVAILABLE");
});

test("inspect distinguishes declined requests from queued deliveries and strips private extras", async () => {
  const request = { reason: "intake", requests: 3, firstAt: 1, lastAt: 4, key: hidden };
  const report = { ...view, stats: { ...view.stats, pending: 14 }, refusals: [request] };
  override = (req) => (new URL(req.url).pathname === path ? response(report) : undefined);
  const args = ["inspect", name];
  expect((await cli(args)).data).toMatchObject({
    stats: { pending: 14 },
    refusals: [{ reason: "intake", requests: 3 }],
  });
  const human = await invoke(args, { human: true });
  expect(human.stdout).toContain("Queued deliveries · 14");
  expect(human.stdout).toContain("five-minute groups active in the last 24 hours");
  expect(human.stdout).toContain("intake  3  1970-01-01T00:00:00.001Z");
  request.firstAt = 9;
  expect((await cli(args)).error.code).toBe("UNAVAILABLE");
});

test("inspection never echoes upstream diagnostics and still returns the receiver", async () => {
  const destination = initial.destinations[0];

  if (!destination) throw new Error("fixture");
  const lastError = hidden.repeat(20);
  const destinations = [{ ...destination, status: { ...destination.status, lastError } }];
  override = (req) =>
    new URL(req.url).pathname === path ? response({ ...view, destinations }) : undefined;
  expect((await cli(["inspect", name])).data.destinations).toMatchObject([
    { id: subscription, status: { lastError: "unknown" } },
  ]);
});

test("scoped keys allow a fresh agent to operate without a session, including in CI", async () => {
  const env = {
    BEACHSIDE_TOKEN: inboxKey,
    GITHUB_ACTIONS: "true",
    BEACHSIDE_CONFIG: join(dir, "absent.json"),
    INPUT_KEY: key,
  };

  const receipt = await cli([...create, "--secret-env", "INPUT_KEY"], { env });
  expect(receipt.ok).toBe(true);
  expect(receipt.data).toMatchObject({
    endpoint: view.endpoint,
    mcp: view.mcp,
    subscription: { name: "build.failed", arguments: { inboxId } },
  });
  expect(calls).toEqual(["GET /api/token", "POST " + root + "/" + name]);
  expect(previews).toHaveLength(0);
  expect(submitted[0]).toMatchObject({ input: { action: "create" }, secret: key });
  const plan = await preview(["pause", name], { env });
  expect((await cli(confirm(["pause", name], plan), { env })).ok).toBe(true);
  expect((await cli(["resume", name], { env })).ok).toBe(true);
  expect(submitted[2]).toMatchObject({ expected: { inboxId, version: view.version } });
  expect((await cli(["remove", name], { env })).error.code).toBe("USAGE");
  expect((await cli(["remove", name, "--yes"], { env })).ok).toBe(true);
  expect(submitted.at(-1)?.confirm).toBe(name);
  role = "developer";
  expect((await cli(["inspect", name], { env })).ok).toBe(true);
  expect((await cli(["pause", name], { env })).error.code).toBe("FORBIDDEN");
  role = "viewer";
  expect((await cli(["list"], { env })).error.code).toBe("FORBIDDEN");
  expect(calls).not.toContain("GET /api/me");
});

test("an organization key cannot double as a source credential", async () => {
  const env = { BEACHSIDE_TOKEN: inboxKey };
  const result = await cli([...create, "--secret-env", "BEACHSIDE_TOKEN"], { env });
  expect(result.error.code).toBe("USAGE");
  expect(calls).toEqual(["GET /api/token"]);
});

test("a key revoked after discovery identifies the credential for reads and writes", async () => {
  const env = { BEACHSIDE_TOKEN: inboxKey };
  override = (req) =>
    new URL(req.url).pathname === path ? new Response(null, { status: 401 }) : undefined;

  for (const args of [
    ["inspect", name],
    [...create, "--secret-stdin"],
  ]) {
    const result = await cli(args, { env, stdin: key });
    expect(result.error.code).toBe("UNAUTHENTICATED");
    expect(result.error.message).toContain("BEACHSIDE_TOKEN");
  }
});

test("unrelated credentials cannot manage inboxes", async () => {
  expect((await cli(["inspect", name], { env: { BEACHSIDE_TOKEN: "machine" } })).error.code).toBe(
    "FORBIDDEN",
  );

  for (const prefix of ["bst_", "bsw_", "bsi_", "bci_"]) {
    await writeFile(
      join(dir, "beachside.json"),
      JSON.stringify({ cloud: { url: server.url.origin, org: org.id, token: prefix + hidden } }),
    );
    expect((await cli(["list"])).error.code).toBe("FORBIDDEN");
  }

  expect(calls).toHaveLength(0);
});

test("invalid commands refuse before contact, including secrets on the preview path", async () => {
  for (const args of [
    [...create, "--field", "build:string"], // The first field already declares build as an integer.
    [...create, "--field", "branch:text"],
    [...create, "--field", "constructor:string"],
    [...create, "--dry-run", "--secret-stdin"],
    [...create, "--secret-stdin", "--secret-env", "KEY"],
    [...create, "--secret-env", "KEY\nBAD"],
    ["remove", name, "--dry-run", "--yes"],
    ["inspect", name, "--event", eventId, "--before", "1"],
    ["grant", name, "--webhook"],
    ["ack", inboxId],
    ["claim", inboxId, "--max-events", "51"],
    ["rotate", name, "--apply", "wrong"],
    ["list", name],
    ["list", "--days", "7"],
    ["inspect", name, "--storage"],
    ["activity", name, "--days", "2"],
    ["activity", name, "--days", "07"],
    ["activity", name, "--apply", "bad"],
    ["activity", name, "--event", eventId],
    ["connect", name, "--label", "out", "--url", privateUrl],
    ["inspect", name, "--apply", "abc"],
    ["pause", name, "--target", subscription],
  ])
    expect((await cli(args)).error.code).toBe("USAGE");
  expect(calls).toHaveLength(0);
});

test("connect keeps custom ports and refuses local and Beachside destinations before preview", async () => {
  for (const host of [
    "localhost:8443",
    "127.0.0.1",
    "10.220.19.56",
    "172.31.21.1",
    "192.168.0.12:8443",
    "100.64.0.18",
    "[::1]",
    "[fc00::1]",
    "[fe80::e]",
    "[2001:db8::1]",
    "[2002:c0a8:1::1]",
    "[::ffff:192.168.0.1]",
    "example.org:0",
    "example.org:65536",
    "beachsidecompute.com",
    "Cloud.BeachsideCompute.com:9443",
    "beachside.run",
    "v.beachside.run",
    "tenant.beachside.sh",
  ]) {
    const result = await cli([...connect, "--dry-run"], {
      env: { CALLBACK: "https://" + host + "/events" },
    });

    expect(result.error.code).toBe("USAGE");
  }

  expect(calls).toHaveLength(0);
  const url = "https://beachside-3000.new.boxd.sh:8080/events?code=" + hidden;
  const env = { CALLBACK: url };
  const result = await cli([...connect, "--dry-run"], { env });
  expect(result.data.settings.host).toBe("beachside-3000.new.boxd.sh:8080");
  expect((await cli(confirm(connect, result.data.planId, true), { env, stdin: hookKey })).ok).toBe(
    true,
  );
  expect(submitted[0]?.input).toMatchObject({ url });
});

test("public IPs round-trip in connection and receiver metadata on custom ports", async () => {
  for (const host of ["8.8.8.8:9000", "[2606:4700:4700::1111]:8443"]) {
    const url = "https://" + host + "/incoming";

    const result = await cli([...connect, "--secret-stdin"], {
      env: { CALLBACK: url },
      stdin: hookKey,
    });

    expect(result.ok).toBe(true);
    expect(submitted.at(-1)?.input).toMatchObject({ url });
    const destination = view.destinations[0];

    if (!destination) throw new Error("Missing receiver fixture");
    destination.host = host;
    expect((await cli(["inspect", name])).ok).toBe(true);
  }
});

test("callback URLs from the environment are redacted before and after URL normalization", async () => {
  const supplied = "https://Agent.Example.com:443/events?key=" + crypto.randomUUID();
  await preview(connect, { env: { CALLBACK: supplied } });

  for (const value of [supplied, new URL(supplied).href]) {
    expect(redact(value)).toBe("[redacted]");
    expect(redact(encodeURIComponent(value))).toBe("[redacted]");
  }
});

test("a preview can reorder custom fields but cannot change their types", async () => {
  const args = [...create, "--field", "passed:boolean"];
  const fields = { passed: "boolean", build: "integer" };
  modifyPreview = {
    input: {
      action: "create",
      source: { kind: "custom", auth: "hmac", name: "build.failed", fields },
    },
  };
  await preview(args);
  fields.passed = "string";
  expect((await cli([...args, "--dry-run"])).error.code).toBe("UNAVAILABLE");
  expect(submitted).toHaveLength(0);
});

test("schema-free creation and source edits work with an organization key and no personal session", async () => {
  const env = {
    BEACHSIDE_TOKEN: inboxKey,
    BEACHSIDE_CONFIG: join(dir, "absent.json"),
    SOURCE_KEY: key,
  };

  const source = ["--source", "custom"];

  const created = await cli(
    ["create", name, ...source, "--auth", "bearer", "--secret-env", "SOURCE_KEY"],
    { env },
  );

  expect(created.ok).toBe(true);
  expect(submitted[0]?.input).toEqual({
    action: "create",
    source: { kind: "custom", name: "webhook.received", auth: "bearer" },
  });

  const update = [
    "update",
    name,
    ...source,
    "--event-name",
    "build.failed",
    "--field",
    "payload:json",
    "--field",
    "ref:string?",
  ];

  const result = await cli(update, { env });
  expect(result.data.impact).toMatchObject({
    retained: false,
    previous: "build.failed",
    name: "build.failed.v4",
  });
  expect(submitted[1]).toMatchObject({
    input: { action: "update", source: { fields: { payload: "json", ref: "string?" } } },
    expected: { inboxId, version: view.version },
  });
  expect(submitted[1]).not.toHaveProperty("secret");
  const dry = await cli([...update, "--dry-run"], { env });
  expect(dry.data.impact).toEqual(result.data.impact);
  expect((await cli(confirm(update, dry.data.planId), { env })).ok).toBe(true);
  const authChange = [...update, "--auth", "bearer"];
  expect((await cli(authChange, { env })).error.code).toBe("USAGE");
  expect((await cli([...authChange, "--secret-env", "SOURCE_KEY"], { env })).ok).toBe(true);
  expect(submitted.at(-1)?.secret).toBe(key);
  expect(calls).not.toContain("GET /api/me");
});

test("preview and apply require a credential when the provider or authentication changes", async () => {
  for (const source of [
    ["custom", "--auth", "bearer", "--event-name", "build.failed"],
    ["github", "--github-event", "push", "--repository-id", "19"],
  ]) {
    const args = ["update", name, "--source", ...source];
    const dry = await cli([...args, "--dry-run"]);
    expect(dry.data).toMatchObject({ needsSecret: true, impact: { newCredential: true } });
    expect(previews.at(-1)).not.toHaveProperty("secret");
    const before = submitted.length;
    expect((await cli(confirm(args, dry.data.planId))).error.code).toBe("USAGE");
    expect(submitted).toHaveLength(before);
    const saved = await cli(confirm(args, dry.data.planId, true), { stdin: key });
    expect(saved.data.impact).toEqual(dry.data.impact);
    expect(submitted.at(-1)?.secret === key).toBe(true);
  }
});

test("a conflicting credential decision blocks a preview and leaves an applied change unconfirmed", async () => {
  const args = [
    "update",
    name,
    "--source",
    "custom",
    "--auth",
    "bearer",
    "--event-name",
    "build.failed",
  ];

  modifyPreview = { needsSecret: false };
  expect((await cli([...args, "--dry-run"])).error.code).toBe("UNAVAILABLE");
  expect(submitted).toHaveLength(0);
  modifyReceipt = { impact: { newCredential: false } };
  const applied = await cli([...args, "--secret-stdin"], { stdin: key });
  expect(applied.error.code).toBe("OUTCOME_UNKNOWN");
  expect(submitted).toHaveLength(1);
});

test("human source summaries distinguish preview from applied changes and identify affected webhooks", async () => {
  const d = view.destinations[0]!;
  override = (req) =>
    req.method === "GET" && new URL(req.url).pathname === path
      ? response({ ...view, destinations: [{ ...d, label: null, mode: "mcp" }] })
      : undefined;
  d.mode = "mcp";
  const args = ["update", name, "--source", "custom", "--event-name", "build.failed"];
  const dry = await invoke([...args, "--dry-run"], { human: true });
  expect(dry.stdout).toContain("1 MCP Webhook subscription will end");
  expect(dry.stdout).toContain(subscription + "  MCP  agent.example.com:9443  (ends)");
  const saved = await invoke(args, { human: true });
  expect(saved.stdout).toContain("1 MCP Webhook subscription ended");
  expect(saved.stdout).toContain("build.failed.v4");
  expect(saved.stdout).toContain(subscription);
  expect(saved.stdout).not.toContain("will end");
});

test("selected JSON accepts explicit null but still enforces required and typed fields", async () => {
  for (const { data, valid } of [
    { data: { payload: null }, valid: true },
    { data: { payload: [{ nested: null }], tags: null }, valid: true },
    { data: { tags: null }, valid: false },
    { data: { payload: null, ref: null }, valid: false },
  ]) {
    override = (req) => {
      const url = new URL(req.url);

      if (url.pathname !== path) return;

      if (url.searchParams.has("event")) return response({ ...event, data });

      return response({
        ...view,
        source: { ...view.source, fields: { payload: "json", tags: "json?", ref: "string?" } },
      });
    };

    const result = await cli(["inspect", name, "--event", eventId, "--data"]);

    if (valid) expect(result.data.data).toEqual(data);
    else expect(result.error.code).toBe("UNAVAILABLE");
  }
});

test("a schema-free test signs and sends exactly the nested JSON shown in its preview", async () => {
  override = (req) =>
    new URL(req.url).pathname === path
      ? response({ ...view, source: { ...view.source, fields: undefined } })
      : undefined;
  const args = ["test", name];
  const dry = await cli([...args, "--dry-run"]);
  expect(dry.data.settings.data).toEqual({ message: "Test event", data: { items: [1, null] } });
  expect(lastSample).toBeUndefined();
  expect((await cli(confirm(args, dry.data.planId, true), { stdin: key })).data.eventId).toBe(
    eventId,
  );
  expect(lastSample).toBe(JSON.stringify(dry.data.settings.data));
  expect(lastSignatureValid).toBe(true);
});

test("arbitrary receipt data is opt-in and can include null, nested arrays and previous event types", async () => {
  const args = ["inspect", name, "--event", eventId];

  for (const data of [null, 0, false, "", [{ tags: [true, null] }], { nested: { keep: null } }]) {
    override = (req) => {
      const url = new URL(req.url);

      if (url.pathname !== path) return;

      if (url.searchParams.has("event")) return response({ ...event, data });

      return response({ ...view, source: { ...view.source, fields: undefined } });
    };

    expect((await cli(args)).data).not.toHaveProperty("data");
    expect((await cli([...args, "--data"])).data.data).toEqual(data);
    override = () => response({ ...batch, events: [{ ...batch.events[0], data }] });

    const result = await cli(["claim", inboxId, "--max-events", "1"], {
      env: { BEACHSIDE_INBOX_TOKEN: reader },
    });

    expect(result.data.events[0].data).toEqual(data);
  }

  override = (req) => {
    const url = new URL(req.url);

    if (url.pathname !== path) return;

    if (url.searchParams.has("event")) return response({ ...event, data: [null] });

    return response({
      ...view,
      eventName: "build.failed.v4",
      eventAfter: receipt.seq,
      source: { ...view.source, fields: { items: "json" } },
    });
  };

  expect((await cli(["inspect", name])).data.subscription.name).toBe("build.failed.v4");
  expect((await cli([...args, "--data"])).data.data).toEqual([null]);
});

test("creation previews preserve selected fields and accept one piped credential on apply", async () => {
  const plan = await preview(create);
  expect(previews[0]).not.toHaveProperty("secret");
  expect(submitted).toHaveLength(0);
  const args = confirm(create, plan, true);
  expect((await cli(args, { stdin: key, stdinTerminal: true })).error.code).toBe("USAGE");
  expect((await cli(args, { stdin: key + "\n" + key })).error.code).toBe("USAGE");
  expect((await cli(confirm(create, plan))).error.code).toBe("USAGE");
  expect(
    (await cli(confirm([...create, "--field", "ok:boolean"], plan, true), { stdin: key })).error
      .code,
  ).toBe("CONFLICT");
  expect(submitted).toHaveLength(0);
  const saved = await cli(args, { stdin: key + "\r\n" });
  expect(saved.data).toMatchObject({ name, inboxId, action: "create", version: 1 });
  expect(submitted).toHaveLength(1);
  expect(submitted[0]?.secret === key).toBe(true);
  expect(submitted[0]?.input).toMatchObject({
    action: "create",
    source: { kind: "custom", fields: { build: "integer" }, auth: "hmac" },
  });
});

test("human create includes the intake URL and the MCP subscription without inspecting", async () => {
  const result = await invoke([...create, "--secret-stdin"], { human: true, stdin: key });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Intake " + view.endpoint);
  expect(result.stdout).toContain("MCP " + view.mcp);
  expect(result.stdout).toContain("build.failed " + JSON.stringify({ inboxId }));
  expect(calls).not.toContain("GET " + path);
});

test("a legacy create receipt confirms the inbox without inventing connection details", async () => {
  modifyReceipt = { endpoint: undefined, mcp: undefined, subscription: undefined };
  const result = await cli([...create, "--secret-stdin"], { stdin: key });
  expect(result.data).toMatchObject({ action: "create", inboxId });
  expect(result.data).not.toHaveProperty("endpoint");
  expect(result.data).not.toHaveProperty("mcp");
  expect(result.data).not.toHaveProperty("subscription");
  expect(submitted).toHaveLength(1);
  expect(calls).not.toContain("GET " + path);
});

test("a create receipt can name the effective event independently of the requested source", async () => {
  const eventName = "build.failed.v4";
  const subscription = { name: eventName, arguments: { inboxId } };
  modifyReceipt = { eventName, subscription };
  const result = await cli([...create, "--secret-stdin"], { stdin: key });
  expect(result.data).toMatchObject({ eventName, subscription });
  expect(submitted).toHaveLength(1);
});

test("untrusted or partial create details leave the result unconfirmed without a retry", async () => {
  const cases = [
    { eventName: "build.failed.v4" },
    { endpoint: undefined },
    { mcp: undefined },
    { endpoint: "https://other.example.test" + route },
    { endpoint: view.endpoint + "?private=" + hidden },
    { mcp: view.mcp.replace(inboxId, crypto.randomUUID()) },
    { subscription: { name: "build.other", arguments: { inboxId } } },
    { subscription: { name: "build.failed", arguments: { inboxId: crypto.randomUUID() } } },
    { subscription: undefined },
  ];

  for (const change of cases) {
    modifyReceipt = change;
    const result = await cli([...create, "--secret-stdin"], { stdin: key });
    expect(result.error.code).toBe("OUTCOME_UNKNOWN");
  }

  expect(submitted).toHaveLength(cases.length);
  expect(calls).not.toContain("GET " + path);
});

const localKeychain = test.skipIf(!["linux", "darwin", "freebsd"].includes(process.platform));
const grant = ["grant", name, "--label", "automatic", "--webhook"];

localKeychain(
  "automatic grant verifies the keychain first and another process can claim and ack by reference",
  async () => {
    const env = await keychain();
    const planned = await cli([...grant, "--dry-run"], { env });
    expect(planned.data).toMatchObject({ readerStorage: "keychain", needsSecret: false });
    expect(keyring.size).toBe(0);
    const result = await cli(confirm(grant, planned.data.planId), { env });
    const ref = z.string().parse(result.data.readerRef);
    expect(ref).toStartWith("keychain://beachside/inbox.");
    expect(keyring.size).toBe(1);
    expect(keyring.get(ref) === submitted[0]?.secret).toBeTrue();
    expect(submitted[0]?.input.webhook).toBeTrue();

    const child = {
      env: { ...env, BEACHSIDE_INBOX_TOKEN: ref, BEACHSIDE_CONFIG: join(dir, "absent.json") },
    };

    expect((await cli(["claim", inboxId, "--max-events", "1"], child)).data.lease).toBe(lease);
    expect(
      (await cli(["ack", inboxId, "--lease", lease, "--accept-gap"], child)).data.acknowledged,
    ).toBeTrue();
    const count = calls.length;
    expect((await cli(["claim", crypto.randomUUID()], child)).error.code).toBe("USAGE");
    expect(
      (
        await cli(["claim", inboxId], {
          env: { ...child.env, BEACHSIDE_CLOUD_URL: "https://other.example.org" },
        })
      ).error.code,
    ).toBe("USAGE");
    expect(calls).toHaveLength(count);
  },
);

localKeychain(
  "a locked keychain does not suggest inspecting an item that was never saved",
  async () => {
    const env = await keychain();
    locked = true;
    const result = await cli(grant, { env });
    expect(result.error.code).toBe("SECRET_UNAVAILABLE");
    expect(result.error.hint ?? "").not.toContain("unused keychain item");
    expect(submitted).toHaveLength(0);
    expect(keyring.size).toBe(0);
  },
);

localKeychain("a missing or unverified keychain cannot leave an unreachable grant", async () => {
  expect((await cli(grant, { env: { PATH: dir } })).error.code).toBe("SECRET_TOOL_MISSING");
  const env = await keychain();
  mismatch = true;
  expect((await cli(grant, { env })).error.code).toBe("SECRET_UNAVAILABLE");
  expect(submitted).toHaveLength(0);
  expect(keyring.size).toBe(0);
});

localKeychain(
  "a definitive refusal discards only the new item, uncertain grants keep their recovery reference",
  async () => {
    const env = await keychain();
    const saved = await invoke(grant, { env, human: true });
    expect(saved.code).toBe(0);
    const original = Array.from(keyring.keys())[0]!;
    expect(saved.stdout).toContain("BEACHSIDE_INBOX_TOKEN=" + original);
    postStatus = 409;
    expect((await cli(grant, { env })).error.code).toBe("CONFLICT");
    expect(Array.from(keyring.keys())).toEqual([original]);
    postStatus = 503;
    const result = await cli(grant, { env });
    expect(result.error.code).toBe("OUTCOME_UNKNOWN");
    expect(keyring.size).toBe(2);
    expect(result.error.hint).toContain(Array.from(keyring.keys())[1]!);
    expect(submitted).toHaveLength(3);
    expect(new Set(submitted.map((p) => p.secret)).size).toBe(3);
  },
);

test("reject a malformed grant before sending it and allow a saved token for the reviewed plan", async () => {
  const args = ["grant", name, "--label", "observer"];
  const apply = confirm(args, await preview(args), true);
  expect((await cli(apply, { stdin: key })).error.code).toBe("USAGE");
  expect(submitted).toHaveLength(0);
  expect((await cli(apply, { stdin: reader })).data).toMatchObject({ action: "grant" });
  expect(submitted[0]?.secret === reader).toBe(true);
});

test("GitHub, Sentry, reader grants and rotation keep secrets off the preview request", async () => {
  const cases = [
    {
      args: [
        "create",
        name,
        "--source",
        "github",
        "--repository-id",
        "45",
        "--github-event",
        "issues",
      ],
      secret: key,
    },
    {
      args: [
        "create",
        name,
        "--source",
        "sentry",
        "--installation",
        crypto.randomUUID(),
        "--project",
        "4",
        "--repository-id",
        "6",
      ],
      secret: key,
    },
    {
      args: [
        "create",
        name,
        "--source",
        "sentry",
        "--installation",
        crypto.randomUUID(),
        "--project",
        "4",
      ],
      secret: key,
    },
    { args: ["grant", name, "--label", "worker", "--webhook"], secret: reader },
    { args: ["rotate", name], secret: key },
  ];

  for (const { args, secret } of cases) {
    const apply = confirm(args, await preview(args), true);

    if (args[0] === "grant") expect((await cli(apply, { stdin: key })).error.code).toBe("USAGE");
    expect((await cli(apply, { stdin: secret })).ok).toBe(true);
  }

  expect(previews.every((row) => !row.secret)).toBe(true);
  expect(submitted.map((row) => row.input.action)).toEqual(cases.map(({ args }) => args[0]));
  expect(submitted[2]?.input.source).not.toHaveProperty("repositoryId");
  expect(submitted.find((row) => row.input.action === "grant")?.input.webhook).toBe(true);
});

test("reject a different actor, version, address or destination before attaching a signing key", async () => {
  const result = await cli([...connect, "--dry-run"], callback);
  expect(result.data.settings).toMatchObject({ host: "agent.example.com", label: "dispatch" });
  const args = confirm(connect, result.data.planId, true);
  const options = { ...callback, stdin: hookKey };
  expect((await cli(args, { ...options, env: { CALLBACK: privateUrl + "2" } })).error.code).toBe(
    "CONFLICT",
  );
  actor = "other";
  expect((await cli(args, options)).error.code).toBe("CONFLICT");
  actor = user.id;
  view.version++;
  expect((await cli(args, options)).error.code).toBe("CONFLICT");
  view.version--;
  view.destinations[0]!.host = "renamed.example.com";
  expect((await cli(args, options)).error.code).toBe("CONFLICT");
  view.destinations[0]!.host = "agent.example.com:9443";
  expect((await cli(args, { ...callback, stdin: key })).error.code).toBe("USAGE");
  expect(submitted).toHaveLength(0);
  expect((await cli(args, options)).data.target).toBe(subscription);
  expect(submitted).toHaveLength(1);
});

test("reject unbound, expired and altered previews", async () => {
  for (const overrides of [
    { actorId: "someone-else" },
    { version: 25 },
    { input: { action: "pause" } },
    { expiresAt: 5 },
    { needsSecret: true },
    { inboxId: crypto.randomUUID() },
  ]) {
    modifyPreview = overrides;
    expect((await cli(["resume", name, "--dry-run"])).error.code).toBe("UNAVAILABLE");
  }

  expect(submitted).toHaveLength(0);
});

test("every owner change submits only the exact reviewed operation", async () => {
  for (const args of [
    ["pause", name],
    ["resume", name],
    ["replay", name, "--event", eventId, "--target", subscription],
    ["disconnect", name, "--target", subscription],
    ["revoke", name, "--label", "watcher"],
    ["remove", name],
  ]) {
    const plan = await preview(args);
    const result = await cli(confirm(args, plan));
    expect(result.data).toMatchObject({ action: args[0], version: 4, inboxId });
    expect(submitted.at(-1)?.input).toEqual(previews.at(-1)?.input);
    expect(submitted.at(-1)?.secret).toBeUndefined();
  }

  expect(submitted).toHaveLength(6);
});

test("a signed sample uses only the source secret and reuses the preview identity", async () => {
  const args = ["test", name];
  const plan = await preview(args);
  expect(previews).toHaveLength(0);
  expect((await cli(confirm(args, plan, true), { stdin: key })).data.eventId).toBe(eventId);
  expect(lastSample).toBe('{"build":1}');
  expect(lastSignatureValid).toBe(true);
  expect(calls.filter((c) => c.includes(route))).toHaveLength(1);
});

test("only a known rejection is safe to report as rejected", async () => {
  const args = ["resume", name];
  const apply = confirm(args, await preview(args));

  for (const [status, code] of [
    [412, "CONFLICT"],
    [429, "RATE_LIMIT"],
    [422, "SETUP_FAILED"],
    [503, "OUTCOME_UNKNOWN"],
    [408, "OUTCOME_UNKNOWN"],
  ] as const) {
    postStatus = status;
    expect((await cli(apply)).error.code).toBe(code);
  }

  postStatus = 200;

  for (const settings of [
    { version: 3 },
    { operationId: crypto.randomUUID() },
    { orgId: "elsewhere" },
    { action: "remove" },
    { inboxId: crypto.randomUUID() },
  ]) {
    modifyReceipt = settings;
    const result = await cli(apply);
    expect(result.error).toMatchObject({ outcome: "unknown", code: "OUTCOME_UNKNOWN" });
    expect(result.error.message).toContain(apply.at(-1)!.split(".")[0]!);
  }

  expect(submitted).toHaveLength(10);
});

test("a redirect never follows the mutation or sends the authentication header to another path", async () => {
  const args = ["resume", name];
  const apply = confirm(args, await preview(args));
  override = (req) =>
    req.method === "POST" ? Response.redirect(server.url.origin + "/redirect", 307) : undefined;
  expect((await cli(apply)).error.code).toBe("OUTCOME_UNKNOWN");
  expect(calls.filter((c) => c.endsWith("/redirect"))).toHaveLength(0);
  expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(2);
});

test("claim and acknowledge use the reader alone and check identity, batch shape and lease", async () => {
  const env = { BEACHSIDE_INBOX_TOKEN: reader };
  const args = ["claim", inboxId, "--max-events", "1"];
  expect((await cli(args)).error.code).toBe("UNAUTHENTICATED");
  const found = await cli(args, { env });
  expect(found.data).toMatchObject({ lease, inboxId, events: [{ eventId, data: { build: 45 } }] });
  const ack = ["ack", inboxId, "--lease", lease];
  expect((await cli(ack, { env })).error.code).toBe("CONFLICT");
  expect((await cli([...ack, "--accept-gap"], { env })).data).toMatchObject({
    acknowledged: true,
    lease,
  });

  for (const data of [
    { ...batch, lease: null },
    { ...batch, truncated: true },
    { ...batch, inboxId: crypto.randomUUID() },
    { ...batch, events: [...batch.events, ...batch.events] },
  ]) {
    override = () => response(data);
    expect((await cli(args, { env })).error.code).toBe("OUTCOME_UNKNOWN");
  }

  override = () => new Response(null, { status: 204 });
  expect((await cli(ack, { env })).error.code).toBe("OUTCOME_UNKNOWN");
  expect(calls.every((c) => c.startsWith("POST /api/inboxes/"))).toBe(true);
});
