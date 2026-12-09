import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Json } from "@beachside/adapter";
import { startFakeProviderServer } from "@beachside-internal/provider-fake/server";
import { z } from "zod";

const SandboxRecord = z.looseObject({
  reference: z.looseObject({ nativeId: z.string() }).nullable().optional(),
  config: z
    .looseObject({
      envSets: z
        .array(
          z.looseObject({
            name: z.string(),
            source: z.string(),
            version: z.number().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  grant: z.looseObject({ env: z.array(z.string()) }).optional(),
});

const fixture = join(import.meta.dir, "fake-adapter.ts");
const mainEntry = join(import.meta.dir, "..", "src", "main.ts");

const ServerAddress = z.object({ port: z.number() });

const issuerKey = "fixture-issuer-key-0123456789abcdef";

const GrantRequestBody = z.object({
  integrations: z.array(z.string()).default([]),
});

const brokerKinds = {
  openai: "openai",
  openrouter: "openrouter",
  anthropic: "anthropic",
  "custom-api": "http",
} as const;

type BrokerMock = {
  url: string;
  issueCalls: Array<{ integrations: string[] }>;
  close: () => Promise<void>;
};

async function startBrokerMock(): Promise<BrokerMock> {
  const mock: BrokerMock = {
    url: "",
    issueCalls: [],
    close: async () => undefined,
  };

  let nextId = 1;

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/v1/grants") {
      const chunks: Buffer[] = [];

      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const parsed = GrantRequestBody.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));

      mock.issueCalls.push(parsed);

      const n = nextId++;
      const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const token = `bsg_${String(n).repeat(64).slice(0, 64)}`;
      const expiresAt = new Date(Date.now() + 3600_000).toISOString();

      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id,
          token,
          expiresAt,
          integrations: parsed.integrations,
          kinds: brokerKinds,
        }),
      );

      return;
    }

    if (req.method === "POST" && /^\/v1\/grants\/[^/]+\/revoke$/.test(url.pathname)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ revoked: true }));

      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = ServerAddress.parse(server.address());

  mock.url = `http://127.0.0.1:${port}`;
  mock.close = () => new Promise((done) => server.close(() => done()));

  return mock;
}

describe("Slice 3: env sets, broker grant merging, and secret-safe setup cache builds", () => {
  const fakeToken = "slice3-fake-token";
  let fakeRoot: string;
  let fakeServer: Awaited<ReturnType<typeof startFakeProviderServer>>;
  let broker: BrokerMock;
  let dir: string;
  let home: string;
  let stateDir: string;

  beforeAll(async () => {
    fakeRoot = await mkdtemp(join(tmpdir(), "beachside-slice3-fake-"));
    fakeServer = await startFakeProviderServer({
      hostname: "127.0.0.1",
      port: 0,
      statePath: join(fakeRoot, "fake.json"),
      token: fakeToken,
      testMode: true,
    });
  });

  afterAll(async () => {
    await fakeServer.stop(true);
    await rm(fakeRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await fetch(new URL("/_test/reset", fakeServer.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${fakeToken}`, "Content-Type": "application/json" },
      body: "{}",
    });
    broker = await startBrokerMock();
    dir = await mkdtemp(join(tmpdir(), "beachside-slice3-"));
    home = join(dir, "home");
    stateDir = join(dir, "state");
    await mkdir(home, { recursive: true });
  });

  afterEach(async () => {
    await broker.close();
    await rm(dir, { recursive: true, force: true });
  });

  const configPath = () => join(dir, "beachside.json");

  async function writeConfig(extra: Record<string, Json> = {}) {
    await writeFile(
      configPath(),
      JSON.stringify(
        {
          default: "dev",
          state: { kind: "fs", dir: stateDir },
          brokers: {
            local: { url: broker.url, issuerKey },
          },
          defaultBroker: "local",
          profiles: {
            dev: { module: fixture, export: "localShell" },
          },
          ...extra,
        },
        null,
        2,
      ),
    );
  }

  async function cli(args: string[], extraEnv: Record<string, string | undefined> = {}) {
    const child = Bun.spawn(
      ["bun", mainEntry, "--config", configPath(), "--state-dir", stateDir, ...args],
      {
        cwd: dir,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          XDG_CACHE_HOME: join(home, ".cache"),
          BEACHSIDE_TELEMETRY: "0",
          BEACHSIDE_FAKE_URL: fakeServer.url.origin,
          BEACHSIDE_FAKE_TOKEN: fakeToken,
          BEACHSIDE_FAKE_HOMES: join(fakeRoot, "homes"),
          ...extraEnv,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    return { code, stdout, stderr };
  }

  const envelope = (result: { stdout: string }) => JSON.parse(result.stdout);

  async function readSandboxFile(sandboxName: string, file: string): Promise<string> {
    const raw = JSON.parse(
      await readFile(join(stateDir, "sandboxes", `${sandboxName}.json`), "utf8"),
    );

    const record = SandboxRecord.parse(raw);

    return readFile(join(fakeRoot, "homes", record.reference!.nativeId, file), "utf8");
  }

  test("applies full env precedence: setup.env -> profile envSets -> --env-set -> --env-file -> --env", async () => {
    await writeFile(join(dir, "vars.env"), "FROM_FILE=file\nOVERRIDE_ALL=file\n");

    await writeConfig({
      profiles: {
        dev: { module: fixture, export: "localShell", envSets: ["base-env"] },
      },
      setups: {
        dump: {
          env: {
            FROM_SETUP: "setup",
            FROM_PROFILE_ENV: "setup",
            FROM_FLAG_ENV: "setup",
            FROM_FILE: "setup",
            OVERRIDE_ALL: "setup",
          },
          setup: [
            'printf "%s|%s|%s|%s|%s|%s\\n" "$FROM_SETUP" "$FROM_PROFILE_ENV" "$FROM_FLAG_ENV" "$FROM_FILE" "$OVERRIDE_ALL" "$SECRET_REF" > out.txt',
          ],
        },
      },
      env: {
        "base-env": {
          values: {
            FROM_PROFILE_ENV: { kind: "plain", value: "profile-set" },
            FROM_FLAG_ENV: { kind: "plain", value: "profile-set" },
            OVERRIDE_ALL: { kind: "plain", value: "profile-set" },
            SECRET_REF: { kind: "ref", ref: "env:MY_SECRET" },
          },
        },
        "flag-env": {
          values: {
            FROM_FLAG_ENV: { kind: "plain", value: "flag-set" },
            OVERRIDE_ALL: { kind: "plain", value: "flag-set" },
          },
        },
      },
    });

    const created = await cli(
      [
        "create",
        "--name",
        "prec",
        "--prepared",
        "fake-starter",
        "--setup",
        "dump",
        "--env-set",
        "flag-env",
        "--env-file",
        "vars.env",
        "--env",
        "OVERRIDE_ALL=cli",
        "--json",
      ],
      { MY_SECRET: "top-secret-42" },
    );

    expect(created.code, created.stdout).toBe(0);
    expect((await readSandboxFile("prec", "out.txt")).trim()).toBe(
      "setup|profile-set|flag-set|file|cli|top-secret-42",
    );

    const record = SandboxRecord.parse(
      JSON.parse(await readFile(join(stateDir, "sandboxes", "prec.json"), "utf8")),
    );

    expect(record.config?.envSets).toEqual([
      { name: "base-env", source: "local" },
      { name: "flag-env", source: "local" },
    ]);
  });

  test("env-set refs with hosts are brokered by the provider: placeholder in the sandbox, delivery in the record", async () => {
    await writeConfig({
      env: {
        keys: {
          values: {
            OPENAI_API_KEY: { kind: "ref", ref: "env:MY_KEY", for: "openai" },
            STRIPE_KEY: { kind: "ref", ref: "env:MY_KEY", hosts: ["api.stripe.com"] },
            DB_URL: { kind: "ref", ref: "env:MY_DB" },
          },
        },
      },
    });

    const created = await cli(
      ["create", "--name", "brk", "--prepared", "fake-starter", "--env-set", "keys", "--json"],
      { MY_KEY: "sk-brokered-123", MY_DB: "postgres://plain" },
    );

    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).not.toContain("sk-brokered-123");

    const ran = await cli(["exec", "brk", "--", "sh", "-c", 'echo "$OPENAI_API_KEY|$DB_URL"']);
    expect(ran.stdout.trim()).toBe("beachside:OPENAI_API_KEY|postgres://plain");

    const raw = await readFile(join(stateDir, "sandboxes", "brk.json"), "utf8");
    expect(raw).not.toContain("sk-brokered-123");
    expect(JSON.parse(raw).secrets).toEqual([
      { env: "DB_URL", delivery: "plain" },
      { env: "OPENAI_API_KEY", delivery: "provider", hosts: ["api.openai.com"] },
      { env: "STRIPE_KEY", delivery: "provider", hosts: ["api.stripe.com"] },
    ]);

    const inspected = await cli(["inspect", "brk"]);
    expect(inspected.stdout).toContain("OPENAI_API_KEY brokered by dev for api.openai.com");
    expect(inspected.stdout).toContain("DB_URL plain");
  });

  test("a snapshot restore refuses brokered env-set values before creating anything", async () => {
    await writeConfig({
      env: {
        keys: { values: { OPENAI_API_KEY: { kind: "ref", ref: "env:MY_KEY", for: "openai" } } },
      },
    });

    const restored = await cli(["create", "--snapshot", "snap", "--env-set", "keys"], {
      MY_KEY: "sk-brokered-123",
    });

    expect(restored.code).not.toBe(0);
    expect(restored.stderr).toContain("cannot carry brokered secrets (OPENAI_API_KEY)");
    expect(restored.stderr).not.toContain("sk-brokered-123");
  });

  test("merges grants from profile envSets, --env-set, and --grant into ONE acquireGrant call and rejects conflicts", async () => {
    await writeConfig({
      profiles: {
        dev: { module: fixture, export: "localShell", envSets: ["profile-grants"] },
      },
      env: {
        "profile-grants": {
          values: {},
          grants: [{ integration: "openai" }, { integration: "openrouter" }],
        },
        "extra-grants": {
          values: {},
          grants: [
            { integration: "openrouter" },
            { integration: "custom-api", baseUrlEnv: "CUSTOM_URL", apiKeyEnv: "CUSTOM_KEY" },
          ],
        },
        "conflicting-grants": {
          values: {},
          grants: [{ integration: "custom-api", baseUrlEnv: "OTHER_URL", apiKeyEnv: "OTHER_KEY" }],
        },
      },
    });

    const conflict = await cli([
      "create",
      "--name",
      "bad-grant",
      "--prepared",
      "fake-starter",
      "--env-set",
      "extra-grants",
      "--env-set",
      "conflicting-grants",
      "--json",
    ]);

    expect(conflict.code).toBe(2);
    expect(envelope(conflict).error.message).toContain("Conflicting variable names");
    expect(broker.issueCalls).toHaveLength(0);

    const ok = await cli([
      "create",
      "--name",
      "merged-box",
      "--prepared",
      "fake-starter",
      "--env-set",
      "extra-grants",
      "--grant",
      "anthropic",
      "--json",
    ]);

    expect(ok.code, ok.stdout).toBe(0);
    expect(broker.issueCalls).toHaveLength(1);
    expect([...(broker.issueCalls[0]?.integrations ?? [])].sort()).toEqual([
      "anthropic",
      "custom-api",
      "openai",
      "openrouter",
    ]);

    const mergedRecord = SandboxRecord.parse(
      JSON.parse(await readFile(join(stateDir, "sandboxes", "merged-box.json"), "utf8")),
    );

    expect(mergedRecord.grant?.env).toContain("CUSTOM_URL");
    expect(mergedRecord.grant?.env).toContain("CUSTOM_KEY");
    expect(mergedRecord.grant?.env).toContain("OPENAI_API_KEY");
    expect(mergedRecord.grant?.env).toContain("OPENROUTER_API_KEY");
    expect(mergedRecord.grant?.env).toContain("ANTHROPIC_API_KEY");
  });

  test("clean scratch-sandbox cache build withholds env-set refs and broker grants during setup, restores with full env/grants before startup, and cache hit matches", async () => {
    await writeConfig({
      setups: {
        cached: {
          setup: [
            'printf "plain=%s ref=%s grant=%s\\n" "$PLAIN_VAR" "${SECRET_REF:-}" "${OPENROUTER_API_KEY:-}" > setup-env.txt',
          ],
          startup: [
            'printf "plain=%s ref=%s grant=%s\\n" "$PLAIN_VAR" "${SECRET_REF:-}" "${OPENROUTER_API_KEY:-}" > startup-env.txt',
          ],
          cache: true,
        },
      },
      env: {
        staging: {
          values: {
            PLAIN_VAR: { kind: "plain", value: "hello" },
            SECRET_REF: { kind: "ref", ref: "env:STAGING_SECRET" },
          },
          grants: [{ integration: "openrouter" }],
        },
      },
    });

    // Cache MISS: scratch sandbox runs setup with ONLY plain values, captures, destroys scratch,
    // restores user sandbox with full ref + grant, then runs startup!
    const miss = await cli(
      [
        "create",
        "--name",
        "box-miss",
        "--prepared",
        "fake-starter",
        "--setup",
        "cached",
        "--env-set",
        "staging",
        "--json",
      ],
      { STAGING_SECRET: "vault-secret-value" },
    );

    expect(miss.code, miss.stdout).toBe(0);
    expect(miss.stderr).toContain("clean scratch sandbox");
    expect((await readSandboxFile("box-miss", "setup-env.txt")).trim()).toBe(
      "plain=hello ref= grant=",
    );
    expect((await readSandboxFile("box-miss", "startup-env.txt")).trim()).toBe(
      `plain=hello ref=vault-secret-value grant=bsg_${"1".repeat(64)}`,
    );

    // Cache HIT: restores directly from the clean snapshot with full ref + fresh grant and runs startup!
    const hit = await cli(
      [
        "create",
        "--name",
        "box-hit",
        "--prepared",
        "fake-starter",
        "--setup",
        "cached",
        "--env-set",
        "staging",
        "--json",
      ],
      { STAGING_SECRET: "vault-secret-value" },
    );

    expect(hit.code, hit.stdout).toBe(0);
    expect(envelope(hit).data.setup.cache.status).toBe("hit");
    expect((await readSandboxFile("box-hit", "startup-env.txt")).trim()).toBe(
      `plain=hello ref=vault-secret-value grant=bsg_${"2".repeat(64)}`,
    );

    const clash = await cli(
      [
        "create",
        "--name",
        "box-clash",
        "--prepared",
        "fake-starter",
        "--setup",
        "cached",
        "--refresh-cache",
        "--env-set",
        "staging",
        "--env",
        "OPENROUTER_API_KEY=clash",
        "--json",
      ],
      { STAGING_SECRET: "vault-secret-value" },
    );

    expect(clash.code).toBe(2);
    expect(envelope(clash).error.message).toContain("OPENROUTER_API_KEY");
    await expect(readFile(join(stateDir, "sandboxes", "box-clash.json"), "utf8")).rejects.toThrow();
  });

  test("cache.secrets = allow injects refs and grants directly during build with a warning, and planCache rejects keychain:// in setup.env", async () => {
    await writeConfig({
      setups: {
        allowed: {
          setup: [
            'printf "ref=%s grant=%s\\n" "${SECRET_REF:-}" "${OPENROUTER_API_KEY:-}" > setup-env.txt',
          ],
          cache: { secrets: "allow" },
        },
        badkc: {
          env: { TOKEN: "keychain://beachside/app.token.1" },
          setup: ["echo hi"],
          cache: true,
        },
      },
      env: {
        staging: {
          values: {
            SECRET_REF: { kind: "ref", ref: "env:STAGING_SECRET" },
          },
          grants: [{ integration: "openrouter" }],
        },
      },
    });

    // planCache rejects keychain:// in setup.env when cache.secrets !== "allow".
    const rejected = await cli([
      "create",
      "--name",
      "kc-fail",
      "--prepared",
      "fake-starter",
      "--setup",
      "badkc",
      "--json",
    ]);

    expect(rejected.code).toBe(2);
    expect(envelope(rejected).error.message).toContain("keychain");

    // cache.secrets = "allow" injects secrets & grants directly into the build sandbox with warning.
    const allowed = await cli(
      [
        "create",
        "--name",
        "allow-box",
        "--prepared",
        "fake-starter",
        "--setup",
        "allowed",
        "--env-set",
        "staging",
        "--json",
      ],
      { STAGING_SECRET: "vault-secret-value" },
    );

    expect(allowed.code, allowed.stdout).toBe(0);
    expect(allowed.stderr).toContain('cache.secrets = "allow"');
    expect((await readSandboxFile("allow-box", "setup-env.txt")).trim()).toBe(
      `ref=vault-secret-value grant=bsg_${"1".repeat(64)}`,
    );
  });
});
