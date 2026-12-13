import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProviderServer } from "@beachside-internal/provider-fake/server";
import {
  DEFAULT_OTLP_ENDPOINT,
  disableTraceEnv,
  formatTraceStatus,
  resolveTracePolicy,
} from "beachside/reporting";
import { z } from "zod";
import { resolveTraceStatus, shouldTrace, withCliTrace } from "../src/trace";
import { Session } from "../src/session";
import { Output } from "../src/output";
import { defaultPushDir, scripts } from "../src/transfer";
import { runCli as runCliInProcess } from "./run-cli";

const providerToken = "local-test-token-12345";
const orgToken = `bst_${"a".repeat(40)}`;
const ingestToken = `bsi_${"z".repeat(40)}`;
const traceparentPattern = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;
const fixture = join(import.meta.dir, "fake-adapter.ts");

let root: string;
let dir: string;
let provider: Awaited<ReturnType<typeof startFakeProviderServer>>;
let cloud: ReturnType<typeof Bun.serve>;

const MintRequestBody = z.object({
  sandboxId: z.string().optional(),
  ttlSeconds: z.number().optional(),
});

type MintRequestBody = z.infer<typeof MintRequestBody>;

let mintStatus = 201;
let mintHandler: ((callIndex: number, body: MintRequestBody) => Response | null) | null = null;
let orgTraceDefault: boolean | null = null;
let mintCalls: { path: string; auth: string | null; body: unknown }[] = [];
let fleetCalls: string[] = [];
const stateRecords = new Map<string, { id: string; record: unknown; version: string }>();
let stateVersion = 0;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "beachside-cli-trace-")));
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

      if (pathname === "/api/me")
        return Response.json({
          user: { id: "user_trace", email: "trace@example.com", name: "Trace User" },
          orgs: [
            {
              id: "org_trace",
              slug: "trace-org",
              name: "Trace Org",
              personal: true,
              role: "owner",
              previousSlugs: [],
            },
          ],
        });

      if (pathname === "/api/token")
        return Response.json({
          org: { id: "org_trace", slug: "trace-org", name: "Trace Org" },
          role: "developer",
          name: "ci",
        });

      if (pathname === "/api/orgs/org_trace/config")
        return Response.json({
          orgId: "org_trace",
          profiles: {},
          setups: {},
          env: {},
          settings: {
            version: 1,
            body: { defaultProfile: null, maxSandboxes: null, trace: orgTraceDefault },
            note: null,
            createdBy: null,
            createdAt: null,
          },
        });

      if (pathname === "/api/orgs/org_trace/fleet") {
        fleetCalls.push(request.url);

        return Response.json({ sandboxes: [], total: 0, pageSize: 100, nextCursor: null });
      }

      if (pathname === "/api/orgs/org_trace/traces/tokens" && request.method === "POST") {
        mintCalls.push({ path: pathname, auth, body });

        if (mintHandler) {
          const custom = mintHandler(mintCalls.length, MintRequestBody.parse(body ?? {}));

          if (custom) return custom;
        }

        if (mintStatus >= 400)
          return Response.json(
            { error: { code: "forbidden", message: "Trace token mint refused." } },
            { status: mintStatus },
          );

        return Response.json(
          {
            id: `trc_${mintCalls.length}`,
            token: ingestToken,
            sandboxId: "sbx_trace",
            expiresAt: "2030-01-01T00:00:00.000Z",
          },
          { status: 201 },
        );
      }

      const stateMatch =
        /^\/api\/orgs\/org_trace\/state\/(sandbox|snapshot|image)(?:\/([^/]+))?$/.exec(pathname);

      if (stateMatch) {
        const [, kind, encodedRef] = stateMatch;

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
            const version = String(++stateVersion);
            const id = stateRecords.get(key)?.id ?? `sbx_${"0".repeat(19)}${stateVersion % 10}`;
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
  mintStatus = 201;
  mintHandler = null;
  orgTraceDefault = null;
  mintCalls = [];
  fleetCalls = [];
  stateRecords.clear();
});

afterAll(async () => {
  cloud?.stop(true);
  await provider?.stop();

  if (root) await rm(root, { recursive: true, force: true });
});

async function writeConfig(
  extra: {
    trace?: boolean;
    setups?: Record<string, { setup?: string[]; cache?: boolean }>;
  } = {},
  profileExtra: {
    trace?: boolean;
    config?: Record<string, string | { allow: string[] }>;
  } = {},
) {
  const path = join(dir, "beachside.json");
  await writeFile(
    path,
    JSON.stringify({
      default: "fake",
      profiles: {
        fake: {
          module: fixture,
          export: "localShell",
          ...profileExtra,
        },
      },
      ...extra,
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
    BEACHSIDE_TRACES_URL: DEFAULT_OTLP_ENDPOINT,
    BEACHSIDE_TOKEN: orgToken,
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

  const {
    stdout,
    stderr,
    code: exitCode,
  } = await runCliInProcess(args, {
    cwd: dir,
    env,
  });

  return { stdout, stderr, exitCode };
}

test("resolveTracePolicy enforces flag > env > profile > beachside.json > org default (default-on when signed in) > false", () => {
  // Signed-out defaults to false; signed-in with unset org default defaults to true; org false opts out.
  expect(resolveTracePolicy({}).enabled).toBe(false);
  expect(resolveTracePolicy({ signedIn: true, orgDefault: null }).enabled).toBe(true);
  expect(resolveTracePolicy({ signedIn: true, orgDefault: false }).enabled).toBe(false);
  expect(resolveTracePolicy({ signedIn: true, orgDefault: true }).enabled).toBe(true);
  expect(resolveTracePolicy({ signedIn: true, configTrace: false, orgDefault: true }).enabled).toBe(
    false,
  );
  expect(resolveTracePolicy({ signedIn: true, configTrace: true, orgDefault: false }).enabled).toBe(
    true,
  );
  expect(
    resolveTracePolicy({
      signedIn: true,
      profileTrace: false,
      configTrace: true,
      orgDefault: true,
    }).enabled,
  ).toBe(false);
  expect(
    resolveTracePolicy({
      signedIn: true,
      profileTrace: true,
      configTrace: false,
      orgDefault: false,
    }).enabled,
  ).toBe(true);
  expect(
    resolveTracePolicy({
      signedIn: true,
      env: { BEACHSIDE_TRACES: "1" },
      profileTrace: false,
      configTrace: false,
      orgDefault: false,
    }).enabled,
  ).toBe(true);
  expect(
    resolveTracePolicy({
      signedIn: true,
      env: { BEACHSIDE_TRACES: "0" },
      profileTrace: true,
      configTrace: true,
      orgDefault: true,
    }).enabled,
  ).toBe(false);
  expect(
    resolveTracePolicy({
      signedIn: true,
      flag: false,
      env: { BEACHSIDE_TRACES: "1" },
      profileTrace: true,
      configTrace: true,
      orgDefault: true,
    }).enabled,
  ).toBe(false);
  expect(
    resolveTracePolicy({
      signedIn: true,
      flag: false,
      profileTrace: true,
      configTrace: true,
      orgDefault: true,
    }).enabled,
  ).toBe(false);
  expect(
    resolveTracePolicy({
      signedIn: true,
      flag: true,
      profileTrace: false,
      configTrace: false,
      orgDefault: false,
    }).enabled,
  ).toBe(true);
});

test("create --trace and exec --trace inject three OTLP env vars and never leak the org token", async () => {
  orgTraceDefault = false;
  const configPath = await writeConfig();

  const created = await runCli(
    [
      "create",
      "--name",
      "traced-box",
      "--prepared",
      "fake-starter",
      "--env",
      "OTEL_RESOURCE_ATTRIBUTES=env=ci",
      "--trace",
    ],
    configPath,
  );

  expect(created.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(1);
  expect(created.stderr).not.toContain(ingestToken);
  expect(created.stdout).not.toContain(ingestToken);

  const inspectCreateEnv = await runCli(
    [
      "exec",
      "traced-box",
      "--",
      "sh",
      "-c",
      'printf "%s|%s|%s|%s" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_HEADERS" "$TRACEPARENT" "$OTEL_RESOURCE_ATTRIBUTES"',
    ],
    configPath,
  );

  expect(inspectCreateEnv.stderr).toBe("");
  expect(inspectCreateEnv.exitCode).toBe(0);
  const [endpoint, headers, traceparent, resourceAttrs] = inspectCreateEnv.stdout.split("|");
  expect(endpoint).toBe(DEFAULT_OTLP_ENDPOINT);
  expect(headers).toBe(`Authorization=Bearer ${ingestToken}`);
  expect(traceparent).toBe("");
  expect(resourceAttrs).toMatch(/^env=ci,beachside\.sandbox\.id=sbx_/);
  expect(inspectCreateEnv.stdout).not.toContain(orgToken);

  // Passing --no-trace on exec disables tracing even on a sandbox created with --trace,
  // while preserving unrelated OTEL_RESOURCE_ATTRIBUTES.
  const suppressedExec = await runCli(
    [
      "exec",
      "traced-box",
      "--no-trace",
      "--",
      "sh",
      "-c",
      'printf "%s|%s|%s|%s|%s" "$OTEL_SDK_DISABLED" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_HEADERS" "$TRACEPARENT" "$OTEL_RESOURCE_ATTRIBUTES"',
    ],
    configPath,
  );

  expect(suppressedExec.exitCode).toBe(0);
  const [sdkDisabled, offEndpoint, offHeaders, offTp, offAttrs] = suppressedExec.stdout.split("|");
  expect([sdkDisabled, offEndpoint, offHeaders, offTp]).toEqual(["true", "", "", ""]);
  expect(offAttrs).toMatch(/^env=ci,beachside\.sandbox\.id=sbx_/);

  // Now exec --trace on a sandbox created without tracing (orgTraceDefault is false).
  const plain = await runCli(
    ["create", "--name", "plain-box", "--prepared", "fake-starter"],
    configPath,
  );

  expect(plain.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(1);

  const tracedExec = await runCli(
    [
      "exec",
      "plain-box",
      "--trace",
      "--",
      "sh",
      "-c",
      'printf "%s|%s|%s|%s" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_HEADERS" "$TRACEPARENT" "$OTEL_RESOURCE_ATTRIBUTES"',
    ],
    configPath,
  );

  expect(tracedExec.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(2);
  const [execEndpoint, execHeaders, execTraceparent, execAttrs] = tracedExec.stdout.split("|");
  expect(execEndpoint).toBe(DEFAULT_OTLP_ENDPOINT);
  expect(execHeaders).toBe(`Authorization=Bearer ${ingestToken}`);
  expect(execTraceparent).toMatch(traceparentPattern);
  expect(execAttrs).toMatch(/^beachside\.sandbox\.id=sbx_/);
  expect(tracedExec.stdout).not.toContain(orgToken);
});

test("CLI precedence end-to-end: org default -> beachside.json -> profile -> --no-trace", async () => {
  // Org default enables tracing when local config has no trace setting.
  orgTraceDefault = true;
  const orgOnlyConfig = await writeConfig();

  const resOrg = await runCli(
    ["create", "--name", "org-default", "--prepared", "fake-starter"],
    orgOnlyConfig,
  );

  expect(resOrg.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(1);

  // --no-trace overrides org default.
  const resNoTrace = await runCli(
    ["create", "--name", "flag-off", "--prepared", "fake-starter", "--no-trace"],
    orgOnlyConfig,
  );

  expect(resNoTrace.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(1);

  // beachside.json trace: false overrides org default trace: true.
  const configOff = await writeConfig({ trace: false });

  const resConfigOff = await runCli(
    ["create", "--name", "cfg-off", "--prepared", "fake-starter"],
    configOff,
  );

  expect(resConfigOff.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(1);

  // profile trace: true overrides beachside.json trace: false.
  const profileOn = await writeConfig({ trace: false }, { trace: true });

  const resProfileOn = await runCli(
    ["create", "--name", "prof-on", "--prepared", "fake-starter"],
    profileOn,
  );

  expect(resProfileOn.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(2);
});

test("mint failure warns and runs untraced without failing create or exec", async () => {
  mintStatus = 500;
  const configPath = await writeConfig();

  const created = await runCli(
    ["create", "--name", "fallback-box", "--prepared", "fake-starter", "--trace"],
    configPath,
  );

  expect(created.exitCode).toBe(0);
  expect(created.stderr).toContain("warning: tracing skipped");
  expect(created.stderr).toContain("running untraced");

  const executed = await runCli(
    [
      "exec",
      "fallback-box",
      "--trace",
      "--",
      "sh",
      "-c",
      'printf "%s" "${OTEL_EXPORTER_OTLP_ENDPOINT:-unset}"',
    ],
    configPath,
  );

  expect(executed.exitCode).toBe(0);
  expect(executed.stdout).toBe("unset");
  expect(executed.stderr).toContain("warning: tracing skipped");
});

test("restricted network warns on create and exec, including profile allowlists omitting otlp.beachside.sh", async () => {
  const configPath = await writeConfig();

  const created = await runCli(
    [
      "create",
      "--name",
      "blocked-box",
      "--prepared",
      "fake-starter",
      "--network",
      "blocked",
      "--trace",
    ],
    configPath,
  );

  expect(created.exitCode).toBe(0);
  expect(created.stderr).toContain("warning:");
  expect(created.stderr).toContain("otlp.beachside.sh");

  // Profile with egress allowlist omitting otlp.beachside.sh warns on both create --trace and exec --trace.
  const allowlistWithoutOtlp = await writeConfig(
    {},
    { config: { network: { allow: ["registry.npmjs.org"] } } },
  );

  const createdAllow = await runCli(
    ["create", "--name", "allow-box", "--prepared", "fake-starter", "--trace"],
    allowlistWithoutOtlp,
  );

  expect(createdAllow.exitCode).toBe(0);
  expect(createdAllow.stderr).toContain("warning:");
  expect(createdAllow.stderr).toContain("otlp.beachside.sh");

  const execAllow = await runCli(
    ["exec", "allow-box", "--trace", "--", "sh", "-c", "printf ok"],
    allowlistWithoutOtlp,
  );

  expect(execAllow.exitCode).toBe(0);
  expect(execAllow.stderr).toContain("warning:");
  expect(execAllow.stderr).toContain("otlp.beachside.sh");

  // Profile whose allowlist includes otlp.beachside.sh does not warn.
  const allowlistWithOtlp = await writeConfig(
    {},
    { config: { network: { allow: ["registry.npmjs.org", "otlp.beachside.sh"] } } },
  );

  const createdAllowed = await runCli(
    ["create", "--name", "allow-otlp-box", "--prepared", "fake-starter", "--trace"],
    allowlistWithOtlp,
  );

  expect(createdAllowed.exitCode).toBe(0);
  expect(createdAllowed.stderr).not.toContain("agent spans will be lost");
});

test("setup cache build with --trace keeps snapshot clean and injects trace env on restore", async () => {
  const configPath = await writeConfig({
    setups: {
      cached: {
        setup: ['printf "%s" "${OTEL_EXPORTER_OTLP_HEADERS:-clean}" > "$HOME/setup-seen.txt"'],
        cache: true,
      },
    },
  });

  const built = await runCli(
    [
      "create",
      "--name",
      "cached-traced",
      "--prepared",
      "fake-starter",
      "--setup",
      "cached",
      "--trace",
    ],
    configPath,
  );

  expect(built.exitCode).toBe(0);
  expect(mintCalls.length).toBeGreaterThanOrEqual(1);

  const inspect = await runCli(
    [
      "exec",
      "cached-traced",
      "--",
      "sh",
      "-c",
      'printf "%s|%s" "$(cat "$HOME/setup-seen.txt")" "$OTEL_EXPORTER_OTLP_ENDPOINT"',
    ],
    configPath,
  );

  expect(inspect.exitCode).toBe(0);
  expect(inspect.stdout).toBe(`clean|${DEFAULT_OTLP_ENDPOINT}`);
});

test("passing both --trace and --no-trace fails with usage error", async () => {
  const configPath = await writeConfig();

  const result = await runCli(
    ["create", "--name", "bad-flags", "--trace", "--no-trace"],
    configPath,
  );

  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain("Pass either --trace or --no-trace, not both");
});

test("create, exec, and rm export CLI root spans with process.wait and sandbox lifecycle children", async () => {
  const spans: Array<{ name: string; traceId: string; spanId: string; parentSpanId?: string }> = [];

  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      // SAFETY: Test stub only receives OTLP/HTTP JSON payloads from BuiltInTracer.
      const body = (await req.json()) as {
        resourceSpans?: Array<{
          scopeSpans?: Array<{
            spans?: Array<{
              name: string;
              traceId: string;
              spanId: string;
              parentSpanId?: string;
            }>;
          }>;
        }>;
      };

      for (const rs of body.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const span of ss.spans ?? []) spans.push(span);
        }
      }

      return Response.json({});
    },
  });

  try {
    const configPath = await writeConfig();

    const traceEnv = {
      BEACHSIDE_TRACES: "1",
      BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces`,
    };

    const created = await runCli(
      ["create", "--name", "lifecycle-box", "--prepared", "fake-starter"],
      configPath,
      traceEnv,
    );

    expect(created.exitCode).toBe(0);
    // Create must mint its trace token with the server-assigned Cloud sandbox id (20 chars), not the local 26-char ref.
    const mintBody = z.object({ sandboxId: z.string().optional() }).parse(mintCalls[0]?.body);

    expect(mintBody.sandboxId).toMatch(/^sbx_0{19}\d$/);

    const inspected = await runCli(["inspect", "lifecycle-box"], configPath, traceEnv);

    expect(inspected.exitCode).toBe(0);

    const executed = await runCli(
      ["exec", "lifecycle-box", "--", "sh", "-c", "printf ok"],
      configPath,
      traceEnv,
    );

    expect(executed.exitCode).toBe(0);
    expect(executed.stdout).toBe("ok");

    const removed = await runCli(["rm", "lifecycle-box"], configPath, traceEnv);

    expect(removed.exitCode).toBe(0);

    const ran = await runCli(
      ["run", "--prepared", "fake-starter", "--", "sh", "-c", "printf hi"],
      configPath,
      traceEnv,
    );

    expect(ran.exitCode).toBe(0);
    expect(ran.stdout).toBe("hi");

    const createRoot = spans.find((s) => s.name === "beachside.cli.create");
    const sandboxCreate = spans.find((s) => s.name === "beachside.sandbox.create");
    const inspectRoot = spans.find((s) => s.name === "beachside.cli.inspect");
    const sandboxInspect = spans.find((s) => s.name === "beachside.sandbox.inspect");
    const execRoot = spans.find((s) => s.name === "beachside.cli.exec");
    const execSpan = spans.find((s) => s.name === "beachside.exec");
    const rmRoot = spans.find((s) => s.name === "beachside.cli.rm");

    const rmDestroy = spans.find(
      (s) => s.name === "beachside.sandbox.destroy" && s.parentSpanId === rmRoot?.spanId,
    );

    const runRoot = spans.find((s) => s.name === "beachside.cli.run");

    const runCreate = spans.find(
      (s) => s.name === "beachside.cli.create" && s.parentSpanId === runRoot?.spanId,
    );

    const runExec = spans.find(
      (s) => s.name === "beachside.exec" && s.parentSpanId === runRoot?.spanId,
    );

    const runDestroy = spans.find(
      (s) => s.name === "beachside.sandbox.destroy" && s.parentSpanId === runRoot?.spanId,
    );

    expect(createRoot).toBeDefined();
    expect(sandboxCreate?.parentSpanId).toBe(createRoot!.spanId);

    expect(inspectRoot).toBeDefined();
    expect(sandboxInspect?.parentSpanId).toBe(inspectRoot!.spanId);

    expect(execRoot).toBeDefined();
    expect(execSpan?.parentSpanId).toBe(execRoot!.spanId);

    expect(rmRoot).toBeDefined();
    expect(rmDestroy).toBeDefined();

    expect(runRoot).toBeDefined();
    expect(runCreate).toBeDefined();
    expect(runCreate!.traceId).toBe(runRoot!.traceId);
    expect(runExec).toBeDefined();
    expect(runDestroy).toBeDefined();

    // run's guest token must be sandbox-scoped (re-minted with the claimed Cloud sandbox id).
    const runSandboxMint = mintCalls
      .map((call) => z.object({ sandboxId: z.string().optional() }).parse(call.body))
      .filter((body) => body.sandboxId && /^sbx_0{19}\d$/.test(body.sandboxId));

    expect(runSandboxMint.length).toBeGreaterThanOrEqual(2);
  } finally {
    collector.stop(true);
  }
});

test("signed-in CLI traces by default without --trace and suppresses warnings when implicit", async () => {
  const configPath = await writeConfig();

  // Default-on with unset org default: mint failure skips silently (no warning on stderr),
  // whereas explicit --trace prints a warning.
  mintStatus = 403;

  const implicitMintFail = await runCli(
    ["create", "--name", "silent-box", "--prepared", "fake-starter"],
    configPath,
  );

  expect(implicitMintFail.exitCode).toBe(0);
  expect(implicitMintFail.stderr).toBe("");

  const explicitMintFail = await runCli(
    ["exec", "silent-box", "--trace", "--", "sh", "-c", "printf ok"],
    configPath,
  );

  expect(explicitMintFail.exitCode).toBe(0);
  expect(explicitMintFail.stderr).toContain("could not mint trace ingest token");

  // With tracing healthy (no --trace or BEACHSIDE_TRACES=1), default-on tracing mints
  // a sandbox-scoped token and injects guest OTLP env automatically.
  mintStatus = 201;
  mintCalls = [];

  const defaultOn = await runCli(
    [
      "run",
      "--prepared",
      "fake-starter",
      "--",
      "sh",
      "-c",
      'printf "%s|%s" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$TRACEPARENT"',
    ],
    configPath,
    { BEACHSIDE_TRACES_URL: "https://otlp.example.test/v1/traces" },
  );

  expect(defaultOn.exitCode).toBe(0);
  const [endpoint, traceparent] = defaultOn.stdout.split("|");
  expect(endpoint).toBe("https://otlp.example.test");
  expect(traceparent).toMatch(traceparentPattern);
  expect(
    mintCalls.some((call) =>
      /^sbx_0{19}\d$/.test(
        z.object({ sandboxId: z.string().optional() }).parse(call.body).sandboxId ?? "",
      ),
    ),
  ).toBe(true);
});

test("implicit tracing backs off for user BYO OTel env while explicit --trace overrides", async () => {
  const configPath = await writeConfig();
  const customEndpoint = "https://my-otel.example.test";

  // Implicit create with user-supplied OTEL_EXPORTER_OTLP_ENDPOINT leaves user env untouched
  // and records customOtel so subsequent implicit exec also leaves it untouched.
  const created = await runCli(
    [
      "create",
      "--name",
      "byo-otel-box",
      "--prepared",
      "fake-starter",
      "--env",
      `OTEL_EXPORTER_OTLP_ENDPOINT=${customEndpoint}`,
      "--env",
      "OTEL_SERVICE_NAME=my-app",
    ],
    configPath,
  );

  expect(created.exitCode).toBe(0);

  const implicitExec = await runCli(
    [
      "exec",
      "byo-otel-box",
      "--",
      "sh",
      "-c",
      'printf "%s|%s" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_SERVICE_NAME"',
    ],
    configPath,
  );

  expect(implicitExec.exitCode).toBe(0);
  expect(implicitExec.stdout).toBe(`${customEndpoint}|my-app`);

  // Implicit exec with per-call BYO OTel env on a normal sandbox also backs off.
  const normal = await runCli(
    ["create", "--name", "normal-otel-box", "--prepared", "fake-starter"],
    configPath,
  );

  expect(normal.exitCode).toBe(0);

  const byoPerExec = await runCli(
    [
      "exec",
      "normal-otel-box",
      "--env",
      `OTEL_EXPORTER_OTLP_ENDPOINT=${customEndpoint}`,
      "--",
      "sh",
      "-c",
      'printf "%s" "$OTEL_EXPORTER_OTLP_ENDPOINT"',
    ],
    configPath,
  );

  expect(byoPerExec.exitCode).toBe(0);
  expect(byoPerExec.stdout).toBe(customEndpoint);

  // Explicit --trace overrides endpoint/headers while preserving user OTEL_SERVICE_NAME.
  const explicitOverride = await runCli(
    [
      "exec",
      "normal-otel-box",
      "--trace",
      "--env",
      `OTEL_EXPORTER_OTLP_ENDPOINT=${customEndpoint}`,
      "--env",
      "OTEL_SERVICE_NAME=custom-svc",
      "--",
      "sh",
      "-c",
      'printf "%s|%s|%s" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_HEADERS" "$OTEL_SERVICE_NAME"',
    ],
    configPath,
  );

  expect(explicitOverride.exitCode).toBe(0);
  expect(explicitOverride.stdout).toBe(
    `${DEFAULT_OTLP_ENDPOINT}|Authorization=Bearer ${ingestToken}|custom-svc`,
  );

  // Implicit sh with BYO OTel env also backs off.
  const byoSh = await runCli(
    [
      "sh",
      "normal-otel-box",
      "--env",
      `OTEL_EXPORTER_OTLP_ENDPOINT=${customEndpoint}`,
      'printf "%s" "$OTEL_EXPORTER_OTLP_ENDPOINT"',
    ],
    configPath,
  );

  expect(byoSh.exitCode).toBe(0);
  expect(byoSh.stdout).toBe(customEndpoint);
});

test("local state store (--state-dir / BEACHSIDE_STATE_DIR) disables Cloud tracing completely", async () => {
  const exportedSpans: unknown[] = [];

  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      exportedSpans.push(await req.json());

      return Response.json({});
    },
  });

  try {
    const configPath = await writeConfig();
    const localState = join(dir, "local-state");
    const customEndpoint = "https://local-otel.example.test";

    const created = await runCli(
      [
        "--state-dir",
        localState,
        "create",
        "--name",
        "local-box",
        "--prepared",
        "fake-starter",
        "--trace",
        "--env",
        `OTEL_EXPORTER_OTLP_ENDPOINT=${customEndpoint}`,
      ],
      configPath,
      { BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces` },
    );

    expect(created.exitCode).toBe(0);
    expect(created.stderr).toContain("the local state store disables Beachside Cloud tracing");
    expect(mintCalls).toHaveLength(0);
    expect(exportedSpans).toHaveLength(0);

    const executed = await runCli(
      [
        "exec",
        "local-box",
        "--trace",
        "--",
        "sh",
        "-c",
        'printf "%s" "$OTEL_EXPORTER_OTLP_ENDPOINT"',
      ],
      configPath,
      {
        BEACHSIDE_STATE_DIR: localState,
        BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces`,
      },
    );

    expect(executed.exitCode).toBe(0);
    expect(executed.stdout).toBe(customEndpoint);
    expect(mintCalls).toHaveLength(0);
    expect(exportedSpans).toHaveLength(0);
  } finally {
    collector.stop(true);
  }
});

test("beachside setup injects per-call trace env and respects --no-trace", async () => {
  const configPath = await writeConfig();

  const created = await runCli(
    ["create", "--name", "setup-box", "--prepared", "fake-starter", "--no-trace"],
    configPath,
  );

  expect(created.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(0);

  const ranSetup = await runCli(
    [
      "setup",
      "setup-box",
      "--trace",
      "--setup-cmd",
      'printf "%s|%s" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$TRACEPARENT" > "$HOME/setup-trace.txt"',
    ],
    configPath,
  );

  expect(ranSetup.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(1);

  // Read via $HOME in sh since fake provider home varies.
  const seenHome = await runCli(
    ["sh", "setup-box", "--no-trace", 'cat "$HOME/setup-trace.txt"'],
    configPath,
  );

  expect(seenHome.exitCode).toBe(0);
  const [endpoint, tp] = seenHome.stdout.split("|");
  expect(endpoint).toBe(DEFAULT_OTLP_ENDPOINT);
  expect(tp).toMatch(traceparentPattern);

  // --no-trace on setup suppresses trace env.
  const noTraceSetup = await runCli(
    [
      "setup",
      "setup-box",
      "--no-trace",
      "--force",
      "--setup-cmd",
      'printf "%s|%s" "$OTEL_SDK_DISABLED" "$OTEL_EXPORTER_OTLP_ENDPOINT" > "$HOME/setup-notrace.txt"',
    ],
    configPath,
  );

  expect(noTraceSetup.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(1);

  const seenOff = await runCli(
    ["sh", "setup-box", "--no-trace", 'cat "$HOME/setup-notrace.txt"'],
    configPath,
  );

  expect(seenOff.exitCode).toBe(0);
  expect(seenOff.stdout).toBe("true|");
});

test("implicit tracing suppresses retry chatter and run --trace mints a single sandbox-scoped token", async () => {
  const configPath = await writeConfig();

  // L2: implicit tracing with transient 503 retries silently without retry chatter.
  let attempts = 0;

  mintHandler = () => {
    attempts++;

    if (attempts === 1) {
      return Response.json(
        { error: { code: "unavailable", message: "try again" } },
        { status: 503 },
      );
    }

    return null;
  };

  const implicitRetry = await runCli(
    ["create", "--name", "quiet-retry-box", "--prepared", "fake-starter"],
    configPath,
  );

  expect(implicitRetry.exitCode).toBe(0);
  expect(attempts).toBeGreaterThanOrEqual(2);
  expect(implicitRetry.stderr).not.toContain("retrying");

  // L3: explicit `run --trace` mints a sandbox-scoped token once (no redundant unscoped pre-mint)
  // and warns while running untraced if minting is denied.
  mintCalls = [];
  mintHandler = null;

  const singleMint = await runCli(
    ["run", "--prepared", "fake-starter", "--trace", "--", "sh", "-c", "printf ok"],
    configPath,
  );

  expect(singleMint.exitCode).toBe(0);
  expect(singleMint.stdout).toBe("ok");
  expect(mintCalls).toHaveLength(1);
  expect(MintRequestBody.parse(mintCalls[0]?.body).sandboxId).toMatch(/^sbx_0{19}\d$/);

  mintCalls = [];

  mintHandler = () =>
    Response.json({ error: { code: "forbidden", message: "scoped mint denied" } }, { status: 403 });

  const deniedRun = await runCli(
    ["run", "--prepared", "fake-starter", "--trace", "--", "sh", "-c", "printf ok"],
    configPath,
  );

  expect(deniedRun.exitCode).toBe(0);
  expect(deniedRun.stdout).toBe("ok");
  expect(deniedRun.stderr).toContain("running untraced");
});

test("cache-build create preserves explicit --trace warnings on restore and nests setup under a single beachside.cli.create root", async () => {
  const spans: Array<{ name: string; spanId: string; parentSpanId?: string }> = [];

  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      // SAFETY: Test stub only receives OTLP/HTTP JSON payloads from BuiltInTracer.
      const body = (await req.json()) as {
        resourceSpans?: Array<{
          scopeSpans?: Array<{
            spans?: Array<{ name: string; spanId: string; parentSpanId?: string }>;
          }>;
        }>;
      };

      for (const rs of body.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const span of ss.spans ?? []) spans.push(span);
        }
      }

      return Response.json({});
    },
  });

  try {
    const configPath = await writeConfig({
      setups: {
        cached: {
          setup: ["printf cached > /dev/null"],
          cache: true,
        },
      },
    });

    const built = await runCli(
      [
        "create",
        "--name",
        "cache-root-box",
        "--prepared",
        "fake-starter",
        "--setup",
        "cached",
        "--network",
        "blocked",
        "--trace",
      ],
      configPath,
      { BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces` },
    );

    expect(built.exitCode).toBe(0);
    // Explicit --trace warning must still be emitted on cache-build restore despite deferredTrace.
    expect(built.stderr).toContain("network is blocked");
    // Exactly one root span (beachside.cli.create) with beachside.cli.setup nested beneath it.
    const rootSpans = spans.filter((s) => !s.parentSpanId);
    expect(rootSpans).toHaveLength(1);
    expect(rootSpans[0]!.name).toBe("beachside.cli.create");
    expect(
      spans.some(
        (s) => s.name === "beachside.cli.setup" && s.parentSpanId === rootSpans[0]!.spanId,
      ),
    ).toBe(true);
  } finally {
    collector.stop(true);
  }
});

test("default-on tracing skips read-only inspect and cat unless --trace is passed", async () => {
  const configPath = await writeConfig();

  const created = await runCli(
    ["create", "--name", "ro-box-1", "--prepared", "fake-starter"],
    configPath,
  );

  expect(created.exitCode).toBe(0);

  // Seed a file so cat succeeds.
  const localFile = join(dir, "ro-file.txt");
  await writeFile(localFile, "hello");

  const copied = await runCli(
    ["cp", localFile, "ro-box-1:/work/ro-file.txt", "--no-trace"],
    configPath,
  );

  expect(copied.exitCode).toBe(0);

  mintCalls = [];

  // Default-on inspect and cat should NOT mint trace tokens.
  const inspected = await runCli(["inspect", "ro-box-1"], configPath);
  expect(inspected.exitCode).toBe(0);

  const catted = await runCli(["cat", "ro-box-1:/work/ro-file.txt"], configPath);
  expect(catted.exitCode).toBe(0);
  expect(catted.stdout).toBe("hello");
  expect(mintCalls).toHaveLength(0);

  // Explicit --trace on inspect still traces.
  const explicitInspect = await runCli(["inspect", "ro-box-1", "--trace"], configPath);
  expect(explicitInspect.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(1);
});

test("gc traces each Cloud-tracked sandbox destroy with its own sandboxId", async () => {
  const spans: Array<{
    name: string;
    traceId?: string;
    attributes?: Array<{ key: string; value: { stringValue?: string } }>;
  }> = [];

  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const OtlpPayload = z.object({
        resourceSpans: z
          .array(
            z.object({
              scopeSpans: z
                .array(
                  z.object({
                    spans: z
                      .array(
                        z.object({
                          name: z.string(),
                          traceId: z.string().optional(),
                          attributes: z
                            .array(
                              z.object({
                                key: z.string(),
                                value: z.object({ stringValue: z.string().optional() }),
                              }),
                            )
                            .optional(),
                        }),
                      )
                      .optional(),
                  }),
                )
                .optional(),
            }),
          )
          .optional(),
      });

      const payload = OtlpPayload.parse(await req.json());

      for (const rs of payload.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const span of ss.spans ?? []) spans.push(span);
        }
      }

      return new Response(null, { status: 200 });
    },
  });

  try {
    const configPath = await writeConfig();

    const created1 = await runCli(
      ["create", "--name", "gc-box-1", "--prepared", "fake-starter", "--label", "batch=gc1"],
      configPath,
      { BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces` },
    );

    expect(created1.exitCode).toBe(0);

    const created2 = await runCli(
      ["create", "--name", "gc-box-2", "--prepared", "fake-starter", "--label", "batch=gc1"],
      configPath,
      { BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces` },
    );

    expect(created2.exitCode).toBe(0);

    spans.length = 0;
    mintCalls = [];

    const gced = await runCli(["gc", "--label", "batch=gc1", "--json"], configPath, {
      BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces`,
    });

    expect(gced.exitCode).toBe(0);
    expect(mintCalls).toHaveLength(2);
    const mintedSandboxIds = mintCalls.map((call) => MintRequestBody.parse(call.body).sandboxId);
    expect(mintedSandboxIds.every((id) => Boolean(id?.startsWith("sbx_")))).toBe(true);
    expect(new Set(mintedSandboxIds).size).toBe(2);

    const gcRoots = spans.filter((s) => s.name === "beachside.cli.gc");
    expect(gcRoots).toHaveLength(2);

    const spanSandboxIds = gcRoots.map(
      (s) => s.attributes?.find((a) => a.key === "beachside.sandbox.id")?.value.stringValue,
    );

    expect(new Set(spanSandboxIds)).toEqual(new Set(mintedSandboxIds));

    const gcJson = JSON.parse(gced.stdout);
    expect(gcJson.traceUrl).toBeDefined();
    expect(gcRoots.map((s) => s.traceId)).toContain(gcJson.traceId);
  } finally {
    collector.stop(true);
  }
});

test("run stamps beachside.sandbox.id on root span, uses re-minted token, and exec guest TRACEPARENT parents under SDK span", async () => {
  const spans: Array<{
    name: string;
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    attributes?: Array<{ key: string; value: { stringValue?: string } }>;
  }> = [];

  const authHeaders: Array<string | null> = [];

  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      authHeaders.push(req.headers.get("authorization"));

      // SAFETY: Test stub only receives OTLP/HTTP JSON payloads from BuiltInTracer.
      const body = (await req.json()) as {
        resourceSpans?: Array<{
          scopeSpans?: Array<{
            spans?: typeof spans;
          }>;
        }>;
      };

      for (const rs of body.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const span of ss.spans ?? []) spans.push(span);
        }
      }

      return Response.json({});
    },
  });

  try {
    const configPath = await writeConfig();
    const scopedToken = `bsi_${"s".repeat(40)}`;

    mintHandler = (_callIndex, parsed) => {
      return Response.json(
        {
          id: `trc_${mintCalls.length}`,
          token: parsed.sandboxId ? scopedToken : ingestToken,
          sandboxId: parsed.sandboxId ?? null,
          expiresAt: "2030-01-01T00:00:00.000Z",
        },
        { status: 201 },
      );
    };

    const ran = await runCli(
      [
        "run",
        "--prepared",
        "fake-starter",
        "--no-stream",
        "--",
        "sh",
        "-c",
        'printf "%s" "$TRACEPARENT"',
      ],
      configPath,
      { BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces` },
    );

    expect(ran.exitCode).toBe(0);
    const guestTp = ran.stdout;
    expect(guestTp).toMatch(traceparentPattern);

    // H1b: root tracer must export using the re-minted sandbox-scoped token.
    expect(authHeaders).toContain(`Bearer ${scopedToken}`);

    // L6: beachside.cli.run root span must carry beachside.sandbox.id.
    const runRoot = spans.find((s) => s.name === "beachside.cli.run");
    expect(runRoot).toBeDefined();

    const runSandboxId = runRoot?.attributes?.find((a) => a.key === "beachside.sandbox.id")?.value
      .stringValue;

    expect(runSandboxId).toMatch(/^sbx_0{19}\d$/);

    // L7: guest TRACEPARENT must parent under SDK beachside.exec span, not beachside.cli.run.
    const execSpan = spans.find((s) => s.name === "beachside.exec");
    expect(execSpan).toBeDefined();
    expect(guestTp).toBe(`00-${execSpan!.traceId}-${execSpan!.spanId}-01`);
  } finally {
    collector.stop(true);
  }
});

test("traced CLI commands surface trace URL on stderr and traceId/traceUrl in --json", async () => {
  const spans: Array<{ name: string; traceId: string }> = [];

  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method === "HEAD") return new Response(null, { status: 200 });

      // SAFETY: Test collector parses OTLP/HTTP JSON emitted by BuiltInTracer.
      const body = (await req.json()) as {
        resourceSpans?: Array<{
          scopeSpans?: Array<{ spans?: Array<{ name: string; traceId: string }> }>;
        }>;
      };

      for (const rs of body.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const s of ss.spans ?? []) spans.push({ name: s.name, traceId: s.traceId });
        }
      }

      return Response.json({});
    },
  });

  try {
    const configPath = await writeConfig();

    // Human mode prints `trace: <cloudUrl>/<orgSlug>/operations/traces/<traceId>` on stderr.
    const created = await runCli(
      ["create", "--name", "surf-box", "--prepared", "fake-starter"],
      configPath,
      { BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces` },
    );

    expect(created.exitCode).toBe(0);
    const rootSpan = spans.find((s) => s.name === "beachside.cli.create");
    expect(rootSpan).toBeDefined();
    expect(created.stderr).toContain(
      `trace: ${cloud.url.origin}/trace-org/operations/traces/${rootSpan!.traceId}`,
    );

    // Piped remote-passthrough commands (exec/sh/run) keep remote stderr clean while still emitting spans.
    spans.length = 0;

    const pipedExec = await runCli(
      ["exec", "surf-box", "--", "sh", "-c", "echo out; echo err >&2; exit 3"],
      configPath,
      { BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces` },
    );

    expect(pipedExec.exitCode).toBe(3);
    expect(pipedExec.stdout).toBe("out\n");
    expect(pipedExec.stderr).toBe("err\n");
    expect(spans.find((s) => s.name === "beachside.cli.exec")).toBeDefined();

    // JSON mode attaches traceId and traceUrl to stdout JSON and keeps stderr clean.
    spans.length = 0;

    const jsonExec = await runCli(
      ["exec", "surf-box", "--json", "--", "sh", "-c", "printf ok"],
      configPath,
      { BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces` },
    );

    expect(jsonExec.exitCode).toBe(0);
    expect(jsonExec.stderr).toBe("");
    const parsed = JSON.parse(jsonExec.stdout);
    const execRoot = spans.find((s) => s.name === "beachside.cli.exec");
    expect(execRoot).toBeDefined();
    expect(parsed.traceId).toBe(execRoot!.traceId);
    expect(parsed.traceUrl).toBe(
      `${cloud.url.origin}/trace-org/operations/traces/${execRoot!.traceId}`,
    );

    // Untraced command (--no-trace) omits trace line and JSON trace fields.
    const untraced = await runCli(
      ["exec", "surf-box", "--no-trace", "--json", "--", "sh", "-c", "printf ok"],
      configPath,
      { BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces` },
    );

    expect(untraced.exitCode).toBe(0);
    expect(untraced.stderr).toBe("");
    const untracedJson = JSON.parse(untraced.stdout);
    expect(untracedJson.traceId).toBeUndefined();
    expect(untracedJson.traceUrl).toBeUndefined();

    // Legacy beachside.json login without orgSlug falls back to `trace: <traceId>`.
    const legacyConfig = join(dir, "legacy-beachside.json");

    await writeFile(
      legacyConfig,
      JSON.stringify({
        default: "fake",
        profiles: {
          fake: {
            module: fixture,
            export: "localShell",
          },
        },
        cloud: {
          url: cloud.url.origin,
          token: orgToken,
          org: "org_trace",
        },
      }),
    );

    spans.length = 0;

    const legacyCreate = await runCli(
      ["create", "--name", "legacy-box", "--prepared", "fake-starter"],
      legacyConfig,
      {
        BEACHSIDE_TOKEN: "",
        BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces`,
      },
    );

    expect(legacyCreate.exitCode).toBe(0);
    const legacyRoot = spans.find((s) => s.name === "beachside.cli.create");
    expect(legacyRoot).toBeDefined();
    expect(legacyCreate.stderr).toContain(`trace: ${legacyRoot!.traceId}`);
    expect(legacyCreate.stderr).not.toContain("/operations/traces/");
  } finally {
    collector.stop(true);
  }
});

test("whoami and doctor report tracing status, reason, and OTLP reachability", async () => {
  const otlpServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(null, { status: 405 });
    },
  });

  try {
    const configPath = await writeConfig();
    const otlpHost = otlpServer.url.host;

    // whoami: on by org default with OTLP host.
    const whoOn = await runCli(["whoami"], configPath, {
      BEACHSIDE_TRACES_URL: `${otlpServer.url.origin}/v1/traces`,
    });

    expect(whoOn.exitCode).toBe(0);
    expect(whoOn.stdout).toContain(`traces: on (org default) · ${otlpHost}`);

    // whoami: off via BEACHSIDE_TRACES=0.
    const whoOffEnv = await runCli(["whoami", "--json"], configPath, {
      BEACHSIDE_TRACES: "0",
      BEACHSIDE_TRACES_URL: `${otlpServer.url.origin}/v1/traces`,
    });

    expect(whoOffEnv.exitCode).toBe(0);
    expect(JSON.parse(whoOffEnv.stdout).data.traces).toMatchObject({
      enabled: false,
      source: "env",
      reason: "BEACHSIDE_TRACES=0",
    });

    // whoami: off via org Defaults.
    orgTraceDefault = false;

    const whoOffOrg = await runCli(["whoami"], configPath, {
      XDG_CACHE_HOME: join(dir, "cache-org-off"),
      BEACHSIDE_TRACES_URL: `${otlpServer.url.origin}/v1/traces`,
    });

    expect(whoOffOrg.exitCode).toBe(0);
    expect(whoOffOrg.stdout).toContain("traces: off (org Defaults)");
    orgTraceDefault = null;

    // doctor: on + reachable probe against local OTLP server.
    const docOn = await runCli(["doctor"], configPath, {
      BEACHSIDE_TRACES_URL: `${otlpServer.url.origin}/v1/traces`,
    });

    expect(docOn.exitCode).toBe(0);
    expect(docOn.stdout).toContain(`traces       on (org default) · ${otlpHost} (reachable)`);

    const docOnJson = await runCli(["doctor", "--json"], configPath, {
      BEACHSIDE_TRACES_URL: `${otlpServer.url.origin}/v1/traces`,
    });

    expect(docOnJson.exitCode).toBe(0);
    expect(JSON.parse(docOnJson.stdout).data.traces).toMatchObject({
      enabled: true,
      source: "org_default",
      host: otlpHost,
      reachable: true,
    });

    // doctor: off when signed out.
    const docSignedOut = await runCli(["doctor"], configPath, {
      BEACHSIDE_TOKEN: "",
    });

    expect(docSignedOut.exitCode).toBe(0);
    expect(docSignedOut.stdout).toContain("traces       off (signed out)");

    // doctor: off when local state store is selected.
    const docLocal = await runCli(["doctor", "--state-dir", join(dir, "local-state")], configPath, {
      BEACHSIDE_TRACES_URL: `${otlpServer.url.origin}/v1/traces`,
    });

    expect(docLocal.exitCode).toBe(0);
    expect(docLocal.stdout).toContain("traces       off (local state store)");
  } finally {
    otlpServer.stop(true);
  }
});

test("--trace help text documents default-on behavior when signed in", async () => {
  const configPath = await writeConfig();

  for (const cmd of ["create", "exec", "rm"]) {
    const help = await runCli([cmd, "--help"], configPath);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("on by default when signed in");
    expect(help.stdout).toContain("--no-trace");
  }
});

test("disableTraceEnv overrides existing OTLP keys and clears per-signal _TRACES_ vars", () => {
  const result = disableTraceEnv({
    OTEL_SDK_DISABLED: "false",
    OTEL_EXPORTER_OTLP_ENDPOINT: "https://existing.example.com",
    OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer old",
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://existing.example.com/v1/traces",
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-api-key=secret",
    TRACEPARENT: "00-11111111111111111111111111111111-2222222222222222-01",
    CUSTOM_VAR: "keep-me",
  });

  expect<Record<string, string>>(result).toEqual({
    CUSTOM_VAR: "keep-me",
    OTEL_SDK_DISABLED: "true",
    OTEL_EXPORTER_OTLP_ENDPOINT: "",
    OTEL_EXPORTER_OTLP_HEADERS: "",
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "",
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: "",
    TRACEPARENT: "",
  });
});

test("resolveTraceStatus handles self-hosted cloud.url, missing active org, and invalid BEACHSIDE_TRACES_URL", async () => {
  const makeTestSession = (configFile: string, env: Record<string, string | undefined>) =>
    new Session({
      cwd: dir,
      env,
      flags: { config: configFile, json: true, offline: false },
      out: new Output(true, {
        stdout: () => {},
        stderr: () => {},
      }),
      stdin: () =>
        (async function* () {
          // empty stdin
        })(),
      signal: new AbortController().signal,
    });

  // 1. Self-hosted login in config without BEACHSIDE_CLOUD_URL: origin mismatch -> off, never otlp.beachside.sh.
  const selfHostedPath = join(dir, "self-hosted-status.json");

  await writeFile(
    selfHostedPath,
    JSON.stringify({
      cloud: {
        url: "https://cloud.selfhosted.example",
        token: "env:BEACHSIDE_SESSION_TOK",
        org: "org_sh",
        orgSlug: "sh-org",
      },
    }),
  );

  const mismatchedStatus = await resolveTraceStatus(
    makeTestSession(selfHostedPath, { BEACHSIDE_SESSION_TOK: "sess_1" }),
  );

  expect(mismatchedStatus.enabled).toBe(false);
  expect(mismatchedStatus.source).toBe("signed_out");
  expect(mismatchedStatus.endpoint).toBeNull();

  // Even when signedIn: true is passed (like whoami), self-hosted cloud.url without BEACHSIDE_TRACES_URL
  // must not fall back to otlp.beachside.sh.
  const selfHostedMissingTraces = await resolveTraceStatus(
    makeTestSession(selfHostedPath, { BEACHSIDE_SESSION_TOK: "sess_1" }),
    { signedIn: true, hasActiveOrg: true, flag: true },
  );

  expect(selfHostedMissingTraces.enabled).toBe(false);
  expect(selfHostedMissingTraces.source).toBe("missing_traces_url");
  expect(selfHostedMissingTraces.reason).toBe("set BEACHSIDE_TRACES_URL for custom cloud URL");
  expect(selfHostedMissingTraces.endpoint).toBeNull();

  // 2. Signed-in config without an active org -> off (no active org), matching cloudStateClient.
  const noOrgPath = join(dir, "no-org-status.json");

  await writeFile(
    noOrgPath,
    JSON.stringify({
      cloud: {
        url: cloud.url.origin,
        token: "env:BEACHSIDE_SESSION_TOK",
      },
    }),
  );

  const noOrgStatus = await resolveTraceStatus(
    makeTestSession(noOrgPath, {
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      BEACHSIDE_SESSION_TOK: "sess_1",
    }),
  );

  expect(noOrgStatus.enabled).toBe(false);
  expect(noOrgStatus.source).toBe("signed_out");
  expect(noOrgStatus.reason).toBe("no active org");

  // 3. Invalid / non-https BEACHSIDE_TRACES_URL reports "invalid BEACHSIDE_TRACES_URL".
  const invalidTracesPath = join(dir, "invalid-traces-status.json");

  await writeFile(
    invalidTracesPath,
    JSON.stringify({
      cloud: {
        url: cloud.url.origin,
        token: "env:BEACHSIDE_SESSION_TOK",
        org: "org_1",
        orgSlug: "org-1",
      },
    }),
  );

  const invalidTracesStatus = await resolveTraceStatus(
    makeTestSession(invalidTracesPath, {
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      BEACHSIDE_TRACES_URL: "http://insecure.example.com/v1/traces",
      BEACHSIDE_SESSION_TOK: "sess_1",
    }),
    { flag: true },
  );

  expect(invalidTracesStatus.enabled).toBe(false);
  expect(invalidTracesStatus.source).toBe("missing_traces_url");
  expect(invalidTracesStatus.reason).toBe("invalid BEACHSIDE_TRACES_URL");
});

test("cache-build beachside run uses sandbox-scoped trace token and respects BYO OTel", async () => {
  const configPath = await writeConfig({
    setups: {
      "cached-run": {
        setup: ["printf built-cache > /dev/null"],
        cache: true,
      },
    },
  });

  const scopedToken = `bsi_${"s".repeat(40)}`;
  const unscopedToken = `bsi_${"u".repeat(40)}`;

  mintHandler = (_callIndex, body) =>
    Response.json(
      {
        id: body.sandboxId ? "tt_scoped" : "tt_unscoped",
        token: body.sandboxId ? scopedToken : unscopedToken,
        sandboxId: body.sandboxId ?? null,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
      { status: 201 },
    );

  try {
    // 1. Cache-build run (cold cache) must compute exec trace env AFTER setUp/cacheCapture,
    // so the command receives the re-minted sandbox-scoped token and beachside.sandbox.id.
    const tracedRun = await runCli(
      [
        "run",
        "--prepared",
        "fake-starter",
        "--setup",
        "cached-run",
        "--",
        "sh",
        "-c",
        'printf "HDR=%s|ATTR=%s\\n" "$OTEL_EXPORTER_OTLP_HEADERS" "$OTEL_RESOURCE_ATTRIBUTES"',
      ],
      configPath,
    );

    expect(tracedRun.exitCode).toBe(0);
    expect(tracedRun.stdout).toContain(`HDR=Authorization=Bearer ${scopedToken}`);
    expect(tracedRun.stdout).toMatch(/ATTR=.*beachside\.sandbox\.id=sbx_0{19}\d/);

    // 2. Cache-build run with BYO OTel --env backs off instead of hijacking.
    const byoRun = await runCli(
      [
        "run",
        "--prepared",
        "fake-starter",
        "--setup",
        "cached-run",
        "--env",
        "OTEL_EXPORTER_OTLP_ENDPOINT=https://byo.example.com",
        "--",
        "sh",
        "-c",
        'printf "EP=%s\\n" "$OTEL_EXPORTER_OTLP_ENDPOINT"',
      ],
      configPath,
    );

    expect(byoRun.exitCode).toBe(0);
    expect(byoRun.stdout).toContain("EP=https://byo.example.com");
  } finally {
    mintHandler = null;
  }
});

test("gc stamps beachside.sandbox.id on spans for Cloud-tracked sandboxes and skips tracing when none are Cloud-tracked", async () => {
  const spans: Array<{
    name: string;
    attributes?: Array<{ key: string; value: { stringValue?: string } }>;
  }> = [];

  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const OtlpPayload = z.object({
        resourceSpans: z
          .array(
            z.object({
              scopeSpans: z
                .array(
                  z.object({
                    spans: z
                      .array(
                        z.object({
                          name: z.string(),
                          attributes: z
                            .array(
                              z.object({
                                key: z.string(),
                                value: z.object({ stringValue: z.string().optional() }),
                              }),
                            )
                            .optional(),
                        }),
                      )
                      .optional(),
                  }),
                )
                .optional(),
            }),
          )
          .optional(),
      });

      const payload = OtlpPayload.parse(await req.json());

      for (const rs of payload.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const span of ss.spans ?? []) spans.push(span);
        }
      }

      return new Response(null, { status: 200 });
    },
  });

  try {
    const configPath = await writeConfig();

    const created = await runCli(
      [
        "create",
        "--name",
        "gc-traced-box",
        "--prepared",
        "fake-starter",
        "--label",
        "batch=gcspan",
      ],
      configPath,
      { BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces` },
    );

    expect(created.exitCode).toBe(0);
    spans.length = 0;
    mintCalls = [];

    const gced = await runCli(["gc", "--label", "batch=gcspan", "--json"], configPath, {
      BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces`,
    });

    expect(gced.exitCode).toBe(0);
    expect(mintCalls).toHaveLength(1);
    const gcRoot = spans.find((s) => s.name === "beachside.cli.gc");
    expect(gcRoot).toBeDefined();
    const sbxAttr = gcRoot?.attributes?.find((a) => a.key === "beachside.sandbox.id");
    expect(sbxAttr?.value.stringValue).toMatch(/^sbx_0{19}\d$/);

    // Create an untracked sandbox (using local state dir so it has no cloudId), then run gc
    // from Cloud-connected mode: gc should destroy it without minting a trace token or printing a dead traceUrl.
    const localState = join(dir, "gc-local-state");

    const untrackedCreate = await runCli(
      [
        "create",
        "--state-dir",
        localState,
        "--name",
        "gc-orphan-box",
        "--prepared",
        "fake-starter",
        "--label",
        "batch=gcorphan",
      ],
      configPath,
    );

    expect(untrackedCreate.exitCode).toBe(0);

    spans.length = 0;
    mintCalls = [];

    const gcedOrphan = await runCli(["gc", "--label", "batch=gcorphan", "--json"], configPath, {
      BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces`,
    });

    expect(gcedOrphan.exitCode).toBe(0);
    expect(mintCalls).toHaveLength(0);
    expect(spans).toHaveLength(0);
    const orphanJson = JSON.parse(gcedOrphan.stdout);
    expect(orphanJson.traceUrl).toBeUndefined();
  } finally {
    collector.stop(true);
  }
});

test("restricted network warning honors custom BEACHSIDE_TRACES_URL and profile allowlist", async () => {
  const customConfig = await writeConfig(
    {},
    {
      config: {
        network: { allow: ["custom-otlp.example.com"] },
      },
    },
  );

  // Allowlist includes custom-otlp.example.com -> no warning when BEACHSIDE_TRACES_URL points there.
  const allowed = await runCli(
    ["create", "--name", "custom-allow-ok", "--prepared", "fake-starter", "--trace"],
    customConfig,
    { BEACHSIDE_TRACES_URL: "https://custom-otlp.example.com/v1/traces" },
  );

  expect(allowed.exitCode).toBe(0);
  expect(allowed.stderr).not.toContain("may not be reachable");
  expect(allowed.stderr).not.toContain("agent spans will be lost");

  // Allowlist does NOT include other-otlp.example.com -> warns mentioning other-otlp.example.com.
  const blocked = await runCli(
    ["create", "--name", "custom-allow-warn", "--prepared", "fake-starter", "--trace"],
    customConfig,
    { BEACHSIDE_TRACES_URL: "https://other-otlp.example.com/v1/traces" },
  );

  expect(blocked.exitCode).toBe(0);
  expect(blocked.stderr).toContain("other-otlp.example.com");
});

test("run --snapshot --no-trace scrubs inherited OTLP env vars", async () => {
  const configPath = await writeConfig();

  const created = await runCli(
    ["create", "--name", "snap-src", "--prepared", "fake-starter", "--trace"],
    configPath,
  );

  expect(created.exitCode).toBe(0);

  const primed = await runCli(["exec", "snap-src", "--", "true"], configPath);
  expect(primed.exitCode).toBe(0);

  const snapped = await runCli(
    ["snapshot", "create", "snap-src", "--name", "traced-snap"],
    configPath,
  );

  expect(snapped.exitCode).toBe(0);

  mintCalls = [];

  const ran = await runCli(
    [
      "run",
      "--snapshot",
      "traced-snap",
      "--no-trace",
      "--",
      "sh",
      "-c",
      'printf "%s|%s|%s|%s" "$OTEL_SDK_DISABLED" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_HEADERS" "$TRACEPARENT"',
    ],
    configPath,
  );

  expect(ran.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(0);
  expect(ran.stdout.split("|")).toEqual(["true", "", "", ""]);
});

test("withCliTrace and shouldTrace distinguish invalid BEACHSIDE_TRACES_URL and reportingOff", async () => {
  const configPath = await writeConfig();

  const makeSession = (env: Record<string, string | undefined>, notes: string[]) => {
    const out = new Output(false, {
      stdout: () => {},
      stderr: (chunk) =>
        notes.push(chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : chunk),
    });

    return new Session({
      out,
      env: { ...env },
      cwd: dir,
      flags: { config: configPath, json: false, offline: false },
      stdin: () =>
        (async function* () {
          // empty stdin
        })(),
      signal: new AbortController().signal,
    });
  };

  // 1. Invalid non-HTTPS BEACHSIDE_TRACES_URL reports invalid URL instead of custom cloud URL guidance.
  const invalidUrlNotes: string[] = [];

  const invalidUrlSession = makeSession(
    {
      BEACHSIDE_TOKEN: orgToken,
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      BEACHSIDE_TRACES_URL: "http://insecure.example.com/v1/traces",
    },
    invalidUrlNotes,
  );

  expect(
    await withCliTrace(invalidUrlSession, "beachside.cli.test", { explicit: true }, async () => 1),
  ).toBe(1);
  expect(
    await withCliTrace(invalidUrlSession, "beachside.cli.test", { explicit: true }, async () => 2),
  ).toBe(2);
  expect(invalidUrlNotes).toHaveLength(1);
  expect(invalidUrlNotes.join("\n")).toContain("invalid BEACHSIDE_TRACES_URL");
  expect(invalidUrlNotes.join("\n")).not.toContain("custom BEACHSIDE_CLOUD_URL");

  // 2. Missing BEACHSIDE_TRACES_URL with custom BEACHSIDE_CLOUD_URL reports custom cloud URL guidance.
  const customCloudNotes: string[] = [];

  const customCloudSession = makeSession(
    {
      BEACHSIDE_TOKEN: orgToken,
      BEACHSIDE_CLOUD_URL: "https://cloud.selfhosted.example.com",
    },
    customCloudNotes,
  );

  expect(
    await withCliTrace(customCloudSession, "beachside.cli.test", { explicit: true }, async () => 3),
  ).toBe(3);
  expect(customCloudNotes.join("\n")).toContain(
    "set BEACHSIDE_TRACES_URL when using a custom BEACHSIDE_CLOUD_URL",
  );

  // 3. BEACHSIDE_CLOUD_REPORTING=0 reports Cloud reporting disabled instead of "not signed in".
  const reportingOffNotes: string[] = [];

  const reportingOffSession = makeSession(
    {
      BEACHSIDE_TOKEN: orgToken,
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      BEACHSIDE_TRACES_URL: DEFAULT_OTLP_ENDPOINT,
      BEACHSIDE_CLOUD_REPORTING: "0",
    },
    reportingOffNotes,
  );

  expect(await shouldTrace(reportingOffSession, true)).toBe(false);
  expect(reportingOffNotes.join("\n")).toContain("BEACHSIDE_CLOUD_REPORTING=0");
  expect(reportingOffNotes.join("\n")).not.toContain("not signed in");

  const directReportingOffNotes: string[] = [];

  const directReportingOffSession = makeSession(
    {
      BEACHSIDE_TOKEN: orgToken,
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      BEACHSIDE_TRACES_URL: DEFAULT_OTLP_ENDPOINT,
      BEACHSIDE_CLOUD_REPORTING: "0",
    },
    directReportingOffNotes,
  );

  expect(
    await withCliTrace(
      directReportingOffSession,
      "beachside.cli.test",
      { explicit: true },
      async () => 4,
    ),
  ).toBe(4);
  expect(directReportingOffNotes.join("\n")).toContain("BEACHSIDE_CLOUD_REPORTING=0");
  expect(directReportingOffNotes.join("\n")).not.toContain("not signed in");

  // 4. End-to-end: BEACHSIDE_CLOUD_REPORTING=0 beachside create --trace warns about reporting disabled.
  mintCalls = [];

  const createdOff = await runCli(
    ["create", "--name", "reporting-off-box", "--prepared", "fake-starter", "--trace"],
    configPath,
    { BEACHSIDE_CLOUD_REPORTING: "0" },
  );

  expect(createdOff.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(0);
  expect(createdOff.stderr).toContain("BEACHSIDE_CLOUD_REPORTING=0");
  expect(createdOff.stderr).not.toContain("not signed in");
});

test("create --snapshot and cached create --setup succeed on providers with createEnv=true and restore env=false", async () => {
  const configPath = await writeConfig({
    setups: {
      cached: {
        setup: ["echo setup-ok > setup.txt"],
        cache: true,
      },
    },
  });

  // 1. create --snapshot on a provider whose createEnv is true but snapshotRestore.options.env is false.
  const base = await runCli(
    ["create", "--name", "snap-src", "--prepared", "fake-starter", "--no-trace"],
    configPath,
    { BEACHSIDE_FAKE_NO_RESTORE_ENV: "1" },
  );

  expect(base.exitCode).toBe(0);

  const primed = await runCli(["exec", "snap-src", "--no-trace", "--", "true"], configPath, {
    BEACHSIDE_FAKE_NO_RESTORE_ENV: "1",
  });

  expect(primed.exitCode).toBe(0);

  const captured = await runCli(
    ["snapshot", "create", "snap-src", "--name", "base-snap"],
    configPath,
    { BEACHSIDE_FAKE_NO_RESTORE_ENV: "1" },
  );

  expect(captured.exitCode).toBe(0);

  mintCalls = [];

  const restored = await runCli(
    ["create", "--name", "snap-restored", "--snapshot", "base-snap"],
    configPath,
    { BEACHSIDE_FAKE_NO_RESTORE_ENV: "1" },
  );

  expect(restored.exitCode).toBe(0);
  expect(mintCalls.length).toBeGreaterThanOrEqual(1);

  // 2. Cached create --setup: first run captures cache, second run restores from cache.
  mintCalls = [];

  const first = await runCli(
    ["create", "--name", "setup-first", "--prepared", "fake-starter", "--setup", "cached"],
    configPath,
    { BEACHSIDE_FAKE_NO_RESTORE_ENV: "1" },
  );

  expect(first.exitCode).toBe(0);
  expect(mintCalls.length).toBeGreaterThanOrEqual(1);

  mintCalls = [];

  const second = await runCli(
    ["create", "--name", "setup-hit", "--prepared", "fake-starter", "--setup", "cached"],
    configPath,
    { BEACHSIDE_FAKE_NO_RESTORE_ENV: "1" },
  );

  expect(second.exitCode).toBe(0);
  expect(mintCalls.length).toBeGreaterThanOrEqual(1);
});

test("cp and push trace by default on RecordCache hits when signed in", async () => {
  const configPath = join(dir, "beachside.json");
  await writeFile(
    configPath,
    JSON.stringify({
      default: "fake",
      profiles: {
        fake: {
          module: fixture,
          export: "fake",
        },
      },
    }),
  );

  const created = await runCli(
    ["create", "--name", "cached-cp-box", "--prepared", "fake-starter", "--no-trace"],
    configPath,
  );

  expect(created.exitCode).toBe(0);

  const localFile = join(dir, "hello.txt");
  await writeFile(localFile, "hello cached trace\n");

  const pushDir = join(dir, "push-src");
  await Bun.write(join(pushDir, "a.txt"), "pushed\n");

  const seedScript = async (script: string, stdout: string) => {
    const response = await fetch(new URL("/_test/seed", provider.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${providerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        submissionId: "*",
        action: "exec",
        command: {
          command: { kind: "shell", script },
          exitCode: 0,
          stdoutBase64: Buffer.from(stdout).toString("base64"),
          stderrBase64: "",
        },
      }),
    });

    expect(response.ok).toBe(true);
  };

  const staging = "/tmp/beachside.fixture";
  await seedScript(scripts.prepare(defaultPushDir), `${staging}\nnone\n`);
  await seedScript(scripts.unpack(staging, defaultPushDir), "/home/user/work\n");

  // cp uses findTarget(..., { cached: true }), hitting the RecordCache populated by create.
  mintCalls = [];

  const copied = await runCli(["cp", localFile, "cached-cp-box:/work/hello.txt"], configPath);
  expect(copied.exitCode).toBe(0);
  expect(mintCalls.length).toBeGreaterThanOrEqual(1);

  // push also uses findTarget(..., { cached: true }).
  mintCalls = [];

  const pushed = await runCli(["push", "cached-cp-box", pushDir], configPath);
  expect({ exitCode: pushed.exitCode, stderr: pushed.stderr }).toMatchObject({ exitCode: 0 });
  expect(mintCalls.length).toBeGreaterThanOrEqual(1);

  // --no-trace on cp and push mints zero trace tokens (even for helper exec calls in transfer).
  mintCalls = [];

  const copiedOff = await runCli(
    ["cp", "--no-trace", localFile, "cached-cp-box:/work/hello-off.txt"],
    configPath,
  );

  expect(copiedOff.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(0);

  await seedScript(scripts.prepare(defaultPushDir), `${staging}\nnone\n`);
  await seedScript(scripts.unpack(staging, defaultPushDir), "/home/user/work\n");

  const pushedOff = await runCli(["push", "--no-trace", "cached-cp-box", pushDir], configPath);
  expect({ exitCode: pushedOff.exitCode, stderr: pushedOff.stderr }).toMatchObject({ exitCode: 0 });
  expect(mintCalls).toHaveLength(0);
});

test("CLI create/exec/rm never write duplicate sdk-<rand> records or re-scan /fleet on reopen", async () => {
  const configPath = await writeConfig();

  const created = await runCli(
    ["create", "--name", "no-dup-box", "--prepared", "fake-starter"],
    configPath,
  );

  expect(created.exitCode).toBe(0);
  // Only the CLI's own sandbox record should exist (no duplicate sdk-<rand> record from SDK CloudSync).
  const sandboxRecords = [...stateRecords.entries()].filter(([key]) => key.startsWith("sandbox:"));
  expect(sandboxRecords).toHaveLength(1);
  expect(z.object({ name: z.string() }).parse(sandboxRecords[0]![1].record).name).toBe(
    "no-dup-box",
  );

  fleetCalls = [];

  const executed = await runCli(["exec", "no-dup-box", "--", "sh", "-c", "printf ok"], configPath);

  expect(executed.exitCode).toBe(0);
  expect(executed.stdout).toBe("ok");
  expect(fleetCalls).toEqual([]);

  const removed = await runCli(["rm", "no-dup-box"], configPath);
  expect(removed.exitCode).toBe(0);
  expect(fleetCalls).toEqual([]);
  expect([...stateRecords.keys()].filter((key) => key.startsWith("sandbox:"))).toEqual([]);
});

test("BEACHSIDE_TRACES=0 with --trace still exports SDK child spans under the CLI root span, while without --trace exports nothing", async () => {
  const OtlpSpan = z.object({
    name: z.string(),
    traceId: z.string(),
    spanId: z.string(),
    parentSpanId: z.string().optional(),
  });

  const OtlpPayload = z.object({
    resourceSpans: z
      .array(
        z.object({
          scopeSpans: z.array(z.object({ spans: z.array(OtlpSpan).optional() })).optional(),
        }),
      )
      .optional(),
  });

  const spans: z.infer<typeof OtlpSpan>[] = [];

  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = OtlpPayload.parse(await req.json());

      for (const rs of body.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const span of ss.spans ?? []) spans.push(span);
        }
      }

      return Response.json({});
    },
  });

  try {
    const configPath = await writeConfig();

    const envWithTracesOff = {
      BEACHSIDE_TRACES: "0",
      BEACHSIDE_TRACES_URL: `${collector.url.origin}/v1/traces`,
    };

    const created = await runCli(
      ["create", "--name", "env-override-box", "--prepared", "fake-starter"],
      configPath,
      envWithTracesOff,
    );

    expect(created.exitCode).toBe(0);

    // Without --trace: BEACHSIDE_TRACES=0 exports nothing and mints no trace tokens.
    spans.length = 0;
    mintCalls = [];

    const untraced = await runCli(
      ["exec", "env-override-box", "--", "sh", "-c", "printf ok"],
      configPath,
      envWithTracesOff,
    );

    expect(untraced.exitCode).toBe(0);
    expect(untraced.stdout).toBe("ok");
    expect(mintCalls).toHaveLength(0);
    expect(spans).toHaveLength(0);

    // With --trace: overrides BEACHSIDE_TRACES=0 and exports both CLI root and SDK child spans.
    const traced = await runCli(
      ["exec", "env-override-box", "--trace", "--", "sh", "-c", "printf ok"],
      configPath,
      envWithTracesOff,
    );

    expect(traced.exitCode).toBe(0);
    expect(traced.stdout).toBe("ok");
    expect(mintCalls.length).toBeGreaterThanOrEqual(1);

    const execRoot = spans.find((s) => s.name === "beachside.cli.exec");
    const execChild = spans.find((s) => s.name === "beachside.exec");
    expect(execRoot).toBeDefined();
    expect(execChild).toBeDefined();
    expect(execChild!.traceId).toBe(execRoot!.traceId);
    expect(execChild!.parentSpanId).toBe(execRoot!.spanId);
  } finally {
    await collector.stop(true);
  }
});

test("--offline disables tracing, mints no trace tokens, exports no spans, and reports off (offline)", async () => {
  const configPath = await writeConfig();

  const offlineSession = new Session({
    cwd: dir,
    env: {
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      BEACHSIDE_TOKEN: orgToken,
      BEACHSIDE_TRACES: "1",
    },
    flags: { config: configPath, json: true, offline: true },
    out: new Output(true, {
      stdout: () => {},
      stderr: () => {},
    }),
    stdin: () =>
      (async function* () {
        // empty stdin
      })(),
    signal: new AbortController().signal,
  });

  const status = await resolveTraceStatus(offlineSession, { flag: true });
  expect(status).toEqual({
    enabled: false,
    source: "flag",
    reason: "offline",
    endpoint: null,
    host: null,
  });
  expect(formatTraceStatus(status, "whoami")).toBe("traces: off (offline)");
  expect(await shouldTrace(offlineSession, true)).toBe(false);

  mintCalls = [];
  expect(
    await withCliTrace(offlineSession, "beachside.cli.test", { explicit: true }, async () => "ok"),
  ).toBe("ok");
  expect(mintCalls).toHaveLength(0);
});

test('config "trace": false suppresses autoGuestTrace on create --if-not-exists --setup and rm --no-trace suppresses guest tracing during addon teardown', async () => {
  // 1. create --setup and create --if-not-exists --setup with config trace: false must not mint tokens or inject OTLP env.
  const configPath = await writeConfig({
    trace: false,
    setups: {
      check: {
        setup: [
          'sh -c \'if [ -n "${OTEL_EXPORTER_OTLP_ENDPOINT:-}" ]; then echo "LEAKED:$OTEL_EXPORTER_OTLP_ENDPOINT" >&2; exit 1; fi\'',
        ],
      },
    },
  });

  const firstCreate = await runCli(
    ["create", "--name", "reuse-no-trace", "--prepared", "fake-starter", "--setup", "check"],
    configPath,
  );

  expect(firstCreate.exitCode, firstCreate.stderr).toBe(0);
  expect(mintCalls).toHaveLength(0);

  const reuseSetup = await runCli(
    ["create", "--name", "reuse-no-trace", "--if-not-exists", "--setup", "check"],
    configPath,
  );

  expect(reuseSetup.exitCode, reuseSetup.stderr).toBe(0);
  expect(mintCalls).toHaveLength(0);

  // Explicit BEACHSIDE_TRACES=1 still overrides config trace: false when running setup.
  const overrideConfigPath = await writeConfig({
    trace: false,
    setups: {
      check: {
        setup: [
          'sh -c \'if [ -n "${OTEL_EXPORTER_OTLP_ENDPOINT:-}" ]; then echo "LEAKED:$OTEL_EXPORTER_OTLP_ENDPOINT" >&2; exit 1; fi\'',
        ],
      },
      "want-trace": {
        setup: [
          'sh -c \'test -n "${OTEL_EXPORTER_OTLP_ENDPOINT:-}" && test -n "${OTEL_EXPORTER_OTLP_HEADERS:-}"\'',
        ],
      },
    },
  });

  const setupWithEnvOverride = await runCli(
    ["setup", "reuse-no-trace", "--setup", "want-trace"],
    overrideConfigPath,
    { BEACHSIDE_TRACES: "1" },
  );

  expect(setupWithEnvOverride.exitCode, setupWithEnvOverride.stderr).toBe(0);
  expect(mintCalls.length).toBeGreaterThanOrEqual(1);

  // 2. rm --no-trace with an addon recorded on the sandbox must not mint a trace token during teardownAddons.
  const enabledConfigPath = await writeConfig();

  const createdWithAddon = await runCli(
    ["create", "--name", "rm-addon-box", "--prepared", "fake-starter"],
    enabledConfigPath,
  );

  expect(createdWithAddon.exitCode, createdWithAddon.stderr).toBe(0);

  const key = "sandbox:rm-addon-box";
  const entry = stateRecords.get(key);
  expect(entry).toBeDefined();

  const existingRecord = z.record(z.string(), z.unknown()).parse(entry!.record);
  stateRecords.set(key, {
    ...entry!,
    record: {
      ...existingRecord,
      addons: [{ name: "herdr", hostname: "rm-addon-box", state: "ready" }],
    },
  });

  mintCalls = [];
  const removed = await runCli(["rm", "--no-trace", "rm-addon-box"], enabledConfigPath);
  expect(removed.exitCode, removed.stderr).toBe(0);
  expect(mintCalls).toHaveLength(0);
});

test('create --setup --trace mints zero trace tokens under "cloud": { "reporting": false } and under --offline', async () => {
  const noOtelCheck =
    'sh -c \'if [ -n "${OTEL_EXPORTER_OTLP_ENDPOINT:-}" ]; then echo "LEAKED:$OTEL_EXPORTER_OTLP_ENDPOINT" >&2; exit 1; fi\'';

  // 1. Explicit state.kind: "cloud" + cloud.reporting: false (without BEACHSIDE_TOKEN env)
  const reportingOffConfig = join(dir, "beachside-reporting-off.json");

  await writeFile(
    reportingOffConfig,
    JSON.stringify({
      default: "fake",
      state: { kind: "cloud" },
      cloud: {
        url: cloud.url.origin,
        token: orgToken,
        org: "org_trace",
        reporting: false,
      },
      profiles: {
        fake: {
          module: fixture,
          export: "localShell",
        },
      },
      setups: {
        "no-otel": { setup: [noOtelCheck] },
      },
    }),
  );

  mintCalls = [];

  const createdReportingOff = await runCli(
    [
      "create",
      "--name",
      "setup-rep-off",
      "--prepared",
      "fake-starter",
      "--setup",
      "no-otel",
      "--trace",
    ],
    reportingOffConfig,
    { BEACHSIDE_TOKEN: undefined },
  );

  expect(createdReportingOff.exitCode, createdReportingOff.stderr).toBe(0);
  expect(mintCalls).toHaveLength(0);
  expect(stateRecords.has("sandbox:setup-rep-off")).toBe(true);

  // 2. --offline with --setup --trace
  const offlineConfig = await writeConfig({
    setups: {
      "no-otel": { setup: [noOtelCheck] },
    },
  });

  mintCalls = [];

  const createdOffline = await runCli(
    [
      "create",
      "--name",
      "setup-offline",
      "--prepared",
      "fake-starter",
      "--setup",
      "no-otel",
      "--trace",
      "--offline",
    ],
    offlineConfig,
  );

  expect(createdOffline.exitCode, createdOffline.stderr).toBe(0);
  expect(mintCalls).toHaveLength(0);
  expect(stateRecords.has("sandbox:setup-offline")).toBe(true);
});
