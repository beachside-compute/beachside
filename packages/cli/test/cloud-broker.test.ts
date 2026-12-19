import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProviderServer } from "@beachside-internal/provider-fake/server";
import { revokeRecordedGrant } from "../src/broker";
import { Output } from "../src/output";
import { Session } from "../src/session";
import type { SandboxRecord } from "../src/store";
import { runCli } from "./run-cli";

const providerToken = "local-test-token-12345";
const cloudSessionToken = "cloud-session-token-0123456789abcdef";
const workflowToken = "bsw_workflow-broker-token-0123456789abcdef";
const oidcRequestToken = "gh-actions-broker-oidc-request-0123456789";
const localIssuerKey = "fixture-issuer-key-0123456789abcdef";
const hostedJwtA = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEiLCJ0ZW5hbnQiOiJhIn0.sig-org-a-secret";
const hostedJwtB = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEiLCJ0ZW5hbnQiOiJiIn0.sig-org-b-secret";
const grantToken = `bsg_${"b".repeat(64)}`;
const grantId = "de07c688-48d2-4073-bb20-c6e5c2893f19";
const fixture = join(import.meta.dir, "fake-adapter.ts");

let root: string;
let dir: string;
let provider: Awaited<ReturnType<typeof startFakeProviderServer>>;
let cloudServer: ReturnType<typeof Bun.serve>;
let otherCloudServer: ReturnType<typeof Bun.serve>;
let githubOidcServer: ReturnType<typeof Bun.serve>;
let hostedBrokerA: ReturnType<typeof Bun.serve>;
let hostedBrokerB: ReturnType<typeof Bun.serve>;
let localBroker: ReturnType<typeof Bun.serve>;
let oidcScenario: "push" | "issues" | "not_trusted" | "ambiguous" = "push";

type Call = { server: string; method: string; path: string; auth: string | null; body: unknown };

const calls: Call[] = [];

const kinds = {
  claude: "anthropic",
  gh: "github",
  api: "http",
  "reviews-router": "openrouter",
} as const;

function makeBrokerServer(name: string, acceptedToken: string) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const auth = request.headers.get("authorization");
      const body = request.method === "POST" ? await request.json().catch(() => null) : null;
      calls.push({ server: name, method: request.method, path: pathname, auth, body });

      if (auth !== `Bearer ${acceptedToken}`)
        return Response.json({ error: "unauthenticated" }, { status: 401 });

      if (pathname === "/v1/status")
        return Response.json({
          apiVersion: 2,
          role: "issuer",
          limits: { maxGrantTtlSeconds: 604_800 },
        });

      if (pathname === "/v1/grants" && request.method === "POST") {
        // SAFETY: the CLI sends this grant request shape.
        const { integrations } = body as { integrations: string[] };

        return Response.json(
          {
            id: grantId,
            token: grantToken,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            integrations,
            kinds,
          },
          { status: 201 },
        );
      }

      if (pathname === `/v1/grants/${grantId}/renew`)
        return Response.json({
          id: grantId,
          integrations: ["claude"],
          label: null,
          createdAt: null,
          expiresAt: "2030-01-01T00:00:00.000Z",
          requests: 0,
          lastUsedAt: null,
        });

      if (pathname === `/v1/grants/${grantId}` && request.method === "DELETE")
        return new Response(null, { status: 204 });

      if (pathname === "/v1/grants") return Response.json({ grants: [] });

      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "beachside-cloud-broker-")));
  provider = await startFakeProviderServer({
    hostname: "127.0.0.1",
    port: 0,
    statePath: join(root, "fake.json"),
    token: providerToken,
    testMode: true,
  });

  hostedBrokerA = makeBrokerServer("hosted-a", hostedJwtA);
  hostedBrokerB = makeBrokerServer("hosted-b", hostedJwtB);
  localBroker = makeBrokerServer("local", localIssuerKey);

  githubOidcServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${oidcRequestToken}`)
        return Response.json({ error: "unauthorized" }, { status: 401 });

      const audience = new URL(request.url).searchParams.get("audience");

      return Response.json({ value: `gh-oidc-jwt:${audience ?? ""}` });
    },
  });

  cloudServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const auth = request.headers.get("authorization");

      const body =
        request.method === "POST" || request.method === "PUT"
          ? await request.json().catch(() => null)
          : null;

      calls.push({ server: "cloud", method: request.method, path: pathname, auth, body });

      if (pathname === "/api/auth/github-oidc" && request.method === "POST") {
        if (oidcScenario === "not_trusted")
          return Response.json(
            { error: { code: "workflow_not_trusted", message: "Workflow is not trusted." } },
            { status: 403 },
          );

        if (oidcScenario === "ambiguous")
          return Response.json(
            { error: { code: "ambiguous_org", message: "Multiple orgs match." } },
            { status: 409 },
          );

        const workflowPath =
          oidcScenario === "issues"
            ? ".github/workflows/issue-triager.yml"
            : ".github/workflows/ci.yml";

        return Response.json(
          {
            token: workflowToken,
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            org: { id: "org_alpha", slug: "alpha-labs", name: "Alpha Labs" },
            role: "developer",
            integrations: [oidcScenario === "issues" ? "reviews-router" : "claude"],
            workflow: {
              repository: "acme/web",
              workflowRef: `acme/web/${workflowPath}@refs/heads/main`,
              workflowPath,
              ref: "refs/heads/main",
              event: oidcScenario,
              runId: "777",
            },
          },
          { headers: { "cache-control": "no-store" } },
        );
      }

      if (auth !== `Bearer ${cloudSessionToken}` && auth !== `Bearer ${workflowToken}`)
        return Response.json({ error: { code: "unauthenticated" } }, { status: 401 });

      if (pathname === "/api/me")
        return Response.json({
          user: { id: "user_1", email: "riley@example.com", name: "Riley Chen" },
          orgs: [
            {
              id: "org_alpha",
              slug: "alpha-labs",
              name: "Alpha Labs",
              personal: false,
              role: "owner",
              previousSlugs: [],
            },
            {
              id: "org_beta",
              slug: "beta-co",
              name: "Beta Co",
              personal: false,
              role: "developer",
              previousSlugs: [],
            },
          ],
        });

      if (pathname === "/api/orgs/org_alpha/broker")
        return Response.json({
          status: "active",
          url: hostedBrokerA.url.origin,
          issuer: "accepted",
        });

      if (pathname === "/api/orgs/org_beta/broker")
        return Response.json({
          status: "active",
          url: hostedBrokerB.url.origin,
          issuer: "accepted",
        });

      if (pathname === "/api/orgs/org_alpha/broker/token" && request.method === "POST")
        return Response.json(
          {
            url: hostedBrokerA.url.origin,
            token: hostedJwtA,
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          { headers: { "cache-control": "no-store" } },
        );

      if (pathname === "/api/orgs/org_beta/broker/token" && request.method === "POST")
        return Response.json(
          {
            url: hostedBrokerB.url.origin,
            token: hostedJwtB,
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
          },
          { headers: { "cache-control": "no-store" } },
        );

      // Accept sandbox state mirroring calls cleanly when reporting is left on.
      if (pathname.startsWith("/api/orgs/") && pathname.includes("/state/sandbox/")) {
        if (request.method === "DELETE") return new Response(null, { status: 204 });

        return Response.json({ id: "sbx_00000000000000000001", version: "1" }, { status: 201 });
      }

      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
  });

  otherCloudServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      calls.push({
        server: "other-cloud",
        method: request.method,
        path: new URL(request.url).pathname,
        auth: request.headers.get("authorization"),
        body: null,
      });

      return Response.json({ error: "unexpected" }, { status: 500 });
    },
  });
});

afterAll(async () => {
  await githubOidcServer.stop(true);
  await provider.stop(true);
  await cloudServer.stop(true);
  await otherCloudServer.stop(true);
  await hostedBrokerA.stop(true);
  await hostedBrokerB.stop(true);
  await localBroker.stop(true);
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  calls.length = 0;
  oidcScenario = "push";
  await fetch(new URL("/_test/reset", provider.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${providerToken}`, "Content-Type": "application/json" },
    body: "{}",
  });
  dir = await mkdtemp(join(root, "case-"));
});

type TestConfig = {
  cloud?: { url: string; token: string; org?: string; reporting?: boolean };
  defaultBroker?: string;
  brokers?: Record<string, { url: string; issuerKey?: string; adminKey?: string }>;
};

async function writeConfig(extra: TestConfig = {}) {
  await writeFile(
    join(dir, "beachside.json"),
    JSON.stringify({
      default: "fake",
      profiles: { fake: { module: fixture, export: "fake" } },
      ...extra,
    }),
  );
}

function signedInConfig(org = "org_alpha") {
  return {
    cloud: {
      url: cloudServer.url.origin,
      token: cloudSessionToken,
      org,
      reporting: false,
    },
  };
}

async function cli(args: string[], env: Record<string, string> = {}) {
  const { code, stdout, stderr } = await runCli(args, {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "",
      BEACHSIDE_TELEMETRY: "0",
      HOME: dir,
      BEACHSIDE_CONFIG: join(dir, "beachside.json"),
      BEACHSIDE_STATE_DIR: join(dir, "state"),
      BEACHSIDE_FAKE_URL: provider.url.origin,
      BEACHSIDE_FAKE_TOKEN: providerToken,
      BEACHSIDE_CLOUD_URL: cloudServer.url.origin,
      NO_PROXY: "127.0.0.1,localhost",
      ...env,
    },
  });

  // Neither Cloud session tokens, workflow tokens, minted broker JWTs, issuer keys nor grant tokens leak.
  for (const secret of [
    cloudSessionToken,
    workflowToken,
    oidcRequestToken,
    hostedJwtA,
    hostedJwtB,
    localIssuerKey,
    grantToken,
  ]) {
    expect(stdout).not.toContain(secret);
    expect(stderr).not.toContain(secret);
  }

  return { code, stdout, stderr };
}

test("signed in with no local brokers defaults to cloud for status, grants, create, renew and rm", async () => {
  await writeConfig(signedInConfig());

  const listed = await cli(["broker", "ls"]);
  expect(listed.code, listed.stderr).toBe(0);
  expect(listed.stdout).toContain("cloud");
  expect(listed.stdout).toContain(hostedBrokerA.url.origin);
  expect(listed.stdout).toContain("hosted (alpha-labs)");
  expect(listed.stdout).toContain("(default)");

  const listedJson = await cli(["broker", "ls", "--json"]);
  expect(listedJson.code, listedJson.stderr).toBe(0);
  expect(JSON.parse(listedJson.stdout).data.brokers).toEqual([
    {
      name: "cloud",
      url: hostedBrokerA.url.origin,
      org: "alpha-labs",
      hosted: true,
      default: true,
      issuerKey: true,
      adminKey: false,
    },
  ]);

  const status = await cli(["broker", "status", "--json"]);
  expect(status.code, status.stderr).toBe(0);
  expect(JSON.parse(status.stdout)).toMatchObject({
    ok: true,
    data: { url: hostedBrokerA.url.origin, role: "issuer" },
  });

  const created = await cli([
    "create",
    "--name",
    "agent",
    "--prepared",
    "fake-starter",
    "--grant",
    "claude",
    "--json",
  ]);

  expect(created.code, created.stdout).toBe(0);

  const record = JSON.parse(await readFile(join(dir, "state", "sandboxes", "agent.json"), "utf8"));
  expect(record.grant).toMatchObject({
    broker: "cloud",
    url: hostedBrokerA.url.origin,
    id: grantId,
  });

  // Switch defaultBroker to a self-hosted broker; renew & rm still target the recorded cloud broker.
  await writeConfig({
    ...signedInConfig(),
    defaultBroker: "work",
    brokers: { work: { url: localBroker.url.origin, issuerKey: localIssuerKey } },
  });

  calls.length = 0;
  const renewed = await cli(["broker", "grant", "renew", "agent", "--ttl", "1h"]);
  expect(renewed.code, renewed.stderr).toBe(0);
  expect(calls.some((call) => call.server === "hosted-a" && call.path.endsWith("/renew"))).toBe(
    true,
  );
  expect(calls.some((call) => call.server === "local")).toBe(false);

  calls.length = 0;
  const removed = await cli(["rm", "agent"]);
  expect(removed.code, removed.stderr).toBe(0);
  expect(calls.some((call) => call.server === "hosted-a" && call.method === "DELETE")).toBe(true);
  expect(calls.some((call) => call.server === "local")).toBe(false);
});

test("precedence preserves self-hosted default, allows --broker, BEACHSIDE_BROKER, BEACHSIDE_BROKER_URL and broker use", async () => {
  await writeConfig({
    ...signedInConfig(),
    defaultBroker: "work",
    brokers: { work: { url: localBroker.url.origin, issuerKey: localIssuerKey } },
  });

  // Self-hosted default stays active without hitting Cloud.
  const defaultStatus = await cli(["broker", "status", "--json"]);
  expect(defaultStatus.code, defaultStatus.stderr).toBe(0);
  expect(JSON.parse(defaultStatus.stdout).data.url).toBe(localBroker.url.origin);
  expect(calls.some((call) => call.server === "cloud")).toBe(false);

  // --broker cloud overrides self-hosted default.
  calls.length = 0;
  const viaFlag = await cli(["broker", "status", "--broker", "cloud", "--json"]);
  expect(viaFlag.code, viaFlag.stderr).toBe(0);
  expect(JSON.parse(viaFlag.stdout).data.url).toBe(hostedBrokerA.url.origin);

  // broker use cloud switches defaultBroker to "cloud"; --broker work overrides it.
  const useCloud = await cli(["broker", "use", "cloud"]);
  expect(useCloud.code, useCloud.stderr).toBe(0);
  expect(JSON.parse(await readFile(join(dir, "beachside.json"), "utf8")).defaultBroker).toBe(
    "cloud",
  );

  const viaWork = await cli(["broker", "status", "--broker", "work", "--json"]);
  expect(viaWork.code, viaWork.stderr).toBe(0);
  expect(JSON.parse(viaWork.stdout).data.url).toBe(localBroker.url.origin);

  // BEACHSIDE_BROKER_URL overrides defaultBroker: "cloud".
  calls.length = 0;

  const viaEnvUrl = await cli(["broker", "status", "--json"], {
    BEACHSIDE_BROKER_URL: localBroker.url.origin,
    BEACHSIDE_BROKER_ISSUER_KEY: localIssuerKey,
  });

  expect(viaEnvUrl.code, viaEnvUrl.stderr).toBe(0);
  expect(JSON.parse(viaEnvUrl.stdout).data.url).toBe(localBroker.url.origin);
  expect(calls.some((call) => call.server === "cloud")).toBe(false);

  // Explicit --broker cloud beats BEACHSIDE_BROKER_URL.
  const flagBeatsEnvUrl = await cli(["broker", "status", "--broker", "cloud", "--json"], {
    BEACHSIDE_BROKER_URL: localBroker.url.origin,
    BEACHSIDE_BROKER_ISSUER_KEY: localIssuerKey,
  });

  expect(flagBeatsEnvUrl.code, flagBeatsEnvUrl.stderr).toBe(0);
  expect(JSON.parse(flagBeatsEnvUrl.stdout).data.url).toBe(hostedBrokerA.url.origin);

  // broker ls shows both brokers and marks cloud as (default).
  const listed = await cli(["broker", "ls"]);
  expect(listed.code, listed.stderr).toBe(0);
  expect(listed.stdout).toMatch(/cloud\s+.*\(default\)/);
  expect(listed.stdout).not.toMatch(/work\s+.*\(default\)/);

  // Switch back to work.
  const useWork = await cli(["broker", "use", "work"]);
  expect(useWork.code, useWork.stderr).toBe(0);
  expect(JSON.parse(await readFile(join(dir, "beachside.json"), "utf8")).defaultBroker).toBe(
    "work",
  );
});

test("reserves cloud in broker add/rm and rejects signed-out cloud usage clearly", async () => {
  await writeConfig();

  const addCloud = await cli([
    "broker",
    "add",
    "cloud",
    "--url",
    localBroker.url.origin,
    "--issuer-key",
    localIssuerKey,
    "--no-check",
  ]);

  expect(addCloud.code).toBe(2);
  expect(addCloud.stderr).toContain('"cloud" is reserved');

  const rmCloud = await cli(["broker", "rm", "cloud"]);
  expect(rmCloud.code).toBe(2);
  expect(rmCloud.stderr).toContain("built-in broker");

  const signedOutExplicit = await cli(["broker", "status", "--broker", "cloud"]);
  expect(signedOutExplicit.code).toBe(5);
  expect(signedOutExplicit.stderr).toContain("beachside login");

  const useSignedOut = await cli(["broker", "use", "cloud"]);
  expect(useSignedOut.code).toBe(5);
  expect(useSignedOut.stderr).toContain("beachside login");

  // Manually configured defaultBroker: "cloud" while signed out hints login and broker use.
  await writeConfig({
    defaultBroker: "cloud",
    brokers: { work: { url: localBroker.url.origin, issuerKey: localIssuerKey } },
  });
  const signedOutDefault = await cli(["broker", "status"]);
  expect(signedOutDefault.code).toBe(5);
  expect(signedOutDefault.stderr).toContain("beachside login");
  expect(signedOutDefault.stderr).toContain("beachside broker use <name>");
});

test("admin subcommands on cloud point to the Beachside Cloud dashboard credentials page", async () => {
  await writeConfig(signedInConfig());

  for (const args of [
    ["broker", "integration", "list"],
    ["broker", "issuer", "show"],
    ["broker", "canary", "list"],
    ["broker", "alert", "list"],
    ["broker", "config", "show"],
    ["broker", "grant", "list", "--all"],
  ]) {
    const result = await cli(args);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("Beachside Cloud dashboard");
    expect(result.stderr).toContain(`${cloudServer.url.origin}/alpha-labs/credentials`);
  }

  // Issuer grant listing works cleanly.
  const listGrants = await cli(["broker", "grant", "list", "--json"]);
  expect(listGrants.code, listGrants.stderr).toBe(0);
  expect(JSON.parse(listGrants.stdout)).toMatchObject({ ok: true, data: { grants: [] } });
});

test("org switch refuses renewing or revoking a grant from another org's hosted broker", async () => {
  await writeConfig(signedInConfig("org_alpha"));

  const created = await cli([
    "create",
    "--name",
    "alpha-box",
    "--prepared",
    "fake-starter",
    "--grant",
    "claude",
  ]);

  expect(created.code, created.stderr).toBe(0);

  // Switch active org to org_beta (different hosted broker origin).
  await writeConfig(signedInConfig("org_beta"));
  calls.length = 0;

  const renewWrongOrg = await cli(["broker", "grant", "renew", "alpha-box", "--ttl", "1h"]);
  expect(renewWrongOrg.code).toBe(3);
  expect(renewWrongOrg.stderr).toContain("beachside org use");
  // Must NOT hit Org B's broker with Org A's grant id.
  expect(calls.filter((call) => call.server === "hosted-b")).toEqual([]);

  // rm still removes the sandbox and notes why the grant wasn't revoked, without hitting Org B.
  const rmWrongOrg = await cli(["rm", "alpha-box"]);
  expect(rmWrongOrg.code, rmWrongOrg.stderr).toBe(0);
  expect(rmWrongOrg.stderr).toContain("could not revoke grant");
  expect(calls.filter((call) => call.server === "hosted-b")).toEqual([]);
});

test("origin pinning refuses sending the session token to a different BEACHSIDE_CLOUD_URL", async () => {
  await writeConfig(signedInConfig());

  const mismatch = await cli(["broker", "status"], {
    BEACHSIDE_CLOUD_URL: otherCloudServer.url.origin,
  });

  expect(mismatch.code).toBe(5);
  expect(mismatch.stderr).toContain(
    `Signed in to ${cloudServer.url.origin}, not ${otherCloudServer.url.origin}`,
  );
  expect(calls.filter((call) => call.server === "other-cloud")).toEqual([]);
});

test("revokeRecordedGrant still revokes a hosted grant after the command signal is aborted", async () => {
  await writeConfig(signedInConfig());

  const controller = new AbortController();
  controller.abort(new Error("SIGINT"));
  const notes: string[] = [];

  const session = new Session({
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      BEACHSIDE_CONFIG: join(dir, "beachside.json"),
      BEACHSIDE_STATE_DIR: join(dir, "state"),
      BEACHSIDE_CLOUD_URL: cloudServer.url.origin,
      NO_PROXY: "127.0.0.1,localhost",
    },
    cwd: dir,
    out: new Output(false, {
      stdout: () => {},
      stderr: (text) =>
        notes.push(text instanceof Uint8Array ? Buffer.from(text).toString() : text),
    }),
    flags: { json: false, config: join(dir, "beachside.json"), stateDir: join(dir, "state") },
    signal: controller.signal,
    stdin: async function* () {},
  });

  const record: SandboxRecord = {
    format: 1,
    kind: "sandbox",
    name: "interrupted",
    status: "created",
    profile: "fake",
    provider: "fake",
    createdAt: new Date().toISOString(),
    labels: {},
    reference: null,
    grant: {
      broker: "cloud",
      url: hostedBrokerA.url.origin,
      id: grantId,
      integrations: ["claude"],
      env: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  };

  await revokeRecordedGrant(session, record);

  expect(notes).toEqual([]);
  expect(
    calls.some(
      (call) => call.server === "cloud" && call.path === "/api/orgs/org_alpha/broker/token",
    ),
  ).toBe(true);
  expect(
    calls.some(
      (call) =>
        call.server === "hosted-a" &&
        call.method === "DELETE" &&
        call.path === `/v1/grants/${grantId}`,
    ),
  ).toBe(true);
});

test("preserves an existing self-hosted broker named cloud until it is removed", async () => {
  await writeConfig({
    ...signedInConfig(),
    defaultBroker: "cloud",
    brokers: { cloud: { url: localBroker.url.origin, issuerKey: localIssuerKey } },
  });

  // Resolves the legacy self-hosted broker named "cloud" instead of the hosted broker.
  const status = await cli(["broker", "status", "--json"]);
  expect(status.code, status.stderr).toBe(0);
  expect(JSON.parse(status.stdout).data.url).toBe(localBroker.url.origin);
  expect(calls.some((call) => call.server === "cloud")).toBe(false);

  // broker ls keeps the legacy local broker and does not emit a duplicate hosted cloud row.
  const listed = await cli(["broker", "ls", "--json"]);
  expect(listed.code, listed.stderr).toBe(0);
  expect(JSON.parse(listed.stdout).data.brokers).toEqual([
    {
      name: "cloud",
      url: localBroker.url.origin,
      default: true,
      issuerKey: true,
      adminKey: false,
    },
  ]);

  // broker rm cloud removes the legacy self-hosted entry, then cloud resolves to hosted.
  const removed = await cli(["broker", "rm", "cloud"]);
  expect(removed.code, removed.stderr).toBe(0);
  expect(removed.stdout).toContain("removed broker cloud");

  calls.length = 0;

  const afterRm = await cli(["broker", "status", "--json"]);
  expect(afterRm.code, afterRm.stderr).toBe(0);
  expect(JSON.parse(afterRm.stdout).data.url).toBe(hostedBrokerA.url.origin);
});

test("broker ls reflects BEACHSIDE_BROKER precedence over BEACHSIDE_BROKER_URL and defaultBroker", async () => {
  await writeConfig({
    ...signedInConfig(),
    defaultBroker: "cloud",
    brokers: { work: { url: localBroker.url.origin, issuerKey: localIssuerKey } },
  });

  const bothEnv = await cli(["broker", "ls", "--json"], {
    BEACHSIDE_BROKER: "work",
    BEACHSIDE_BROKER_URL: hostedBrokerB.url.origin,
  });

  expect(bothEnv.code, bothEnv.stderr).toBe(0);
  expect(JSON.parse(bothEnv.stdout).data.brokers).toEqual([
    {
      name: "work",
      url: localBroker.url.origin,
      default: true,
      issuerKey: true,
      adminKey: false,
    },
    {
      name: "cloud",
      url: hostedBrokerA.url.origin,
      org: "alpha-labs",
      hosted: true,
      default: false,
      issuerKey: true,
      adminKey: false,
    },
  ]);

  const bothText = await cli(["broker", "ls"], {
    BEACHSIDE_BROKER: "work",
    BEACHSIDE_BROKER_URL: hostedBrokerB.url.origin,
  });

  expect(bothText.code, bothText.stderr).toBe(0);
  expect(bothText.stdout).toMatch(/work\s+.*\(default via BEACHSIDE_BROKER\)/);
  expect(bothText.stdout).not.toContain("(default via env)");

  const cloudEnv = await cli(["broker", "ls", "--json"], { BEACHSIDE_BROKER: "cloud" });
  expect(cloudEnv.code, cloudEnv.stderr).toBe(0);
  expect(JSON.parse(cloudEnv.stdout).data.brokers).toEqual([
    {
      name: "work",
      url: localBroker.url.origin,
      default: false,
      issuerKey: true,
      adminKey: false,
    },
    {
      name: "cloud",
      url: hostedBrokerA.url.origin,
      org: "alpha-labs",
      hosted: true,
      default: true,
      issuerKey: true,
      adminKey: false,
    },
  ]);
});

test("run uses issues OIDC for a 15-minute OpenRouter grant and revokes it on cleanup", async () => {
  oidcScenario = "issues";
  await writeConfig();

  const seed = await fetch(new URL("/_test/seed", provider.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${providerToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      submissionId: "*",
      action: "exec",
      command: {
        command: { kind: "argv", argv: ["true"] },
        env: {
          GH_TOKEN: "github-job-fixture",
          OPENROUTER_BASE_URL: `${hostedBrokerA.url.origin}/gateway/reviews-router/v1`,
          OPENROUTER_API_KEY: grantToken,
        },
        exitCode: 0,
      },
    }),
  });

  expect(seed.ok).toBe(true);

  const result = await cli(
    [
      "run",
      "--prepared",
      "fake-starter",
      "--broker",
      "cloud",
      "--grant",
      "reviews-router",
      "--grant-ttl",
      "15m",
      "--env",
      "GH_TOKEN",
      "--",
      "true",
    ],
    {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "issues",
      GH_TOKEN: "github-job-fixture",
      FREESTYLE_API_KEY: "provider-key-on-runner",
      ACTIONS_ID_TOKEN_REQUEST_URL: `${githubOidcServer.url.origin}/oidc`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcRequestToken,
    },
  );

  expect(result.code, result.stderr).toBe(0);
  expect(calls.find((call) => call.path === "/api/auth/github-oidc")?.body).toEqual({
    token: `gh-oidc-jwt:${cloudServer.url.origin}`,
  });
  expect(calls.find((call) => call.path === "/api/orgs/org_alpha/broker/token")?.auth).toBe(
    `Bearer ${workflowToken}`,
  );
  expect(calls.filter((call) => call.path === "/v1/grants")).toMatchObject([
    {
      server: "hosted-a",
      method: "POST",
      body: { integrations: ["reviews-router"], ttlSeconds: 900 },
    },
  ]);
  expect(calls.find((call) => call.path === `/v1/grants/${grantId}`)?.method).toBe("DELETE");
});

test("GitHub Actions OIDC resolves the hosted cloud broker with explicit opt-in on custom URLs, never implicitly leaks to custom URLs, and respects local precedence", async () => {
  const oidcEnv = {
    ACTIONS_ID_TOKEN_REQUEST_URL: `${githubOidcServer.url.origin}/oidc`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcRequestToken,
    BEACHSIDE_STATE_DIR: join(dir, "local-state"),
  };

  // Custom BEACHSIDE_CLOUD_URL without explicit opt-in does NOT implicitly send OIDC tokens.
  await writeConfig({});

  const implicitCustom = await cli(
    ["create", "--name", "oidc-custom-blocked", "--prepared", "fake-starter", "--grant", "claude"],
    oidcEnv,
  );

  expect(implicitCustom.code).not.toBe(0);
  expect(calls.some((call) => call.server === "cloud")).toBe(false);

  // Explicit BEACHSIDE_ORG (or --broker cloud) exchanges OIDC and resolves hosted broker A.
  const explicitEnv = { ...oidcEnv, BEACHSIDE_ORG: "alpha-labs" };

  const created = await cli(
    ["create", "--name", "oidc-box", "--prepared", "fake-starter", "--grant", "claude"],
    explicitEnv,
  );

  expect(created.code, created.stderr).toBe(0);
  expect(
    calls.some((call) => call.server === "cloud" && call.path === "/api/auth/github-oidc"),
  ).toBe(true);
  expect(
    calls.some(
      (call) =>
        call.server === "cloud" &&
        call.path === "/api/orgs/org_alpha/broker/token" &&
        call.auth === `Bearer ${workflowToken}`,
    ),
  ).toBe(true);
  expect(calls.some((call) => call.server === "hosted-a" && call.path === "/v1/grants")).toBe(true);

  const removed = await cli(["rm", "oidc-box"], explicitEnv);
  expect(removed.code, removed.stderr).toBe(0);
  expect(
    calls.some((call) => call.server === "hosted-a" && call.path === `/v1/grants/${grantId}`),
  ).toBe(true);

  // Explicit --broker cloud fails loudly when workflow is not trusted or org is ambiguous.
  oidcScenario = "not_trusted";

  const untrusted = await cli(
    [
      "create",
      "--name",
      "oidc-fail",
      "--prepared",
      "fake-starter",
      "--broker",
      "cloud",
      "--grant",
      "claude",
    ],
    oidcEnv,
  );

  expect(untrusted.code).not.toBe(0);
  expect(untrusted.stderr).toContain("not trusted");

  oidcScenario = "ambiguous";

  const ambiguous = await cli(
    [
      "create",
      "--name",
      "oidc-ambig",
      "--prepared",
      "fake-starter",
      "--broker",
      "cloud",
      "--grant",
      "claude",
    ],
    oidcEnv,
  );

  expect(ambiguous.code).not.toBe(0);
  expect(ambiguous.stderr).toContain("BEACHSIDE_ORG");

  // Existing self-hosted broker still takes precedence over OIDC cloud broker.
  calls.length = 0;
  oidcScenario = "push";
  await writeConfig({
    brokers: { work: { url: localBroker.url.origin, issuerKey: localIssuerKey } },
  });

  const localBox = await cli(
    ["create", "--name", "local-broker-box", "--prepared", "fake-starter", "--grant", "claude"],
    explicitEnv,
  );

  expect(localBox.code, localBox.stderr).toBe(0);
  expect(calls.some((call) => call.server === "local" && call.path === "/v1/grants")).toBe(true);
  expect(calls.some((call) => call.server === "cloud")).toBe(false);
});
