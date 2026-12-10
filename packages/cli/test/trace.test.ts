import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProviderServer } from "@beachside-internal/provider-fake/server";
import { DEFAULT_OTLP_ENDPOINT } from "beachside/reporting";
import { z } from "zod";
import type { LoadedConfig } from "../src/config";
import type { OrgConfigState } from "../src/org-config";
import { resolveTraceSetting } from "../src/trace";

const providerToken = "local-test-token-12345";
const orgToken = `bst_${"a".repeat(40)}`;
const ingestToken = `bsi_${"z".repeat(40)}`;
const traceparentPattern = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;
const main = join(import.meta.dir, "..", "src", "main.ts");
const fixture = join(import.meta.dir, "fake-adapter.ts");

let root: string;
let dir: string;
let provider: Awaited<ReturnType<typeof startFakeProviderServer>>;
let cloud: ReturnType<typeof Bun.serve>;
let mintStatus = 201;
let orgTraceDefault: boolean | null = null;
let mintCalls: { path: string; auth: string | null; body: unknown }[] = [];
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

      if (pathname === "/api/orgs/org_trace/traces/tokens" && request.method === "POST") {
        mintCalls.push({ path: pathname, auth, body });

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
  orgTraceDefault = null;
  mintCalls = [];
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

test("resolveTraceSetting enforces flag > env > profile > beachside.json > org default (default-on when signed in) > false", () => {
  const config = (trace?: boolean): LoadedConfig => ({
    path: "/tmp/beachside.json",
    dir: "/tmp",
    exists: true,
    value: trace === undefined ? {} : { trace },
  });

  const org = (trace: boolean | null | undefined): OrgConfigState => ({
    status: "loaded",
    source: "remote",
    orgId: "org_1",
    url: "https://cloud.example.test",
    fetchedAt: new Date().toISOString(),
    bundle: {
      orgId: "org_1",
      profiles: {},
      setups: {},
      env: {},
      settings: {
        version: 1,
        body: { defaultProfile: null, maxSandboxes: null, trace },
        note: null,
        createdBy: null,
        createdAt: null,
      },
    },
  });

  // Signed-out defaults to false; signed-in with unset org default defaults to true; org false opts out.
  expect(resolveTraceSetting({ config: config() })).toBe(false);
  expect(resolveTraceSetting({ config: config(), org: org(null) })).toBe(true);
  expect(resolveTraceSetting({ config: config(), org: org(false) })).toBe(false);
  expect(resolveTraceSetting({ config: config(), org: org(true) })).toBe(true);
  expect(resolveTraceSetting({ config: config(false), org: org(true) })).toBe(false);
  expect(resolveTraceSetting({ config: config(true), org: org(false) })).toBe(true);
  expect(
    resolveTraceSetting({ profile: { trace: false }, config: config(true), org: org(true) }),
  ).toBe(false);
  expect(
    resolveTraceSetting({ profile: { trace: true }, config: config(false), org: org(false) }),
  ).toBe(true);
  expect(
    resolveTraceSetting({
      env: { BEACHSIDE_TRACES: "1" },
      profile: { trace: false },
      config: config(false),
      org: org(false),
    }),
  ).toBe(true);
  expect(
    resolveTraceSetting({
      env: { BEACHSIDE_TRACES: "0" },
      profile: { trace: true },
      config: config(true),
      org: org(true),
    }),
  ).toBe(false);
  expect(
    resolveTraceSetting({
      flag: false,
      env: { BEACHSIDE_TRACES: "1" },
      profile: { trace: true },
      config: config(true),
      org: org(true),
    }),
  ).toBe(false);
  expect(
    resolveTraceSetting({
      flag: false,
      profile: { trace: true },
      config: config(true),
      org: org(true),
    }),
  ).toBe(false);
  expect(
    resolveTraceSetting({
      flag: true,
      profile: { trace: false },
      config: config(false),
      org: org(false),
    }),
  ).toBe(true);
});

test("create --trace and exec --trace inject three OTLP env vars and never leak the org token", async () => {
  orgTraceDefault = false;
  const configPath = await writeConfig();

  const created = await runCli(
    ["create", "--name", "traced-box", "--prepared", "fake-starter", "--trace"],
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
      'printf "%s|%s|%s" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_HEADERS" "$TRACEPARENT"',
    ],
    configPath,
  );

  expect(inspectCreateEnv.stderr).toBe("");
  expect(inspectCreateEnv.exitCode).toBe(0);
  const [endpoint, headers, traceparent] = inspectCreateEnv.stdout.split("|");
  expect(endpoint).toBe(DEFAULT_OTLP_ENDPOINT);
  expect(headers).toBe(`Authorization=Bearer ${ingestToken}`);
  expect(traceparent).toMatch(traceparentPattern);
  expect(inspectCreateEnv.stdout).not.toContain(orgToken);

  // Passing --no-trace on exec disables tracing even on a sandbox created with --trace.
  const suppressedExec = await runCli(
    [
      "exec",
      "traced-box",
      "--no-trace",
      "--",
      "sh",
      "-c",
      'printf "%s|%s|%s|%s" "$OTEL_SDK_DISABLED" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_HEADERS" "$TRACEPARENT"',
    ],
    configPath,
  );

  expect(suppressedExec.exitCode).toBe(0);
  expect(suppressedExec.stdout).toBe("true|||");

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
      'printf "%s|%s|%s" "$OTEL_EXPORTER_OTLP_ENDPOINT" "$OTEL_EXPORTER_OTLP_HEADERS" "$TRACEPARENT"',
    ],
    configPath,
  );

  expect(tracedExec.exitCode).toBe(0);
  expect(mintCalls).toHaveLength(2);
  const [execEndpoint, execHeaders, execTraceparent] = tracedExec.stdout.split("|");
  expect(execEndpoint).toBe(DEFAULT_OTLP_ENDPOINT);
  expect(execHeaders).toBe(`Authorization=Bearer ${ingestToken}`);
  expect(execTraceparent).toMatch(traceparentPattern);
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
  expect(mintCalls).toHaveLength(1);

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
