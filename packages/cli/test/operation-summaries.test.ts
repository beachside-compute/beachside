import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProviderServer } from "@beachside-internal/provider-fake/server";
import type { OperationSummary } from "beachside/reporting";
import { z } from "zod";
import manifest from "../package.json" with { type: "json" };

const providerToken = "local-test-token-12345";
const orgToken = `bst_${"b".repeat(40)}`;
const main = join(import.meta.dir, "..", "src", "main.ts");
const fixture = join(import.meta.dir, "fake-adapter.ts");

let root: string;
let dir: string;
let provider: Awaited<ReturnType<typeof startFakeProviderServer>>;
let cloud: ReturnType<typeof Bun.serve>;

let operationPosts: Array<{ auth: string | null; operations: OperationSummary[] }> = [];
let operationsDelayMs = 0;
let stateWrites = 0;
const stateRecords = new Map<string, { id: string; record: unknown; version: string }>();
let stateVersion = 0;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "beachside-cli-ops-")));
  provider = await startFakeProviderServer({
    hostname: "127.0.0.1",
    port: 0,
    statePath: join(root, "fake.json"),
    token: providerToken,
    testMode: true,
  });

  cloud = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const auth = request.headers.get("authorization");
      const text = await request.text();
      const body: unknown = text ? JSON.parse(text) : null;

      if (auth !== `Bearer ${orgToken}`)
        return Response.json(
          { error: { code: "unauthenticated", message: "Sign in to continue." } },
          { status: 401 },
        );

      if (pathname === "/api/token")
        return Response.json({
          org: { id: "org_cli_ops", slug: "cli-ops-org", name: "CLI Ops Org" },
          role: "developer",
          name: "cli-test",
          traceDefault: false,
        });

      if (pathname === "/api/orgs/org_cli_ops/config")
        return Response.json({
          orgId: "org_cli_ops",
          profiles: {},
          setups: {},
          env: {},
          settings: {
            version: 1,
            body: { defaultProfile: null, maxSandboxes: null, trace: false },
            note: null,
            createdBy: null,
            createdAt: null,
          },
        });

      if (pathname === "/api/orgs/org_cli_ops/operations" && request.method === "POST") {
        if (operationsDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, operationsDelayMs));
        }

        // SAFETY: Stub receives the JSON payload posted by StateClient.postOperations.
        const parsed = body as { operations?: OperationSummary[] } | null;

        operationPosts.push({
          auth,
          operations: parsed?.operations ?? [],
        });

        return new Response(null, { status: 202 });
      }

      const stateMatch =
        /^\/api\/orgs\/org_cli_ops\/state\/(sandbox|image|snapshot)(?:\/([^/]+))?$/.exec(pathname);

      if (stateMatch) {
        const kind = stateMatch[1]!;
        const encodedRef = stateMatch[2];

        if (!encodedRef && request.method === "GET") {
          const prefix = `${kind}:`;

          return Response.json({
            refs: [...stateRecords.keys()].flatMap((key) =>
              key.startsWith(prefix) ? [key.slice(prefix.length)] : [],
            ),
          });
        }

        if (encodedRef) {
          const ref = decodeURIComponent(encodedRef);
          const key = `${kind}:${ref}`;

          if (request.method === "GET") {
            const entry = stateRecords.get(key);

            return entry
              ? Response.json(entry)
              : Response.json(
                  { error: { code: "not_found", message: "Not found." } },
                  { status: 404 },
                );
          }

          if (request.method === "PUT") {
            stateWrites++;
            const version = String(++stateVersion);

            const id = stateRecords.get(key)?.id ?? `sbx_${String(stateVersion).padStart(20, "0")}`;

            const parsed = z.object({ record: z.unknown() }).parse(body);
            stateRecords.set(key, { id, record: parsed.record, version });

            return Response.json({ id, version });
          }

          if (request.method === "DELETE") {
            stateRecords.delete(key);

            return new Response(null, { status: 204 });
          }
        }
      }

      return Response.json(
        { error: { code: "not_found", message: "Not found." } },
        { status: 404 },
      );
    },
  });
});

beforeEach(async () => {
  dir = await mkdtemp(join(root, "case-"));
  operationPosts = [];
  operationsDelayMs = 0;
  stateWrites = 0;
  stateRecords.clear();
});

afterAll(async () => {
  cloud?.stop(true);
  await provider?.stop();

  if (root) await rm(root, { recursive: true, force: true });
});

async function writeConfig(options?: {
  cloud?: { url: string; token: string; org: string; operations?: boolean };
}): Promise<string> {
  const path = join(dir, "beachside.json");
  await writeFile(
    path,
    JSON.stringify({
      default: "fake",
      profiles: {
        fake: {
          module: fixture,
          export: "localShell",
        },
      },
      ...(options?.cloud && { cloud: options.cloud }),
    }),
  );

  return path;
}

async function runCli(
  args: string[],
  configPath: string,
  envOverrides: Record<string, string | undefined> = {},
) {
  const baseEnv = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "xdg-config"),
    XDG_CACHE_HOME: join(dir, "xdg-cache"),
    BEACHSIDE_CONFIG: configPath,
    BEACHSIDE_CLOUD_URL: cloud.url.origin,
    BEACHSIDE_TOKEN: orgToken,
    BEACHSIDE_TRACES: "0",
    BEACHSIDE_FAKE_URL: String(provider.url),
    BEACHSIDE_FAKE_TOKEN: providerToken,
    BEACHSIDE_FAKE_HOMES: join(dir, "fake-homes"),
    BEACHSIDE_TELEMETRY: "0",
    BEACHSIDE_NO_UPDATE_NOTIFIER: "1",
  };

  const env = Object.fromEntries(
    Object.entries({ ...baseEnv, ...envOverrides }).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, value]],
    ),
  );

  const proc = Bun.spawn([process.execPath, main, ...args], {
    cwd: dir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { stdout, stderr, exitCode };
}

test("signed-in CLI reports operation summaries with cli client identity and flushes before exit", async () => {
  const configPath = await writeConfig();

  const created = await runCli(
    ["create", "--name", "ops-box", "--prepared", "fake-starter"],
    configPath,
  );

  expect(created.exitCode).toBe(0);

  const createOps = operationPosts.flatMap((p) => p.operations);
  const createSummary = createOps.find((op) => op.name === "beachside.sandbox.create");
  expect(createSummary).toBeDefined();
  expect(createSummary!.client).toEqual({ kind: "cli", version: manifest.version });
  expect(createSummary!.outcome).toBe("success");
  expect(createSummary!.sandbox).toMatch(/^sbx_[0-9a-zA-Z_-]{16,32}$/);
  expect(createSummary!.setupCache).toBe("none");

  operationPosts = [];
  const ran = await runCli(["exec", "ops-box", "--", "echo", "cli-secret-canary"], configPath);
  expect(ran.exitCode).toBe(0);

  const execOps = operationPosts.flatMap((p) => p.operations);
  const execSummary = execOps.find((op) => op.name === "beachside.exec");
  expect(execSummary).toBeDefined();
  expect(execSummary!.client).toEqual({ kind: "cli", version: manifest.version });
  expect(execSummary!.sandbox).toBe(createSummary!.sandbox);
  expect(execSummary!.setupCache).toBeUndefined();
  expect(JSON.stringify(execOps)).not.toContain("cli-secret-canary");

  operationPosts = [];
  const removed = await runCli(["rm", "ops-box"], configPath);
  expect(removed.exitCode).toBe(0);

  const rmOps = operationPosts.flatMap((p) => p.operations);
  const destroySummary = rmOps.find((op) => op.name === "beachside.sandbox.destroy");
  expect(destroySummary).toBeDefined();
  expect(destroySummary!.client).toEqual({ kind: "cli", version: manifest.version });
  expect(destroySummary!.sandbox).toBe(createSummary!.sandbox);
});

test("BEACHSIDE_CLOUD_OPERATIONS=0 disables CLI operation summaries while keeping Cloud state sync", async () => {
  const configPath = await writeConfig();

  const created = await runCli(
    ["create", "--name", "ops-off", "--prepared", "fake-starter"],
    configPath,
    {
      BEACHSIDE_CLOUD_OPERATIONS: "0",
    },
  );

  expect(created.exitCode).toBe(0);
  expect(stateWrites).toBeGreaterThan(0);
  expect(operationPosts).toHaveLength(0);

  const removed = await runCli(["rm", "ops-off"], configPath, {
    BEACHSIDE_CLOUD_OPERATIONS: "0",
  });

  expect(removed.exitCode).toBe(0);
  expect(operationPosts).toHaveLength(0);
});

test("cloud.operations: false in beachside.json disables CLI operation summaries while keeping Cloud state sync", async () => {
  const configPath = await writeConfig({
    cloud: {
      url: cloud.url.origin,
      token: orgToken,
      org: "org_cli_ops",
      operations: false,
    },
  });

  const created = await runCli(
    ["create", "--name", "ops-config-off", "--prepared", "fake-starter"],
    configPath,
    {
      BEACHSIDE_TOKEN: undefined,
    },
  );

  expect(created.exitCode).toBe(0);
  expect(stateWrites).toBeGreaterThan(0);
  expect(operationPosts).toHaveLength(0);

  const removed = await runCli(["rm", "ops-config-off"], configPath, {
    BEACHSIDE_TOKEN: undefined,
  });

  expect(removed.exitCode).toBe(0);
  expect(operationPosts).toHaveLength(0);
});

test("BEACHSIDE_CLOUD_OPERATIONS=0 overrides cloud.operations: true in beachside.json", async () => {
  const configPath = await writeConfig({
    cloud: {
      url: cloud.url.origin,
      token: orgToken,
      org: "org_cli_ops",
      operations: true,
    },
  });

  const created = await runCli(
    ["create", "--name", "ops-env-override", "--prepared", "fake-starter"],
    configPath,
    {
      BEACHSIDE_TOKEN: undefined,
      BEACHSIDE_CLOUD_OPERATIONS: "0",
    },
  );

  expect(created.exitCode).toBe(0);
  expect(stateWrites).toBeGreaterThan(0);
  expect(operationPosts).toHaveLength(0);
});

test("slow /operations endpoint does not hang CLI exit", async () => {
  const configPath = await writeConfig();
  operationsDelayMs = 4000;

  const started = performance.now();

  const created = await runCli(
    ["create", "--name", "ops-slow", "--prepared", "fake-starter"],
    configPath,
  );

  const elapsedMs = performance.now() - started;

  expect(created.exitCode).toBe(0);
  // Bounded flush timeout is 500ms, so total CLI runtime stays well below the 4s stall.
  expect(elapsedMs).toBeLessThan(2000);
});
