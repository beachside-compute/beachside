import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProviderServer } from "@beachside-internal/provider-fake/server";
import { z } from "zod";
import { OrgSetupSchema } from "../src/org-config";

const fixture = join(import.meta.dir, "fake-adapter.ts");
const mainEntry = join(import.meta.dir, "..", "src", "main.ts");

const PutStateBody = z.object({ record: z.json() });

type StoredRow = { id: string; record: unknown; version: string };

describe("Slice 5: org setup cache portability (git root) and best-effort hit touch", () => {
  const fakeToken = "slice5-fake-token";
  const orgId = "org_slice500000000000001";
  let fakeRoot: string;
  let fakeServer: Awaited<ReturnType<typeof startFakeProviderServer>>;
  let cloud: ReturnType<typeof Bun.serve>;
  let dir: string;
  let home: string;
  let active: Map<string, StoredRow>;
  let useCalls: string[];
  let useStatus: number;
  let seq: number;
  let orgSetupCacheFiles: string[];

  beforeAll(async () => {
    fakeRoot = await mkdtemp(join(tmpdir(), "beachside-slice5-fake-"));
    fakeServer = await startFakeProviderServer({
      hostname: "127.0.0.1",
      port: 0,
      statePath: join(fakeRoot, "fake.json"),
      token: fakeToken,
      testMode: true,
    });

    active = new Map();
    useCalls = [];
    useStatus = 204;
    seq = 0;
    orgSetupCacheFiles = ["package.json", "bun.lock"];

    cloud = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const { pathname } = url;

        if (pathname === `/api/orgs/${orgId}/config` && request.method === "GET") {
          return Response.json({
            orgId,
            profiles: {
              "org-dev": {
                version: 1,
                note: null,
                createdBy: { id: "user_1", name: "Riley Chen" },
                createdAt: "2026-12-04T15:00:00.000Z",
                body: {
                  module: "fake-org-adapter",
                  export: "localShell",
                  setup: ["repo-cached"],
                },
              },
            },
            setups: {
              "repo-cached": {
                version: 1,
                note: null,
                createdBy: { id: "user_1", name: "Riley Chen" },
                createdAt: "2026-12-04T15:00:00.000Z",
                body: {
                  setup: ["echo setup-ran >> log"],
                  startup: ["echo startup-ran >> log"],
                  cache: {
                    maxAge: "7d",
                    files: orgSetupCacheFiles,
                  },
                },
              },
            },
            env: {},
            settings: {
              version: 1,
              body: { defaultProfile: "org-dev", maxSandboxes: null },
              note: null,
              createdBy: { id: "user_1", name: "Riley Chen" },
              createdAt: "2026-12-04T15:00:00.000Z",
            },
          });
        }

        if (pathname === `/api/orgs/${orgId}/state/sandbox/seen` && request.method === "POST")
          return new Response(null, { status: 204 });

        const useMatch = /^\/api\/orgs\/[^/]+\/state\/snapshot\/([^/]+)\/use$/.exec(pathname);

        if (useMatch && request.method === "POST") {
          useCalls.push(decodeURIComponent(useMatch[1]!));

          return new Response(null, { status: useStatus });
        }

        const listMatch = /^\/api\/orgs\/[^/]+\/state\/(sandbox|image|snapshot)$/.exec(pathname);

        if (listMatch && request.method === "GET") {
          const kind = listMatch[1]!;

          const refs = [...active.keys()]
            .flatMap((key) => (key.startsWith(`${kind}/`) ? [key.slice(kind.length + 1)] : []))
            .sort();

          return Response.json({ refs });
        }

        const itemMatch = /^\/api\/orgs\/[^/]+\/state\/(sandbox|image|snapshot)\/([^/]+)$/.exec(
          pathname,
        );

        if (!itemMatch) return Response.json({ error: { code: "not_found" } }, { status: 404 });

        const [, kind, encodedRef] = itemMatch;
        const ref = decodeURIComponent(encodedRef!);
        const key = `${kind}/${ref}`;
        const existing = active.get(key);

        if (request.method === "GET") {
          if (!existing) return Response.json({ error: { code: "not_found" } }, { status: 404 });

          return Response.json(existing);
        }

        if (request.method === "DELETE") {
          active.delete(key);

          return new Response(null, { status: 204 });
        }

        if (request.method === "PUT") {
          const parsed = PutStateBody.parse(await request.json());
          const ifNoneMatch = request.headers.get("if-none-match");
          const ifMatch = request.headers.get("if-match");

          if (ifNoneMatch === "*" && existing)
            return Response.json({ error: { code: "conflict" } }, { status: 409 });

          if (ifMatch && existing && existing.version !== ifMatch)
            return Response.json({ error: { code: "conflict" } }, { status: 409 });

          seq += 1;

          const row: StoredRow = {
            id:
              existing?.id ??
              `${kind === "sandbox" ? "sbx" : "snp"}_${String(seq).padStart(26, "0")}`,
            record: parsed.record,
            version: `v${seq}`,
          };

          active.set(key, row);

          return Response.json(
            { id: row.id, version: row.version },
            { status: existing ? 200 : 201 },
          );
        }

        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      },
    });
  });

  afterAll(async () => {
    cloud.stop(true);
    await fakeServer.stop(true);
    await rm(fakeRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await fetch(new URL("/_test/reset", fakeServer.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${fakeToken}`, "Content-Type": "application/json" },
      body: "{}",
    });
    active.clear();
    useCalls = [];
    useStatus = 204;
    seq = 0;
    orgSetupCacheFiles = ["package.json", "bun.lock"];
    dir = await mkdtemp(join(tmpdir(), "beachside-slice5-"));
    home = join(dir, "home");
    await mkdir(home, { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const configPath = () => join(dir, "beachside.json");

  async function writeConfig() {
    // Write a config under a separate directory so `~/.config/beachside` is distinct from the repo.
    await writeFile(
      configPath(),
      JSON.stringify(
        {
          adapters: { searchProject: true },
          cloud: {
            url: cloud.url.origin,
            token: "bst_test00000000000000000000000000000000",
            org: orgId,
          },
        },
        null,
        2,
      ),
    );
  }

  async function installFakeOrgModule(repoDir: string) {
    const modDir = join(repoDir, "node_modules", "fake-org-adapter");

    await mkdir(modDir, { recursive: true });
    await writeFile(
      join(modDir, "package.json"),
      JSON.stringify({ name: "fake-org-adapter", type: "module", main: "index.ts" }),
    );
    await writeFile(
      join(modDir, "index.ts"),
      `export { localShell } from ${JSON.stringify(fixture)};\n`,
    );
  }

  async function cli(args: string[], cwd: string) {
    const childEnv: Record<string, string> = {};

    Object.assign(childEnv, {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_CACHE_HOME: join(home, ".cache"),
      BEACHSIDE_TELEMETRY: "0",
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      BEACHSIDE_FAKE_URL: fakeServer.url.origin,
      BEACHSIDE_FAKE_TOKEN: fakeToken,
      BEACHSIDE_FAKE_HOMES: join(fakeRoot, "homes"),
    });

    const proc = Bun.spawn(["bun", mainEntry, "--config", configPath(), ...args], {
      cwd,
      env: childEnv,
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    return { code, stdout, stderr };
  }

  const envelope = (result: { stdout: string }) => JSON.parse(result.stdout);

  test("resolves org setup cache.files from git repo root across nested subdirs and sends best-effort /use on Cloud cache hits", async () => {
    await writeConfig();
    await installFakeOrgModule(dir);

    const repoDir = join(dir, "repo");
    const nestedDir = join(repoDir, "apps", "web");

    await mkdir(join(repoDir, ".git"), { recursive: true });
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(repoDir, "package.json"), '{"name":"demo","version":"1.0.0"}\n');
    await writeFile(join(repoDir, "bun.lock"), "# lock v1\n");

    // 1. Create from repo root -> cache MISS, builds snapshot in Cloud state, zero /use touches.
    const miss = await cli(
      ["create", "--name", "root-box", "--prepared", "fake-starter", "--json"],
      repoDir,
    );

    expect(miss.code, miss.stdout).toBe(0);
    expect(envelope(miss).data.setup.cache.status).toBe("built");
    const builtKey: string = envelope(miss).data.setup.cache.key;
    const builtSnapshot: string = envelope(miss).data.setup.cache.snapshot;

    expect(useCalls).toEqual([]);

    // 2. Create from nested subdirectory `apps/web` (no package.json/bun.lock inside apps/web!)
    // -> resolves cache.files from git repo root, computes identical cache key, hits cache,
    // and fires POST /state/snapshot/:name/use!
    const hit = await cli(
      ["create", "--name", "nested-box", "--prepared", "fake-starter", "--json"],
      nestedDir,
    );

    expect(hit.code, hit.stdout).toBe(0);
    expect(envelope(hit).data.setup.cache.status).toBe("hit");
    expect(envelope(hit).data.setup.cache.key).toBe(builtKey);
    expect(useCalls).toEqual([builtSnapshot]);

    // 3. Even if Cloud returns 503 for /use, the cache hit create still succeeds cleanly!
    useStatus = 503;

    const hitDegraded = await cli(
      ["create", "--name", "degraded-box", "--prepared", "fake-starter", "--json"],
      nestedDir,
    );

    expect(hitDegraded.code, hitDegraded.stdout).toBe(0);
    expect(envelope(hitDegraded).data.setup.cache.status).toBe("hit");
    expect(useCalls).toEqual([builtSnapshot, builtSnapshot]);
  });

  test("falls back to cwd outside a git checkout and rejects traversal/absolute cache.files on org setups", async () => {
    await writeConfig();
    await installFakeOrgModule(dir);

    const outsideDir = join(dir, "no-git-dir");

    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "package.json"), '{"name":"outside"}\n');
    await writeFile(join(outsideDir, "bun.lock"), "# outside lock\n");

    // Works outside a git repo by falling back to cwd.
    const ok = await cli(
      ["create", "--name", "outside-box", "--prepared", "fake-starter", "--json"],
      outsideDir,
    );

    expect(ok.code, ok.stdout).toBe(0);
    expect(envelope(ok).data.setup.cache.status).toBe("built");

    // Org setup schema rejects traversal, absolute, and home-relative cache.files paths.
    for (const badFile of ["../escape.txt", "/etc/passwd", "~/secret.txt", "a\\b.txt"]) {
      const parsed = OrgSetupSchema.safeParse({
        setup: ["echo hi"],
        cache: { files: [badFile] },
      });

      expect(parsed.success).toBe(false);
    }

    // And a server response containing traversal in cache.files is rejected when loading org config.
    orgSetupCacheFiles = ["../escape.txt"];
    await rm(join(home, ".cache"), { recursive: true, force: true });

    const bad = await cli(
      [
        "create",
        "--name",
        "bad-path-box",
        "--profile",
        "org-dev",
        "--prepared",
        "fake-starter",
        "--json",
      ],
      outsideDir,
    );

    expect(bad.code).toBe(2);
    expect(envelope(bad).error.message).toContain("Unknown setup repo-cached");
  });
});
