import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { runCli } from "./run-cli";

const token = "personal-cloud-login-fixture";
const hidden = "private-raw-webhook-value";
const org = { id: "org_sandcastle", slug: "sandcastle", name: "Sandcastle", personal: false };
const user = { id: "owner-1", email: "owner@example.test", name: "Riley" };
const id = crypto.randomUUID();
const operationId = "x".repeat(32);

const target = {
  name: "v2",
  revision: 2,
  targetId: "d".repeat(64),
  url: "https://beachside-3000.fix.boxd.sh/events",
};

const active = {
  name: "v1",
  revision: 1,
  targetId: "c".repeat(64),
  url: "https://beachside-3000.original.boxd.sh/events",
};

const event = {
  id: "a".repeat(64),
  issue: "900",
  kind: "created",
  observed: "2026-12-15T01:00:00.000Z",
  acceptedAt: 1,
  expiresAt: 604800001,
  delivery: "accepted",
  due: null,
  replays: 0,
  outcome: "unknown",
  attempts: [
    { revision: 1, startedAt: 1, duration: 47, manual: 0, http: 202, error: null, body: hidden },
  ],
};

const initial = {
  orgId: org.id,
  inbox: id,
  installation: crypto.randomUUID(),
  project: "42",
  repositoryId: "789",
  version: 4,
  revision: 1,
  state: "paused",
  total: 1,
  destination: "v1",
  targets: [
    { ...target, key: hidden },
    { ...active, key: hidden },
  ],
  events: [{ ...event, raw: hidden }],
  secret: hidden,
};

const path = `/api/orgs/${org.id}/inboxes/sentry`;
let dir: string;
let server: ReturnType<typeof Bun.serve>;
let role: string;
let view: typeof initial & { endpoint?: string; before?: string; nextBefore?: string | null };
let failedRead: { path: string; status: number } | undefined;
const post = z.looseObject({ action: z.string() });
let posts: Array<z.infer<typeof post>>;
let response: (action: string) => Response;
let actor: string;
let requests: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "beachside-inbox-"));
  role = "owner";
  actor = user.id;
  view = structuredClone(initial);
  posts = [];
  requests = [];
  failedRead = undefined;
  response = (action) =>
    Response.json(
      { orgId: org.id, inbox: id, action, operationId, raw: hidden },
      { status: action === "create" ? 201 : 200 },
    );
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}${url.search}`);

      if (request.headers.get("authorization") !== "Bearer " + token)
        return new Response(null, { status: 401 });

      if (request.method === "GET" && failedRead?.path === url.pathname)
        return new Response(null, { status: failedRead.status });

      if (url.pathname === "/api/me")
        return Response.json({ user: { ...user, id: actor }, orgs: [{ ...org, role }] });

      if (url.pathname !== path) return new Response(null, { status: 404 });

      if (request.method === "GET") return Response.json(view);
      const body = post.parse(await request.json());
      posts.push(body);

      return response(body.action);
    },
  });
  await writeFile(
    join(dir, "beachside.json"),
    JSON.stringify({ cloud: { url: server.url.origin, token, org: org.id } }),
  );
});

afterEach(async () => {
  await server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

async function invoke(
  action: string,
  flags: string[] = [],
  env: Record<string, string | undefined> = {},
) {
  const result = await runCli(["inbox", action, "sentry", ...flags], {
    cwd: dir,
    env: {
      HOME: dir,
      BEACHSIDE_CONFIG: join(dir, "beachside.json"),
      BEACHSIDE_CLOUD_URL: server.url.origin,
      NO_PROXY: "127.0.0.1",
      BEACHSIDE_TELEMETRY: "0",
      ...env,
    },
  });

  for (const value of [hidden, user.email, token])
    expect(result.stdout + result.stderr).not.toContain(value);

  return result;
}

async function cli(
  action: string,
  flags: string[] = [],
  env: Record<string, string | undefined> = {},
) {
  const result = await invoke(action, [...flags, "--json"], env);

  return { ...JSON.parse(result.stdout), exit: result.code };
}

test("inspection scopes the receipt and reports unknown investigation outcome separately", async () => {
  role = "developer";
  const result = await cli("inspect", ["--event", event.id]);
  expect(result.data).toMatchObject({
    org: org.slug,
    inbox: id,
    events: [{ id: event.id, outcome: "unknown", delivery: "accepted", attempts: [{ http: 202 }] }],
  });
  expect(requests).toEqual(["GET /api/me", `GET ${path}?event=${event.id}`]);
  expect((await cli("inspect", ["--event", "b".repeat(64)])).error.code).toBe("UNAVAILABLE");
  view.orgId = "elsewhere";
  expect((await cli("inspect")).error.code).toBe("UNAVAILABLE");
});

test("follow the returned page cursor and reject stale, repeated or ambiguous pages", async () => {
  view.nextBefore = event.id;
  const first = await cli("inspect");
  expect(first.data.nextBefore).toBe(event.id);
  const flags = ["--before", first.data.nextBefore];
  expect((await cli("inspect", flags)).error.code).toBe("UNAVAILABLE");
  view.before = event.id;
  expect((await cli("inspect", flags)).error.code).toBe("UNAVAILABLE");
  view.events[0]!.id = "e".repeat(64);
  expect((await cli("inspect", flags)).error.code).toBe("UNAVAILABLE");
  view.nextBefore = null;
  expect((await cli("inspect", flags)).data.events[0].id).toBe("e".repeat(64));
  expect(requests.at(-1)).toBe(`GET ${path}?before=${event.id}`);
  const count = requests.length;
  expect((await cli("inspect", [...flags, "--event", event.id])).error.code).toBe("USAGE");
  expect((await cli("inspect", ["--before", "invalid"])).error.code).toBe("USAGE");
  expect((await cli("remove", flags)).error.code).toBe("USAGE");
  expect(requests).toHaveLength(count);
});

test("only the exact Cloud hook and an approved pilot receiver can be shown", async () => {
  const hook = `/api/hooks/sentry/${crypto.randomUUID()}`;
  view.endpoint = server.url.origin + hook;
  expect((await cli("inspect")).data.endpoint).toBe(view.endpoint);

  for (const endpoint of [
    "https://foreign.example" + hook,
    server.url.origin + "/other" + hook,
    server.url.origin + hook + "?secret=" + hidden,
    server.url.origin + "/api/hooks/sentry/" + "-".repeat(36),
  ]) {
    view.endpoint = endpoint;
    expect((await cli("inspect")).error.code).toBe("UNAVAILABLE");
  }

  delete view.endpoint;
  view.targets[0]!.url = "https://unknown.example/events";
  const invalid = await cli("redirect", ["--destination", target.name]);
  expect(invalid.error).toMatchObject({
    code: "UNAVAILABLE",
    message: expect.stringContaining("boxd"),
  });
  expect(posts).toHaveLength(0);
});

test("a rate limit or unavailable read rejects before any effect and exits 7", async () => {
  for (const route of ["/api/me", path]) {
    for (const status of [429, 503, 408]) {
      failedRead = { path: route, status };
      const result = await cli("inspect");
      expect(result).toMatchObject({
        exit: 7,
        error: {
          code: status === 429 ? "RATE_LIMIT" : "UNAVAILABLE",
          outcome: "rejected",
          retryable: true,
        },
      });
    }
  }

  expect(posts).toHaveLength(0);
});

test("an owner preview is bound to the person, version and exact staged receiver", async () => {
  const args = ["--destination", "v2", "--if-revision", "1"];
  const plan = (await cli("redirect", args)).data;
  expect(plan).toMatchObject({ org: org.slug, target, version: 4, revision: 1 });
  const apply = [...args, "--apply", plan.planId];
  view.version++;
  expect((await cli("redirect", apply)).error.code).toBe("CONFLICT");
  view.version--;
  actor = "other-owner";
  expect((await cli("redirect", apply)).error.code).toBe("CONFLICT");
  actor = user.id;
  view.targets[0]!.targetId = "f".repeat(64);
  expect((await cli("redirect", apply)).error.code).toBe("CONFLICT");
  expect(posts).toHaveLength(0);
  view = structuredClone(initial);
  expect((await cli("redirect", apply)).data.operationId).toBe(operationId);
  expect(posts).toEqual([
    {
      action: "redirect",
      inbox: id,
      version: 4,
      ifRevision: 1,
      destination: "v2",
      targetId: target.targetId,
    },
  ]);
});

test("resume binds the active receiver and stops before writing if it changes or disappears", async () => {
  const plan = (await cli("resume")).data;
  expect(plan.activeTarget).toEqual(active);
  const apply = ["--apply", plan.planId];
  view.targets[1]!.targetId = "f".repeat(64);
  expect((await cli("resume", apply)).error.code).toBe("CONFLICT");
  view.targets[1]!.revision++;
  expect((await cli("resume")).error.code).toBe("CONFLICT");
  view.targets = [];
  expect((await cli("resume", apply)).error.code).toBe("CONFLICT");
  expect((await cli("resume")).error.code).toBe("CONFLICT");
  expect(posts).toHaveLength(0);
  expect((await cli("remove")).data.action).toBe("remove");
});

test("human inspection, preview and confirmation identify the receiver and the next page", async () => {
  view.endpoint = server.url.origin + "/api/hooks/sentry/" + crypto.randomUUID();
  view.nextBefore = event.id;
  const inspected = await invoke("inspect");
  expect(inspected.stdout).toContain("Destination v1");
  expect(inspected.stdout).toContain(view.endpoint);
  expect(inspected.stdout).toContain("--before " + event.id);
  view.nextBefore = null;
  const plan = await invoke("resume");
  expect(plan.stdout).toContain("Destination v1");
  expect(plan.stdout).toContain(active.url);
  const planId = /--apply ([a-f0-9]{64})/.exec(plan.stdout)?.[1];
  expect(planId).toBeDefined();
  const confirmation = await invoke("resume", ["--apply", planId!]);
  expect(confirmation.code).toBe(0);
  expect(confirmation.stdout).toContain(operationId);
  view.state = "running";

  for (const action of ["pause", "replay", "remove"]) {
    const result = await invoke(action, action === "replay" ? ["--event", event.id] : []);
    expect(result.stdout).toContain("Destination v1");
    expect(result.stdout).toContain(active.url);
  }

  expect(posts).toHaveLength(1);
});

test("stored machine credentials never reach the personal-session API", async () => {
  for (const prefix of ["bst_", "bsw_", "bsi_"]) {
    await writeFile(
      join(dir, "beachside.json"),
      JSON.stringify({ cloud: { url: server.url.origin, token: prefix + hidden, org: org.id } }),
    );
    expect((await cli("inspect")).error.code).toBe("FORBIDDEN");
  }

  expect(requests).toHaveLength(0);
});

test("a refused proof differs from a lost connection after submitting a resume", async () => {
  const { planId } = (await cli("resume")).data;
  const flags = ["--apply", planId];
  response = () => new Response(null, { status: 422 });
  expect(await cli("resume", flags)).toMatchObject({
    exit: 9,
    error: { code: "SETUP_FAILED", outcome: "rejected", retryable: false },
  });
  response = () => {
    void server.stop(true);

    return Response.json({ orgId: org.id, inbox: id, action: "resume", operationId });
  };

  expect(await cli("resume", flags)).toMatchObject({
    exit: 6,
    error: { code: "OUTCOME_UNKNOWN", outcome: "unknown", retryable: false },
  });
  expect(posts).toHaveLength(2);
});

test("mutations require a personal owner session and a current plan", async () => {
  for (const env of [{ BEACHSIDE_TOKEN: "machine" }, { GITHUB_ACTIONS: "true" }]) {
    expect((await cli("inspect", [], env)).error.code).toBe("FORBIDDEN");
  }

  expect(requests).toHaveLength(0);
  role = "viewer";
  expect((await cli("inspect")).error.code).toBe("FORBIDDEN");
  role = "developer";
  expect((await cli("remove")).error.code).toBe("FORBIDDEN");
  role = "owner";
  expect((await cli("remove", ["--if-revision", "0"])).error.code).toBe("CONFLICT");
  expect((await cli("redirect", ["--destination", "https://example.test"])).error.code).toBe(
    "USAGE",
  );
  expect((await cli("replay")).error.code).toBe("USAGE");
  expect((await cli("inspect", ["--apply", "a".repeat(64)])).error.code).toBe("USAGE");
  expect(posts).toHaveLength(0);
});

test("create, pause, resume and removal send only the reviewed command", async () => {
  for (const [action, state] of [
    ["create", "unconfigured"],
    ["pause", "running"],
    ["resume", "paused"],
    ["remove", "paused"],
  ] as const) {
    view.state = state;
    const { planId } = (await cli(action)).data;
    expect((await cli(action, ["--apply", planId])).data).toMatchObject({
      operationId,
      inbox: id,
      action,
    });
  }

  expect(posts).toEqual([
    { action: "create", inbox: id },
    ...["pause", "resume", "remove"].map((action) => ({
      action,
      inbox: id,
      version: 4,
      ifRevision: 1,
    })),
  ]);
});

test("replay never auto-retries a changed or uncertain receipt", async () => {
  view.state = "running";
  const args = ["--event", event.id];
  const { planId } = (await cli("replay", args)).data;
  const apply = [...args, "--apply", planId];
  view.events[0]!.replays = 3;
  expect((await cli("replay", apply)).error.code).toBe("CONFLICT");
  view.events[0]!.replays = 0;
  expect(posts).toHaveLength(0);

  for (const [status, code] of [
    [412, "CONFLICT"],
    [429, "RATE_LIMIT"],
    [403, "FORBIDDEN"],
    [408, "OUTCOME_UNKNOWN"],
    [503, "OUTCOME_UNKNOWN"],
    [200, "OUTCOME_UNKNOWN"],
  ] as const) {
    const count = posts.length;
    response = () =>
      Response.json(
        {
          orgId: org.id,
          inbox: crypto.randomUUID(),
          action: "replay",
          operationId,
          message: hidden,
        },
        { status },
      );
    const result = await cli("replay", apply);
    expect(result.error.code).toBe(code);

    expect(result.error.retryable).toBe(status === 429);

    if (status === 429) expect(result.exit).toBe(7);

    if (code === "OUTCOME_UNKNOWN") expect(result.error.outcome).toBe("unknown");
    expect(posts).toHaveLength(count + 1);
    expect(posts.at(-1)).toEqual({
      action: "replay",
      event: event.id,
      inbox: id,
      ifRevision: 1,
      version: 4,
    });
  }
});
