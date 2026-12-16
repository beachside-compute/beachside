import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliConfig } from "../src/config";
import { runCli } from "./run-cli";

const token = "operator-session-from-login-0123456789";
const adminKey = "self-hosted-admin-fixture-0123456789";
const hidden = "sensitive-key-hint-and-grant-label";
const org = { id: "org_acme", slug: "acme", role: "developer", personal: false, name: "Acme" };
const user = { name: "Operator", id: "u1", email: "user@example.test" };
const repo = { id: 314, owner: { id: 27 }, full_name: "acme/web", default_branch: "main" };
const base = `/api/orgs/${org.id}`;

const app = {
  installationId: 42,
  integrationId: "github-42",
  accountLogin: "Acme",
  suspended: false,
  repositorySelection: "selected",
  repositories: ["Acme/Web"],
  permissions: { contents: "read", pull_requests: "write" },
};

const model = {
  id: "reviews-router",
  kind: "openrouter",
  enabled: true,
  keyHint: hidden,
  grants: [{ label: hidden }],
};

const rule = {
  repository: "acme/web",
  ref: "refs/heads/main",
  workflowRef: "acme/web/.github/workflows/pr-review.yml@refs/heads/main",
  event: "pull_request_target",
  integrations: [app.integrationId, model.id],
  githubAccess: "pr-review",
  allRepositories: false,
};

const trust = {
  orgId: org.id,
  managed: true,
  audience: "beachside-broker:acme",
  workflows: [rule],
};

const replies = new Map<string, () => Response>();
const calls: string[] = [];
const writes: string[] = [];
const conditions: (string | null)[] = [];
const tag = '"policy-v3"';
let dir: string;
let server: ReturnType<typeof Bun.serve>;

async function config(value: CliConfig) {
  await writeFile(join(dir, "beachside.json"), JSON.stringify(value));
}

function reply<T>(path: string, value: T, status = 200) {
  replies.set(path, () => Response.json(value, { status }));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "beachside-workflow-"));
  await writeFile(join(dir, "repository.json"), JSON.stringify(repo));
  await writeFile(
    join(dir, "gh"),
    `#!/bin/sh
test "$*" = "api --hostname github.com repos/acme/web" || exit 1
/bin/cat "$HOME/repository.json"
`,
    { mode: 0o700 },
  );
  calls.length = 0;
  writes.length = 0;
  conditions.length = 0;
  replies.clear();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      calls.push(`${request.method} ${path}`);
      const key = path.startsWith("/v1/") ? adminKey : token;

      if (request.headers.get("authorization") !== `Bearer ${key}`)
        return Response.json({ message: hidden }, { status: 401 });

      if (request.method === "POST") {
        conditions.push(request.headers.get("if-match"));
        writes.push(await request.text());

        return replies.get(`POST ${path}`)?.() ?? new Response("Unexpected write", { status: 500 });
      }

      return replies.get(path)?.() ?? new Response("Unexpected request", { status: 500 });
    },
  });

  await config({ cloud: { url: server.url.origin, token, org: org.id } });
  reply("/api/me", { user, orgs: [org] });
  reply(`${base}/broker`, { status: "active", url: "https://acme.broker.example" });
  reply(`${base}/github`, { orgId: org.id, available: true, installations: [app] });
  reply(`${base}/integrations`, { orgId: org.id, managed: true, integrations: [model] });
  reply(`${base}/workflows`, trust);
});

afterEach(async () => {
  await server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

async function invoke(args: string[], env: Record<string, string> = {}) {
  const result = await runCli(["workflow", ...args], {
    cwd: dir,
    env: {
      HOME: dir,
      PATH: dir,
      BEACHSIDE_TELEMETRY: "0",
      BEACHSIDE_CONFIG: join(dir, "beachside.json"),
      BEACHSIDE_CLOUD_URL: server.url.origin,
      NO_PROXY: "127.0.0.1",
      ...env,
    },
  });

  for (const secret of [token, adminKey, hidden, user.email])
    expect(result.stdout + result.stderr).not.toContain(secret);

  return result;
}

async function cli(args = ["inspect", "acme/web"], env: Record<string, string> = {}) {
  return JSON.parse((await invoke([...args, "--json"], env)).stdout);
}

test("inspect uses the selected personal session and projects only usable connection metadata", async () => {
  reply(`${base}/integrations`, {
    orgId: org.id,
    managed: true,
    integrations: [model, { ...model, id: "disabled", enabled: false }],
  });

  reply(`${base}/workflows`, {
    ...trust,
    workflows: [
      { ...rule, other: hidden },
      { ...rule, repository: "elsewhere/app" },
    ],
  });

  expect(await cli()).toEqual({
    ok: true,
    data: {
      repository: "acme/web",
      org: { id: org.id, slug: org.slug, role: org.role },
      broker: { kind: "cloud", url: "https://acme.broker.example", audience: trust.audience },
      github: [app.integrationId],
      integrations: [{ id: model.id, kind: model.kind }],
      workflows: [rule],
    },
  });

  expect(calls.sort()).toEqual([
    "GET /api/me",
    `GET ${base}/broker`,
    `GET ${base}/github`,
    `GET ${base}/integrations`,
    `GET ${base}/workflows`,
  ]);
});

test("exclude suspended, unlinked, wrong-account, missing-repo and underprivileged installations", async () => {
  const installations = [
    { ...app, suspended: true },
    { ...app, integrationId: null },
    { ...app, repositorySelection: "all", accountLogin: "elsewhere" },
    { ...app, repositories: ["acme/other"] },
    { ...app, permissions: { contents: "read", pull_requests: "read" } },
    { ...app, integrationId: "github-99" },
  ];

  reply(`${base}/github`, { orgId: org.id, available: true, installations });
  expect((await cli()).data.github).toEqual([]);
});

test("return all candidates instead of silently picking an installation or a model", async () => {
  reply(`${base}/github`, {
    orgId: org.id,
    available: true,
    installations: [
      app,
      {
        ...app,
        installationId: 43,
        integrationId: "github-43",
        repositorySelection: "all",
        repositories: [],
      },
    ],
  });

  reply(`${base}/integrations`, {
    orgId: org.id,
    managed: true,
    integrations: [model, { ...model, id: "backup" }],
  });

  const { data } = await cli();

  expect(data.github).toEqual(["github-42", "github-43"]);
  expect(data.integrations).toHaveLength(2);
});

test("API tokens, stored workflow tokens and implicit Actions OIDC cannot manage Cloud workflows", async () => {
  for (const credential of ["bst_example", "bsw_example"]) {
    expect((await cli(undefined, { BEACHSIDE_TOKEN: credential })).error.code).toBe(
      "UNAUTHENTICATED",
    );
  }

  await config({ cloud: { url: server.url.origin, token: "bsw_example", org: org.id } });
  expect((await cli()).error.code).toBe("UNAUTHENTICATED");

  await config({});
  expect(
    (
      await cli(["inspect", "acme/web", "--broker", "cloud"], {
        GITHUB_ACTIONS: "true",
        ACTIONS_ID_TOKEN_REQUEST_URL: server.url.origin,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: hidden,
      })
    ).error.code,
  ).toBe("UNAUTHENTICATED");

  expect(calls).toEqual([]);
});

test("never fall back to a personal org after loss of membership or accept mismatched responses", async () => {
  reply("/api/me", { user, orgs: [{ ...org, id: "another", personal: true }] });
  expect((await cli()).error.code).toBe("NOT_FOUND");
  expect(calls).toEqual(["GET /api/me"]);

  reply("/api/me", { user, orgs: [org] });
  reply(`${base}/workflows`, { ...trust, orgId: "another" });
  expect((await cli()).error).toMatchObject({
    code: "UNAVAILABLE",
    message: "Beachside Cloud returned an unexpected workflows response",
  });

  reply(`${base}/workflows`, { error: { message: hidden } }, 404);
  expect((await cli()).error.code).toBe("NOT_FOUND");

  reply(`${base}/workflows`, { ...trust, managed: false });
  expect((await cli()).error.code).toBe("FORBIDDEN");

  reply(`${base}/workflows`, { error: { message: hidden } }, 403);
  expect((await cli()).error.code).toBe("FORBIDDEN");
});

test("inspect prints the selected audience and rejects write flags before reading Cloud", async () => {
  expect((await cli(["inspect", "acme/web", "--apply", "unused"])).error.code).toBe("USAGE");
  expect(calls).toEqual([]);
  const result = await invoke(["inspect", "acme/web"]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`Audience: ${trust.audience}`);
  expect(result.stdout).toContain(`${model.id} (openrouter)`);
});

test("an inactive broker or unmanaged connections stop trust before a write", async () => {
  reply(`${base}/broker`, { status: "inactive", url: null });
  expect((await cli(args)).error.code).toBe("UNAVAILABLE");
  reply(`${base}/broker`, { status: "active", url: "https://acme.broker.example" });
  reply(`${base}/integrations`, { orgId: org.id, managed: false, integrations: [] });
  expect((await cli(args)).error.code).toBe("FORBIDDEN");
  expect(writes).toEqual([]);
});

test("name the missing self-hosted admin setting without reading Cloud", async () => {
  await config({ brokers: { own: { url: server.url.origin } } });
  expect((await cli(["inspect", "acme/web", "--broker", "own"])).error.hint).toContain(
    "brokers.own.adminKey",
  );
  await config({});
  expect((await cli(undefined, { BEACHSIDE_BROKER_URL: server.url.origin })).error.hint).toContain(
    "BEACHSIDE_BROKER_ADMIN_KEY",
  );
  expect(calls).toEqual([]);
});

test("self-hosted admin discovery works signed out and remains selected after login", async () => {
  const brokers = { own: { url: server.url.origin, adminKey } };

  reply("/v1/admin/integrations", {
    integrations: [
      model,
      { ...model, id: "work", kind: "github" },
      { ...model, id: "denied", issuable: false },
    ].map((key) => ({
      ...key,
      credentialSource: "encrypted-store",
      credentialVersion: 1,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    })),
  });

  reply("/v1/admin/workflows", { source: "deployment", audience: "own", workflows: [] });

  for (const stored of [
    { brokers },
    { brokers, cloud: { url: server.url.origin, token, org: org.id } },
  ]) {
    await config(stored);
    const { data } = await cli(["inspect", "acme/web", "--broker", "own"]);

    expect(data).toMatchObject({
      org: null,
      broker: { kind: "self-hosted", audience: "own", source: "deployment" },
      github: ["work"],
      integrations: [{ id: model.id, kind: model.kind }],
    });
  }

  expect(calls.every((call) => call.startsWith("GET /v1/admin/"))).toBe(true);
});

const args = [
  "trust",
  "acme/web",
  "pr-review.yml",
  "--event",
  "pull_request_target",
  "--integration",
  model.id,
  "--integration",
  app.integrationId,
  "--github-access",
  "pr-review",
];

test("preview and create trust once, then reuse the same integration set in any order", async () => {
  reply(`${base}/workflows`, { ...trust, workflows: [] });
  const preview = await cli(args);

  expect(preview.data).toMatchObject({
    action: "create",
    workflow: { ...rule, repositoryId: "314", repositoryOwnerId: "27" },
  });
  expect(preview.data.warnings.join(" ")).toContain("issues write");
  expect(preview.data.warnings.join(" ")).toContain("no conditional trust");
  expect(preview.data.warnings.join(" ")).toContain("cannot check repository IDs");
  expect(writes).toHaveLength(0);
  reply(`POST ${base}/workflows`, preview.data.workflow, 201);
  const apply = [...args, "--apply", preview.data.planId];

  expect((await cli(apply)).data.action).toBe("created");
  expect(JSON.parse(writes[0]!)).toEqual({
    repository: rule.repository,
    file: "pr-review.yml",
    branch: rule.ref,
    event: rule.event,
    integrations: rule.integrations,
    githubAccess: "pr-review",
    allRepositories: false,
  });

  reply(`${base}/workflows`, {
    ...trust,
    workflows: [{ ...rule, integrations: [...rule.integrations].reverse() }],
  });
  const reused = await cli(apply);
  expect(reused.data.action).toBe("unchanged");
  expect(reused.data.warnings.join(" ")).toContain("omits repository IDs");
  expect(writes).toHaveLength(1);
  expect(conditions).toEqual([null]);
});

test("a legacy Cloud receipt cannot confirm trust without both matching IDs", async () => {
  const path = `${base}/workflows`;
  reply(path, { ...trust, workflows: [] });
  const { data } = await cli(args);
  expect(data.warnings.join(" ")).toContain("outcome will be unknown");

  for (const ids of [
    {},
    { repositoryId: "314" },
    { repositoryOwnerId: "27" },
    { repositoryId: "314", repositoryOwnerId: "99" },
  ]) {
    reply(`POST ${path}`, { ...rule, ...ids }, 201);
    const result = await cli([...args, "--apply", data.planId]);
    expect(result.error).toMatchObject({ code: "OUTCOME_UNKNOWN", retryable: false });
    expect(result.error.hint).toContain("workflow inspect acme/web");
  }

  expect(writes).toHaveLength(4);
});

test("model-only trust never requests GitHub permissions", async () => {
  const path = `${base}/workflows`;
  reply(path, { ...trust, workflows: [] });

  const request = [
    "trust",
    "acme/web",
    "nightly.yml",
    "--event",
    "schedule",
    "--integration",
    model.id,
  ];

  const { data } = await cli(request);
  expect(data.action).toBe("create");
  expect(data.warnings.join(" ")).not.toContain("issues write");
  reply(`POST ${path}`, data.workflow, 201);
  expect((await cli([...request, "--apply", data.planId])).data.action).toBe("created");
  expect(JSON.parse(writes[0]!)).toEqual({
    repository: "acme/web",
    file: "nightly.yml",
    branch: "refs/heads/main",
    event: "schedule",
    integrations: [model.id],
  });
  reply(path, { ...trust, workflows: [data.workflow] });
  expect((await cli(request)).data.action).toBe("unchanged");
  expect(writes).toHaveLength(1);
});

test("negotiate create-only trust independently of the broker ETag and reject a downgrade", async () => {
  const path = `${base}/workflows`;
  const rules = { ...trust, supportsCreateFor: true, workflows: [] };
  reply(path, rules);
  const preview = await cli(args);
  expect(preview.data.warnings.join(" ")).not.toContain("cannot check repository IDs");
  expect(preview.data.warnings.join(" ")).toContain("no conditional trust");
  const apply = [...args, "--apply", preview.data.planId];
  reply(path, { ...trust, workflows: [] });
  expect((await cli(apply)).error.code).toBe("CONFLICT");
  expect(writes).toHaveLength(0);

  reply(path, rules);
  const ids = { repositoryId: "314", repositoryOwnerId: "27" };
  reply(`POST ${path}`, { ...rule, ...ids }, 201);
  expect((await cli(apply)).data.action).toBe("created");
  expect(JSON.parse(writes[0]!).createFor).toEqual(ids);
  expect(conditions).toEqual([null]);
});

test("pin an offered workflow ETag through preview and reject a race or downgrade without a retry", async () => {
  const path = `${base}/workflows`;
  const rules = { ...trust, workflows: [] };
  replies.set(path, () => Response.json(rules, { headers: { etag: tag } }));
  const preview = await cli(args);
  expect(preview.data.warnings.join(" ")).not.toContain("no conditional trust");
  const apply = [...args, "--apply", preview.data.planId];
  replies.set(path, () => Response.json(rules, { headers: { etag: '"next-version"' } }));
  expect((await cli(apply)).error.code).toBe("CONFLICT");

  for (const etag of ['W/"weak"', '"one", "two"', "*"]) {
    replies.set(path, () => Response.json(rules, { headers: { etag } }));
    expect((await cli()).ok).toBe(true);
    expect((await cli(args)).error.code).toBe("UNAVAILABLE");
  }

  reply(path, rules);
  expect((await cli(apply)).error.code).toBe("CONFLICT");
  expect(writes).toHaveLength(0);
  replies.set(path, () => Response.json(rules, { headers: { etag: tag } }));
  reply(`POST ${path}`, { message: hidden }, 412);
  expect((await cli(apply)).error.code).toBe("CONFLICT");
  expect(conditions).toEqual([tag]);
});

test("require repository identity on versioned Cloud rules and creation receipts", async () => {
  const path = `${base}/workflows`;
  replies.set(path, () => Response.json(trust, { headers: { etag: tag } }));
  expect((await cli()).data.workflows).toEqual([rule]);
  expect((await cli(args)).error.code).toBe("UNAVAILABLE");
  replies.set(path, () => Response.json({ ...trust, workflows: [] }, { headers: { etag: tag } }));
  const preview = await cli(args);
  reply(`POST ${path}`, { ...rule, repositoryId: "314" }, 201);
  const result = await cli([...args, "--apply", preview.data.planId]);
  expect(result.error).toMatchObject({ code: "OUTCOME_UNKNOWN", retryable: false });
  expect(conditions).toEqual([tag]);
});

test("match the broker's case-sensitive workflow path and use Cloud's own audience", async () => {
  const renamed = args.map((arg) => (arg === "pr-review.yml" ? "PR-review.yml" : arg));
  expect((await cli(renamed)).data.action).toBe("create");
  expect((await cli([...args, "--audience", trust.audience])).error.code).toBe("USAGE");
  reply(`${base}/workflows`, { ...trust, audience: null });
  expect((await cli(args)).error.code).toBe("UNAVAILABLE");
  expect(writes).toHaveLength(0);
});

test("refuse to overwrite a different preset, repository scope, integration set or reusable workflow", async () => {
  for (const change of [
    { githubAccess: "read-only" },
    { githubAccess: "write" },
    { allRepositories: true },
    { integrations: [...rule.integrations, "other"] },
    { integrations: [model.id] },
    { jobWorkflowRef: "acme/workflow/.github/workflows/shared.yml@refs/heads/main" },
    { repositoryId: "9999" },
  ]) {
    reply(`${base}/workflows`, { ...trust, workflows: [{ ...rule, ...change }] });
    expect((await cli(args)).error.code).toBe("CONFLICT");
  }

  expect(writes).toHaveLength(0);
});

test("refuse workflow self-authorization, missing integrations and unsupported trust changes", async () => {
  expect((await cli(args, { GITHUB_ACTIONS: "true" })).error.code).toBe("FORBIDDEN");
  expect(calls).toHaveLength(0);
  expect((await cli([...args, "--integration", "missing"])).error.code).toBe("NOT_FOUND");
  expect((await cli(args.map((arg) => (arg === rule.event ? "issues" : arg)))).error.code).toBe(
    "USAGE",
  );
  expect((await cli(args.map((arg) => (arg === "pr-review" ? "write" : arg)))).error.code).toBe(
    "USAGE",
  );
  await writeFile(join(dir, "repository.json"), hidden);
  expect((await cli(args)).error.code).toBe("UNAVAILABLE");
  expect(writes).toHaveLength(0);
});

test("bind preview to the default branch, repository identity and operator, and recheck role", async () => {
  reply(`${base}/workflows`, { ...trust, workflows: [] });
  const { data } = await cli(args);
  const apply = [...args, "--apply", data.planId];

  for (const change of [{ id: 315 }, { default_branch: "production" }, { owner: { id: 13 } }]) {
    await writeFile(join(dir, "repository.json"), JSON.stringify({ ...repo, ...change }));
    expect((await cli(apply)).error.code).toBe("CONFLICT");
  }

  await writeFile(join(dir, "repository.json"), JSON.stringify(repo));
  reply("/api/me", { user: { ...user, id: "different-operator" }, orgs: [org] });
  expect((await cli(apply)).error.code).toBe("CONFLICT");
  reply("/api/me", { user, orgs: [{ ...org, role: "viewer" }] });
  expect((await cli(apply)).error.code).toBe("FORBIDDEN");
  expect(writes).toHaveLength(0);
});

test("a refused write stays refused and uncertain publication is never retried", async () => {
  reply(`${base}/workflows`, { ...trust, workflows: [] });
  const { data } = await cli(args);
  const apply = [...args, "--apply", data.planId];

  reply(`POST ${base}/workflows`, { message: hidden }, 403);
  expect((await cli(apply)).error).toMatchObject({ code: "FORBIDDEN", outcome: "rejected" });

  for (const status of [201, 503]) {
    reply(
      `POST ${base}/workflows`,
      { ...data.workflow, allRepositories: true, message: hidden },
      status,
    );
    const result = await cli(apply);

    expect(result.error).toMatchObject({
      code: "OUTCOME_UNKNOWN",
      outcome: "unknown",
      retryable: false,
    });
    expect(result.error.hint).toContain("workflow inspect acme/web");
  }

  expect(writes).toHaveLength(3);
});

test("the first self-hosted trust pins repository IDs and discloses the change from deployment config", async () => {
  await config({ brokers: { own: { url: server.url.origin, adminKey } } });
  const keys = [model, { ...model, id: app.integrationId, kind: "github" }];

  reply("/v1/admin/integrations", {
    integrations: keys.map((key) => ({
      ...key,
      credentialSource: "encrypted-store",
      credentialVersion: 1,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    })),
  });

  reply("/v1/admin/workflows", { source: "deployment", audience: null, workflows: [] });
  expect((await cli(args)).error.code).toBe("USAGE");
  const request = [...args, "--audience", "own"];
  const { data } = await cli(request);

  expect(data.warnings.join(" ")).toContain("BROKER_CONFIG");
  const workflow = { ...rule, repositoryId: "314", repositoryOwnerId: "27" };

  reply("POST /v1/admin/workflows", { source: "runtime", audience: "own", workflows: [workflow] });
  expect((await cli([...request, "--apply", data.planId])).data.action).toBe("created");
  expect(JSON.parse(writes[0]!)).toEqual({ audience: "own", workflow });
  expect(calls.every((call) => call.includes("/v1/admin/"))).toBe(true);

  reply("POST /v1/admin/workflows", { source: "runtime", audience: "own", workflows: [rule] });
  expect((await cli([...request, "--apply", data.planId])).error.code).toBe("OUTCOME_UNKNOWN");
  expect(writes).toHaveLength(2);
  replies.set("/v1/admin/workflows", () =>
    Response.json(
      { source: "deployment", audience: null, workflows: [] },
      { headers: { etag: 'W/"weak"' } },
    ),
  );
  expect((await cli()).data.broker.kind).toBe("self-hosted");
  expect((await cli(request)).error.code).toBe("UNAVAILABLE");
  expect(writes).toHaveLength(2);
  replies.set("/v1/admin/workflows", () =>
    Response.json(
      { source: "deployment", audience: null, workflows: [] },
      { headers: { etag: tag } },
    ),
  );
  const guarded = await cli(request);
  reply("POST /v1/admin/workflows", { error: "workflows_changed" }, 412);
  expect((await cli([...request, "--apply", guarded.data.planId])).error.code).toBe("CONFLICT");
  expect(conditions).toEqual([null, null, tag]);
});
