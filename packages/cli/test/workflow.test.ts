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
  calls.length = 0;
  replies.clear();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      calls.push(`${request.method} ${path}`);
      const key = path.startsWith("/v1/") ? adminKey : token;

      if (request.headers.get("authorization") !== `Bearer ${key}`)
        return Response.json({ message: hidden }, { status: 401 });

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

async function invoke(args: string[], env: Record<string, string> = {}, signal?: AbortSignal) {
  const result = await runCli(["workflow", ...args], {
    signal,
    cwd: dir,
    env: {
      HOME: dir,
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
      githubPermissions: { [app.integrationId]: app.permissions },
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

test("exclude suspended, unlinked, wrong-account, missing-repo and mismatched installations", async () => {
  const installations = [
    { ...app, suspended: true },
    { ...app, integrationId: null },
    { ...app, repositorySelection: "all", accountLogin: "elsewhere" },
    { ...app, repositories: ["acme/other"] },
    { ...app, integrationId: "github-99" },
  ];

  reply(`${base}/github`, { orgId: org.id, available: true, installations });
  expect((await cli()).data.github).toEqual([]);
});

test("inspect preserves installation permissions without deciding which recipe can use them", async () => {
  const permissions = { contents: "read", pull_requests: "read", issues: "write" };
  reply(`${base}/github`, {
    orgId: org.id,
    available: true,
    installations: [{ ...app, permissions }],
  });
  const { data } = await cli();
  expect(data.github).toEqual([app.integrationId]);
  expect(data.githubPermissions).toEqual({ [app.integrationId]: permissions });
  const human = await invoke(["inspect", "acme/web"]);
  expect(human.code).toBe(0);
  expect(human.stdout).toContain("pull_requests read");
  expect(human.stdout).toContain(`Audience: ${trust.audience}`);
});

test("invalid repository names and extra arguments fail before discovery", async () => {
  for (const input of [["acme/.."], ["acme/."], ["acme/web", "extra"]])
    expect((await cli(["inspect", ...input])).error.code).toBe("USAGE");
  expect(calls).toEqual([]);
});

test("report the inactive broker before dependent endpoints and reject unmanaged keys", async () => {
  reply(`${base}/broker`, { status: "inactive", url: null });
  reply(`${base}/integrations`, {}, 503);
  expect((await cli()).error.message).toContain("broker is not active");
  expect(calls).toEqual(["GET /api/me", `GET ${base}/broker`]);
  reply(`${base}/broker`, { status: "active", url: "https://acme.broker.example" });
  reply(`${base}/integrations`, { orgId: org.id, managed: false, integrations: [] });
  expect((await cli()).error.code).toBe("FORBIDDEN");
  reply(`${base}/integrations`, {}, 429);
  expect((await cli()).error.code).toBe("RATE_LIMIT");
});

test("interrupted self-hosted inspection uses the CLI cancellation code", async () => {
  await config({ brokers: { own: { url: server.url.origin, adminKey } } });

  const result = await invoke(
    ["inspect", "acme/web", "--broker", "own", "--json"],
    {},
    AbortSignal.abort(),
  );

  expect(JSON.parse(result.stdout).error.code).toBe("INTERRUPTED");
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

  reply("/v1/admin/workflows", { source: "deployment", audience: "own", workflows: [rule] });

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
      githubPermissions: null,
      workflows: [rule],
      integrations: [{ id: model.id, kind: model.kind }],
    });
  }

  expect(calls.every((call) => call.startsWith("GET /v1/admin/"))).toBe(true);
});
