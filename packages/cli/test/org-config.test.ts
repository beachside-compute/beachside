import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Json } from "@beachside/adapter";
import { startFakeProviderServer } from "@beachside-internal/provider-fake/server";
import { z } from "zod";
import {
  MAX_ORG_CONFIG_BYTES,
  OrgConfigKind,
  OrgEnvSetSchema,
  OrgProfileSchema,
  OrgSettingsSchema,
  OrgSetupSchema,
  orgConfigCachePath,
  type OrgConfigBundle,
} from "../src/org-config";
import { SandboxConfigRecord, SandboxRecord } from "../src/store";
import golden from "./fixtures/org-config.golden.json";

const fixture = join(import.meta.dir, "fake-adapter.ts");
const mainEntry = join(import.meta.dir, "../src/main.ts");

type CloudMock = {
  url: string;
  orgId: string;
  bundle: OrgConfigBundle;
  state: Map<string, { id: string; record: unknown; version: string }>;
  gets: number;
  puts: Array<{ path: string; ifMatch: string | undefined; body: unknown }>;
  failWith?: number | "close";
  close: () => Promise<void>;
};

const PutPayload = z.object({ body: z.json(), note: z.string().optional() });
const StatePutPayload = z.object({ record: z.json() });
const ServerAddress = z.object({ port: z.number() });

async function startCloudMock(initial: Partial<OrgConfigBundle> = {}): Promise<CloudMock> {
  const orgId = "org_test0000000000000001";
  let stateSeq = 0;

  const mock: CloudMock = {
    url: "",
    orgId,
    bundle: {
      orgId,
      profiles: initial.profiles ?? {},
      setups: initial.setups ?? {},
      env: initial.env ?? {},
      settings: initial.settings ?? {
        version: 0,
        body: { defaultProfile: null, maxSandboxes: null },
        note: null,
        createdBy: null,
        createdAt: null,
      },
    },
    state: new Map(),
    gets: 0,
    puts: [],
    close: async () => undefined,
  };

  const readJson = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];

    for await (const chunk of req) chunks.push(Buffer.from(chunk));

    return chunks.length
      ? z.json().parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
      : undefined;
  };

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (mock.failWith === "close") {
      req.socket.destroy();

      return;
    }

    if (mock.failWith !== undefined) {
      res.writeHead(mock.failWith, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "unavailable", message: "simulated outage" } }));

      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === `/api/orgs/${orgId}/config`) {
      mock.gets += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(mock.bundle));

      return;
    }

    const putMatch = new RegExp(`^/api/orgs/${orgId}/config/(profile|setup|env)/([^/]+)$`).exec(
      url.pathname,
    );

    if (req.method === "PUT" && putMatch) {
      const kind = OrgConfigKind.parse(putMatch[1]);
      const name = decodeURIComponent(putMatch[2]!);
      const ifMatch = z.string().safeParse(req.headers["if-match"]).data;
      const payload = PutPayload.parse(await readJson(req));

      mock.puts.push({
        path: url.pathname,
        ifMatch,
        body: payload,
      });

      let current = 0;

      if (kind === "profile") current = mock.bundle.profiles[name]?.version ?? 0;
      else if (kind === "setup") current = mock.bundle.setups[name]?.version ?? 0;
      else current = mock.bundle.env[name]?.version ?? 0;

      if (Number(ifMatch) !== current) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { code: "conflict", message: "stale version" },
            currentVersion: current,
          }),
        );

        return;
      }

      const nextVersion = current + 1;

      const meta = {
        version: nextVersion,
        note: payload.note ?? null,
        createdBy: { id: "user_1", name: "Dev" },
        createdAt: new Date().toISOString(),
      };

      if (kind === "profile")
        mock.bundle.profiles[name] = { ...meta, body: OrgProfileSchema.parse(payload.body) };
      else if (kind === "setup")
        mock.bundle.setups[name] = { ...meta, body: OrgSetupSchema.parse(payload.body) };
      else mock.bundle.env[name] = { ...meta, body: OrgEnvSetSchema.parse(payload.body) };

      res.writeHead(current === 0 ? 201 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: nextVersion }));

      return;
    }

    if (req.method === "POST" && url.pathname === `/api/orgs/${orgId}/state/sandbox/seen`) {
      res.writeHead(204);
      res.end();

      return;
    }

    const listStateMatch = new RegExp(`^/api/orgs/${orgId}/state/(sandbox|image|snapshot)$`).exec(
      url.pathname,
    );

    if (req.method === "GET" && listStateMatch) {
      const kind = listStateMatch[1]!;
      const prefix = `${kind}/`;

      const refs = [...mock.state.keys()]
        .flatMap((k) => (k.startsWith(prefix) ? [k.slice(prefix.length)] : []))
        .sort();

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ refs }));

      return;
    }

    const itemStateMatch = new RegExp(
      `^/api/orgs/${orgId}/state/(sandbox|image|snapshot)/([^/]+)$`,
    ).exec(url.pathname);

    if (itemStateMatch) {
      const kind = itemStateMatch[1]!;
      const ref = decodeURIComponent(itemStateMatch[2]!);
      const key = `${kind}/${ref}`;
      const existing = mock.state.get(key);

      if (req.method === "GET") {
        if (!existing) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));

          return;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(existing));

        return;
      }

      if (req.method === "PUT") {
        const payload = StatePutPayload.parse(await readJson(req));
        const version = String(Number(existing?.version ?? "0") + 1);
        const prefix = { sandbox: "sbx_", image: "img_", snapshot: "snp_" }[kind] ?? "snp_";
        const id = existing?.id ?? `${prefix}${String(++stateSeq).padStart(20, "0")}`;
        const row = { id, record: payload.record, version };

        mock.state.set(key, row);
        res.writeHead(existing ? 200 : 201, { "content-type": "application/json" });
        res.end(JSON.stringify(row));

        return;
      }

      if (req.method === "DELETE") {
        mock.state.delete(key);
        res.writeHead(204);
        res.end();

        return;
      }
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
  });

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = ServerAddress.parse(server.address());

  mock.url = `http://127.0.0.1:${port}`;
  mock.close = () => new Promise((done) => server.close(() => done()));

  return mock;
}

describe("org-config golden fixtures (shared with Cloud)", () => {
  test("accepts and rejects every fixture identically to Cloud", () => {
    for (const entry of golden.valid.profiles)
      expect(OrgProfileSchema.safeParse(entry.value).success, `valid profile ${entry.name}`).toBe(
        true,
      );

    for (const entry of golden.invalid.profiles)
      expect(OrgProfileSchema.safeParse(entry.value).success, `invalid profile ${entry.name}`).toBe(
        false,
      );

    for (const entry of golden.valid.setups)
      expect(OrgSetupSchema.safeParse(entry.value).success, `valid setup ${entry.name}`).toBe(true);

    for (const entry of golden.invalid.setups)
      expect(OrgSetupSchema.safeParse(entry.value).success, `invalid setup ${entry.name}`).toBe(
        false,
      );

    for (const entry of golden.valid.env)
      expect(OrgEnvSetSchema.safeParse(entry.value).success, `valid env ${entry.name}`).toBe(true);

    for (const entry of golden.invalid.env)
      expect(OrgEnvSetSchema.safeParse(entry.value).success, `invalid env ${entry.name}`).toBe(
        false,
      );

    for (const entry of golden.valid.settings)
      expect(OrgSettingsSchema.safeParse(entry.value).success, `valid settings ${entry.name}`).toBe(
        true,
      );

    for (const entry of golden.invalid.settings)
      expect(
        OrgSettingsSchema.safeParse(entry.value).success,
        `invalid settings ${entry.name}`,
      ).toBe(false);

    for (const entry of golden.valid.sandboxConfig)
      expect(
        SandboxConfigRecord.safeParse(entry.value).success,
        `valid sandboxConfig ${entry.name}`,
      ).toBe(true);

    for (const entry of golden.invalid.sandboxConfig)
      expect(
        SandboxConfigRecord.safeParse(entry.value).success,
        `invalid sandboxConfig ${entry.name}`,
      ).toBe(false);

    const oversized = { setup: Array.from({ length: 10 }, () => ({ script: "x".repeat(8000) })) };

    expect(new TextEncoder().encode(JSON.stringify(oversized)).length).toBeGreaterThan(
      MAX_ORG_CONFIG_BYTES,
    );
    expect(OrgSetupSchema.safeParse(oversized).success).toBe(false);
  });
});

describe("org config resolution, offline cache, personal credentials, pinning, and push/pull", () => {
  const fakeToken = "org-config-fake-token";
  let fakeRoot: string;
  let fakeServer: Awaited<ReturnType<typeof startFakeProviderServer>>;
  let dir: string;
  let home: string;
  let cloud: CloudMock;

  beforeAll(async () => {
    fakeRoot = await mkdtemp(join(tmpdir(), "beachside-org-config-fake-"));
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

  const entryMeta = (version: number) => ({
    version,
    note: null,
    createdBy: { id: "user_1", name: "Riley Chen" },
    createdAt: "2026-12-04T15:00:00.000Z",
  });

  beforeEach(async () => {
    await fetch(new URL("/_test/reset", fakeServer.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${fakeToken}`, "Content-Type": "application/json" },
      body: "{}",
    });
    dir = await mkdtemp(join(tmpdir(), "beachside-org-config-"));
    home = join(dir, "home");
    await mkdir(home, { recursive: true });
    await mkdir(join(dir, ".git"), { recursive: true });

    cloud = await startCloudMock({
      profiles: {
        "org-box": {
          ...entryMeta(3),
          body: {
            provider: "boxd",
            config: { region: "us-east" },
            setup: ["org-base"],
            envSets: ["staging"],
          },
        },
        "org-fake": {
          ...entryMeta(2),
          body: {
            module: "fake-org-adapter",
            export: "localShell",
            setup: ["org-base"],
            envSets: ["plain-env"],
          },
        },
        "org-guarded": {
          ...entryMeta(1),
          body: {
            module: "fake-org-adapter",
            export: "guarded",
          },
        },
      },
      setups: {
        "org-base": {
          ...entryMeta(4),
          body: {
            setup: ["echo org-base >> log"],
          },
        },
        "org-extra": {
          ...entryMeta(2),
          body: {
            extends: ["org-base"],
            setup: ["echo org-extra >> log"],
          },
        },
      },
      env: {
        "plain-env": {
          ...entryMeta(5),
          body: {
            description: "Plain defaults",
            values: {
              APP_ENV: { kind: "plain", value: "staging" },
            },
          },
        },
        staging: {
          ...entryMeta(5),
          body: {
            description: "Staging defaults",
            values: {
              APP_ENV: { kind: "plain", value: "staging" },
              API_SECRET: { kind: "ref", ref: "env:STAGING_API_SECRET" },
            },
            grants: [{ integration: "openrouter" }],
          },
        },
      },
      settings: {
        version: 1,
        body: { defaultProfile: "org-box", maxSandboxes: 2 },
        note: null,
        createdBy: { id: "user_1", name: "Riley Chen" },
        createdAt: "2026-12-04T15:00:00.000Z",
      },
    });
  });

  afterEach(async () => {
    await cloud.close();
    await rm(dir, { recursive: true, force: true });
  });

  const configPath = () => join(dir, "beachside.json");

  async function writeConfig(extra: Record<string, Json> = {}) {
    await writeFile(
      configPath(),
      JSON.stringify(
        {
          cloud: {
            url: cloud.url,
            token: "test-session-token",
            org: cloud.orgId,
          },
          ...extra,
        },
        null,
        2,
      ),
    );
  }

  async function cli(args: string[], extraEnv: Record<string, string | undefined> = {}) {
    const childEnv: Record<string, string> = {};

    Object.assign(childEnv, {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_CACHE_HOME: join(home, ".cache"),
      BEACHSIDE_CLOUD_URL: cloud.url,
      BEACHSIDE_FAKE_URL: fakeServer.url.origin,
      BEACHSIDE_FAKE_TOKEN: fakeToken,
      BEACHSIDE_FAKE_HOMES: join(fakeRoot, "homes"),
      BEACHSIDE_FAKE_DIR: home,
      BEACHSIDE_FAKE_HOME: home,
    });

    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined) childEnv[k] = v;
    }

    const proc = Bun.spawn(["bun", mainEntry, "--config", configPath(), ...args], {
        cwd: dir,
        env: childEnv,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    return { code, stdout, stderr };
  }

  const envelope = (result: { stdout: string }) => JSON.parse(result.stdout);

  test("fetches org config once, caches for 5 minutes, and supports config pull + non-expiring --offline", async () => {
    await writeConfig();

    // First command fetches from Cloud.
    const first = await cli(["profile", "ls", "--json"]);

    expect(first.code).toBe(0);
    expect(cloud.gets).toBe(1);
    expect(
      envelope(first).data.profiles.find((p: { name: string }) => p.name === "org-box"),
    ).toMatchObject({
      source: "org",
      version: 3,
      default: true,
    });

    // Second command within 5 minutes uses cache (no new HTTP request).
    const second = await cli(["env", "ls", "--json"]);

    expect(second.code).toBe(0);
    expect(cloud.gets).toBe(1);
    expect(envelope(second).data.envSets).toEqual([
      expect.objectContaining({
        name: "plain-env",
        source: "org",
        version: 5,
        variables: 1,
        grants: [],
      }),
      expect.objectContaining({
        name: "staging",
        source: "org",
        version: 5,
        variables: 2,
        grants: ["openrouter"],
      }),
    ]);

    // `--offline` fails for org-only profile before `beachside config pull` has been run.
    const noPull = await cli(["profile", "show", "org-box", "--offline", "--json"]);

    expect(noPull.code).toBe(1);
    expect(envelope(noPull).error.message).toContain("beachside config pull");

    // `beachside config pull` writes `pulledAt` to the read-only cache without modifying beachside.json.
    const beforeConfig = await readFile(configPath(), "utf8");
    const pulled = await cli(["config", "pull", "--json"]);

    expect(pulled.code).toBe(0);
    expect(cloud.gets).toBe(2);
    expect(await readFile(configPath(), "utf8")).toBe(beforeConfig);

    // A later online refresh updates the cached bundle while preserving `pulledAt`.
    const cacheFile = orgConfigCachePath(
      { HOME: home, XDG_CACHE_HOME: join(home, ".cache") },
      cloud.orgId,
    );

    const beforeRefresh = JSON.parse(await readFile(cacheFile, "utf8"));
    const oneHourAgo = new Date(Date.now() - 3_600_000).toISOString();

    beforeRefresh.fetchedAt = oneHourAgo;
    await writeFile(cacheFile, JSON.stringify(beforeRefresh, null, 2));
    cloud.bundle.profiles["org-box"] = {
      ...cloud.bundle.profiles["org-box"]!,
      version: 4,
    };

    const refreshed = await cli(["profile", "show", "org-box", "--json"]);

    expect(refreshed.code).toBe(0);
    expect(cloud.gets).toBe(3);
    expect(envelope(refreshed).data.version).toBe(4);

    // Age the cache to 10 days old and take Cloud offline.
    const cached = JSON.parse(await readFile(cacheFile, "utf8"));
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();

    cached.fetchedAt = tenDaysAgo;
    cached.pulledAt = tenDaysAgo;
    await writeFile(cacheFile, JSON.stringify(cached, null, 2));
    cloud.failWith = 503;

    // Online call with expired cache and unreachable Cloud fails with one-line reason for org-only profile...
    const expiredOnline = await cli(["profile", "show", "org-box", "--json"]);

    expect(expiredOnline.code).toBe(1);
    expect(envelope(expiredOnline).error.message).toContain("--offline");

    // ...while a purely local profile still resolves and runs!
    await writeConfig({
      profiles: { localonly: { module: fixture, export: "fake" } },
    });
    const localRuns = await cli(["profile", "show", "localonly", "--json"]);

    expect(localRuns.code).toBe(0);

    // With `--offline`, the 10-day-old `pulledAt` snapshot resolves the newer online-refreshed bundle (v4) with no expiry and no network!
    const offlineOk = await cli(["profile", "show", "org-box", "--offline", "--json"]);

    expect(offlineOk.code).toBe(0);
    expect(envelope(offlineOk).data).toMatchObject({
      name: "org-box",
      source: "org",
      version: 4,
    });
  });

  test("personal credential bindings via `beachside init --for` attach to org profile without shadowing it", async () => {
    await writeConfig();

    const bound = await cli(
      ["init", "--for", "org-box", "--api-key", "env:MY_BOXD_KEY", "--no-check", "--json"],
      { MY_BOXD_KEY: "boxd-secret" },
    );

    expect(bound.code).toBe(0);
    expect(envelope(bound).data).toMatchObject({
      profile: "org-box",
      orgVersion: 3,
      binding: true,
      credentials: { apiKey: "env:MY_BOXD_KEY" },
    });

    // Local beachside.json has `profileCredentials["org-box"]` and NO `profiles["org-box"]` shadow.
    const saved = JSON.parse(await readFile(configPath(), "utf8"));

    expect(saved.profiles?.["org-box"]).toBeUndefined();
    expect(saved.profileCredentials["org-box"]).toEqual({ apiKey: "env:MY_BOXD_KEY" });

    // `profile ls` labels it `org v3 (local creds)`.
    const listed = await cli(["profile", "ls"]);

    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("org v3 (local creds)");
  });

  test("layered resolution, shadow notices, `min(org, local)` maxSandboxes, and SandboxRecord.config version pinning", async () => {
    // Wire `fake-org-adapter` into project node_modules so the org profile loads our fake adapter.
    const adapterDir = join(dir, "node_modules", "fake-org-adapter");

    await mkdir(adapterDir, { recursive: true });
    await writeFile(
      join(adapterDir, "package.json"),
      JSON.stringify({ name: "fake-org-adapter", type: "module", main: "index.ts" }),
    );
    await writeFile(
      join(adapterDir, "index.ts"),
      `export { fake, guarded, localShell } from ${JSON.stringify(fixture)};\n`,
    );

    await writeConfig({
      adapters: { searchProject: true },
      projectSetups: true,
      // Personal credential binding supplies the token for org profile `org-guarded` without shadowing it!
      profileCredentials: {
        "org-guarded": { token: "env:PERSONAL_FAKE_TOKEN" },
      },
      // Local limit is 5, org limit is 2 -> effective limit is min(2, 5) = 2.
      limits: { maxSandboxes: 5 },
      setups: {
        "local-step": { setup: ["echo local-step >> log"] },
      },
    });

    await mkdir(join(dir, ".beachside"), { recursive: true });
    await writeFile(
      join(dir, ".beachside", "setup.json"),
      JSON.stringify({
        setups: {
          "org-extra": { extends: ["org-base"], setup: ["echo project-override >> log"] },
        },
      }),
    );

    // Create sandbox #1 using org profile `org-fake` (v2) + personal credential binding, org setup `org-base` (v4), project-shadowed `org-extra`, and local `local-step`.
    const c1 = await cli(
      [
        "create",
        "--name",
        "box-1",
        "--profile",
        "org-fake",
        "--prepared",
        "fake-starter",
        "--setup",
        "org-extra,local-step",
        "--json",
      ],
      { PERSONAL_FAKE_TOKEN: fakeToken },
    );

    expect(c1.code, c1.stdout).toBe(0);
    // One-line shadow notice printed once for project overriding org setup.
    expect(c1.stderr).toContain("overrides org setup org-extra (v2)");

    // Inspect stored SandboxRecord: config versions are pinned accurately!
    const rawRecord = cloud.state.get("sandbox/box-1")?.record;
    const record = SandboxRecord.parse(rawRecord);

    expect(record.config).toEqual({
      profile: { name: "org-fake", source: "org", version: 2 },
      setups: [
        { name: "org-base", source: "org", version: 4 },
        { name: "org-extra", source: "project" },
        { name: "local-step", source: "local" },
      ],
      envSets: [{ name: "plain-env", source: "org", version: 5 }],
    });

    // When local maxSandboxes (1) is lower than org (2), min(org, local) = 1 blocks box-2.
    await writeConfig({
      adapters: { searchProject: true },
      projectSetups: true,
      profileCredentials: {
        "org-guarded": { token: "env:PERSONAL_FAKE_TOKEN" },
      },
      limits: { maxSandboxes: 1 },
      setups: {
        "local-step": { setup: ["echo local-step >> log"] },
      },
    });

    const blockedByLocal = await cli(
      [
        "create",
        "--name",
        "box-2",
        "--profile",
        "org-guarded",
        "--prepared",
        "fake-starter",
        "--no-default-setup",
        "--json",
      ],
      { PERSONAL_FAKE_TOKEN: fakeToken },
    );

    expect(blockedByLocal.code).toBe(4);
    expect(envelope(blockedByLocal).error.code).toBe("LIMIT_REACHED");

    // Raise local limit back to 5 -> effective limit is min(org 2, local 5) = 2, so box-2 succeeds.
    await writeConfig({
      adapters: { searchProject: true },
      projectSetups: true,
      profileCredentials: {
        "org-guarded": { token: "env:PERSONAL_FAKE_TOKEN" },
      },
      limits: { maxSandboxes: 5 },
      setups: {
        "local-step": { setup: ["echo local-step >> log"] },
      },
    });

    // Create sandbox #2 using org profile `org-guarded` + personal credential binding (`profileCredentials`) -> succeeds (count = 2 = min(org 2, local 5)).
    const c2 = await cli(
      [
        "create",
        "--name",
        "box-2",
        "--profile",
        "org-guarded",
        "--prepared",
        "fake-starter",
        "--no-default-setup",
        "--json",
      ],
      { PERSONAL_FAKE_TOKEN: fakeToken },
    );

    expect(c2.code, c2.stdout).toBe(0);

    const box2Record = SandboxRecord.parse(cloud.state.get("sandbox/box-2")?.record);

    expect(box2Record.config).toEqual({
      profile: { name: "org-guarded", source: "org", version: 1 },
    });

    // Create sandbox #3 -> blocked by min(org 2, local 5) = 2!
    const c3 = await cli(
      [
        "create",
        "--name",
        "box-3",
        "--profile",
        "org-fake",
        "--prepared",
        "fake-starter",
        "--no-default-setup",
        "--json",
      ],
      { PERSONAL_FAKE_TOKEN: fakeToken },
    );

    expect(c3.code).toBe(4);
    expect(envelope(c3).error.code).toBe("LIMIT_REACHED");
  });

  test("profile|setup|env fork copies org documents into local beachside.json", async () => {
    await writeConfig();

    expect((await cli(["profile", "fork", "org-box", "--json"])).code).toBe(0);
    expect((await cli(["setup", "fork", "org-base", "--json"])).code).toBe(0);
    expect((await cli(["env", "fork", "staging", "--json"])).code).toBe(0);

    // Forking again without --force is refused.
    expect((await cli(["profile", "fork", "org-box", "--json"])).code).toBe(2);
    expect((await cli(["profile", "fork", "org-box", "--force", "--json"])).code).toBe(0);

    const saved = JSON.parse(await readFile(configPath(), "utf8"));

    expect(saved.profiles["org-box"]).toEqual(cloud.bundle.profiles["org-box"]!.body);
    expect(saved.setups["org-base"]).toEqual(cloud.bundle.setups["org-base"]!.body);
    expect(saved.env.staging).toEqual(cloud.bundle.env.staging!.body);

    // `profile ls` and `setup ls` and `env ls` now label the local shadows as overriding org.
    expect((await cli(["profile", "ls"])).stdout).toContain("local (overrides org)");
    expect((await cli(["setup", "ls"])).stdout).toContain("local (overrides org)");
    expect((await cli(["env", "ls"])).stdout).toContain("local (overrides org)");
  });

  test("config push refuses literal/keychain credentials, requires --inline-files for file steps, and supports --drop-local", async () => {
    await writeFile(join(dir, "install.sh"), "#!/usr/bin/env bash\necho installed\n");

    // Literal credential is refused.
    await writeConfig({
      profiles: { bad: { provider: "boxd", credentials: { apiKey: "sk-plain" } } },
    });
    const lit = await cli(["config", "push", "profile/bad", "--json"]);

    expect(lit.code).toBe(2);
    expect(envelope(lit).error.message).toContain("literal credential");

    // keychain:// reference is refused.
    await writeConfig({
      profiles: {
        badkc: {
          provider: "boxd",
          credentials: { apiKey: "keychain://beachside/boxd.apiKey.123" },
        },
      },
    });
    const kc = await cli(["config", "push", "profile/badkc", "--json"]);

    expect(kc.code).toBe(2);
    expect(envelope(kc).error.message).toContain("keychain://");

    // Setup with `file:` step is refused unless `--inline-files` is passed.
    await writeConfig({
      profiles: {
        team: { provider: "boxd", config: { region: "eu-west" }, setup: ["tools"] },
      },
      setups: {
        tools: { setup: [{ file: "./install.sh", name: "install" }] },
      },
      env: {
        dev: { values: { LOG_LEVEL: { kind: "plain", value: "debug" } } },
      },
    });

    const noInline = await cli(["config", "push", "setup/tools", "--json"]);

    expect(noInline.code).toBe(2);
    expect(envelope(noInline).error.hint).toContain("--inline-files");

    // Dry-run prints what would change without uploading.
    const dry = await cli(["config", "push", "--inline-files", "--dry-run", "--json"]);

    expect(dry.code).toBe(0);
    expect(cloud.puts).toHaveLength(0);
    expect(envelope(dry).data.items).toHaveLength(3);

    // Real push with `--inline-files --drop-local --note` uploads inlined script and cleans local shadows.
    const pushed = await cli([
      "config",
      "push",
      "--inline-files",
      "--drop-local",
      "--note",
      "share team config",
      "--json",
    ]);

    expect(pushed.code).toBe(0);
    expect(cloud.puts).toHaveLength(3);
    const setupPut = cloud.puts.find((p) => p.path.endsWith("/setup/tools"));

    expect(setupPut?.body).toEqual({
      body: {
        setup: [{ name: "install", script: "#!/usr/bin/env bash\necho installed\n" }],
      },
      note: "share team config",
    });

    const afterDrop = JSON.parse(await readFile(configPath(), "utf8"));

    expect(afterDrop.profiles).toEqual({});
    expect(afterDrop.setups).toEqual({});
    expect(afterDrop.env).toEqual({});
  });
});
