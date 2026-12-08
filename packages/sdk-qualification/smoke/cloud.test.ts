/**
 * Beachside Cloud smoke test: one provider (SMOKE_PROVIDER, Archil in CI) and an org API token in
 * BEACHSIDE_TOKEN. It checks what Cloud does for the CLI, not the provider basics smoke.test.ts
 * covers: org config reaching a sandbox, the Fleet record from create to removal, and an agent
 * identity on an existing org board.
 * Ordinary `bun test` skips it. Run it with `bun run smoke -- --suite cloud`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { Cli, type CliRun, type Envelope } from "./cli";
import { cloudCheckNames, smokeProviders, type CheckStatus, type CloudCheckName } from "./report";
import { Scrubber, secretValues } from "./scrub";

const provider = process.env.SMOKE_PROVIDER ?? "";

const enabled = provider !== "" && process.env.SMOKE_SUITE === "cloud";

const here = import.meta.dir;

const root = resolve(here, "../../..");

/** The org config this suite pushes; its profile for each provider is `smoke-<provider>`. */
const orgConfigPath = join(here, "cloud", "org-config.json");

/** What org-config.json sets, so a sandbox can only show it if Cloud delivered it. */
const expected = {
  env: { name: "SMOKE_ORG_ENV", value: "from-org-env-set" },
  vcpus: 2,
  memoryMiB: 3072,
};

const cloudUrl = (process.env.BEACHSIDE_CLOUD_URL ?? "https://cloud.beachsidecompute.com").replace(
  /\/+$/,
  "",
);

describe.skipIf(!enabled)(`cloud smoke: ${provider}`, () => {
  const entry = smokeProviders[provider];
  const runId = process.env.SMOKE_RUN_ID ?? crypto.randomUUID().slice(0, 8);
  const profile = `smoke-${provider}`;
  const name = `smoke-${runId}-cloud-1`;
  const agent = `smoke-${runId}`;

  const reportDirectory = resolve(
    process.env.SMOKE_REPORT_DIR ?? join(tmpdir(), "beachside-smoke"),
  );

  const startedAt = new Date().toISOString();
  const checks = new Map<CloudCheckName, { status: CheckStatus; detail: string }>();
  const info = new Map<string, string>();

  const scrubber = new Scrubber(
    secretValues(process.env, [...(entry?.secrets ?? []), "BEACHSIDE_TOKEN"]),
  );

  const token = process.env.BEACHSIDE_TOKEN ?? "";
  let work: string;
  let orgId = "";
  const clis = new Map<string, Cli>();
  let attempted = false;
  let removed = false;
  let ref = name;
  let board = "";
  let minted: { id: string; token: string; url: string } | undefined;
  let revoked = false;
  let postedId = "";

  const record = (name: CloudCheckName, status: CheckStatus, detail = "") => {
    checks.set(name, { status, detail: scrubber.scrub(detail).slice(0, 400) });
  };

  const check = (
    name: CloudCheckName,
    body: () => Promise<void>,
    timeoutMs = 120_000,
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Bun's own test signature.
  ) =>
    test(
      name,
      async () => {
        if (checks.has(name)) return;

        try {
          await body();
          record(name, "pass");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          record(name, "fail", message);
          throw new Error(scrubber.scrub(message));
        }
      },
      timeoutMs,
    );

  const text = (run: CliRun) => new TextDecoder().decode(run.stdout);

  const ok = (run: CliRun, what: string) => {
    if (run.code !== 0)
      throw new Error(`${what} exited ${run.code}: ${run.stderr.trim().slice(0, 300)}`);
  };

  const data = (envelope: Envelope, what: string) => {
    if (!envelope.ok) throw new Error(`${what}: ${envelope.error.code}: ${envelope.error.message}`);

    return envelope.data;
  };

  /**
   * A CLI with its own home, so nothing one step cached on disk (org config, Cloud records)
   * helps another: the sandbox's CLI knows the smoke profile only from Beachside Cloud.
   */
  async function cli(tag: string, config: string, extra: Record<string, string> = {}) {
    const existing = clis.get(tag);

    if (existing) return existing;
    const home = join(work, tag);
    await mkdir(join(home, ".config", "beachside"), { recursive: true });

    // A released CLI from npm keeps its adapters under the config home that run.ts installed
    // them in; they hold no credentials or state, so every home shares them.
    if (process.env.SMOKE_XDG_CONFIG_HOME)
      await symlink(
        join(process.env.SMOKE_XDG_CONFIG_HOME, "beachside", "adapters"),
        join(home, ".config", "beachside", "adapters"),
      );

    const command = process.env.SMOKE_CLI
      ? process.env.SMOKE_CLI.split(" ")
      : ["bun", join(root, "packages/cli/src/main.ts")];

    const environment = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      BEACHSIDE_CONFIG: config,
      BEACHSIDE_TELEMETRY: "0",
      ...(process.env.BEACHSIDE_CLOUD_URL && {
        BEACHSIDE_CLOUD_URL: process.env.BEACHSIDE_CLOUD_URL,
      }),
      BEACHSIDE_TOKEN: token,
      ...Object.fromEntries(
        (entry?.env ?? []).flatMap((variable) => {
          const value = process.env[variable];

          return value ? [[variable, value]] : [];
        }),
      ),
      ...extra,
    };

    const made = new Cli(
      command,
      environment,
      here,
      join(reportDirectory, `${provider}-cloud`, tag),
      scrubber,
    );

    clis.set(tag, made);

    return made;
  }

  /** A GET on the Cloud API with the org token, as the dashboard's data comes. */
  async function api(path: string) {
    const response = await fetch(`${cloudUrl}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });

    if (!response.ok)
      throw new Error(`GET ${path.replace(orgId, "<org>")} answered ${response.status}`);

    const body: unknown = await response.json();

    return body;
  }

  const FleetRow = z.object({
    id: z.string(),
    ref: z.string(),
    name: z.string(),
    provider: z.string(),
    status: z.string(),
    createdAt: z.string(),
    lastSeenAt: z.string().nullable(),
    archivedAt: z.string().nullable(),
  });

  async function fleetRows(name: string) {
    return z
      .object({ sandboxes: z.array(FleetRow) })
      .parse(await api(`/api/orgs/${orgId}/fleet?name=${encodeURIComponent(name)}`)).sandboxes;
  }

  /**
   * A create the provider refused leaves a `failed` row in the fleet with nothing behind it at the
   * provider; archiving it takes it out of the fleet.
   */
  async function archiveFailed(rows: z.infer<typeof FleetRow>[]) {
    for (const row of rows.filter((candidate) => candidate.status === "failed")) {
      const run = await (clis.get("sweep") ?? clis.get("first"))?.run([
        "archive",
        row.id,
        "--json",
      ]);

      if (run?.code === 0) info.set("archived", String(Number(info.get("archived") ?? 0) + 1));
    }
  }

  /** The Cloud state record the CLI wrote, with the config pins it recorded. */
  async function stateRecord() {
    return z
      .object({
        record: z.looseObject({
          config: z
            .looseObject({
              profile: z.looseObject({ name: z.string(), source: z.string() }).optional(),
            })
            .optional(),
        }),
      })
      .parse(await api(`/api/orgs/${orgId}/state/sandbox/${encodeURIComponent(ref)}`)).record;
  }

  /** Creates the sandbox from the org's profile alone. */
  async function create(tag: string, bare: string) {
    const runner = await cli(tag, bare);
    // A create whose outcome is unknown may still have made a sandbox, so cleanup tries it too.
    attempted = true;

    const { envelope } = await runner.json([
      "create",
      "--name",
      name,
      "--profile",
      profile,
      "--ttl",
      "15m",
      // Where the provider has labels, the provider matrix's own gc sweep finds it too.
      ...(entry?.labels ? ["--label", "ci=beachside-smoke", "--label", `run=${runId}`] : []),
    ]);

    data(envelope, `create ${name}`);
  }

  /** The value of one shell expression in a sandbox, from a fresh CLI process. */
  async function shell(script: string) {
    const run = await clis.get("first")!.run(["sh", name, script]);
    ok(run, `sh ${name}`);

    return text(run).trim();
  }

  async function checkEnv() {
    const env = await shell(`printf %s "\${${expected.env.name}:-}"`);
    expect(env).toBe(expected.env.value);
  }

  async function checkSize() {
    const [cpus, memKiB] = (await shell("nproc; awk '/^MemTotal:/{print $2}' /proc/meminfo")).split(
      "\n",
    );

    info.set("size", `${cpus} vCPU, ${memKiB} KiB`);
    expect(Number(cpus)).toBe(expected.vcpus);
    // The guest kernel keeps some memory for itself, so MemTotal is a little under the size.
    const memMiB = Number(memKiB) / 1024;
    expect(memMiB).toBeGreaterThan(expected.memoryMiB * 0.8);
    expect(memMiB).toBeLessThanOrEqual(expected.memoryMiB);
  }

  beforeAll(async () => {
    if (!entry) throw new Error(`${provider} is not in smoke/providers.json`);

    if (!token) throw new Error("The Cloud suite needs an org API token in BEACHSIDE_TOKEN");

    work = await mkdtemp(join(tmpdir(), "beachside-cloud-smoke-"));

    const me = z
      .object({ org: z.object({ id: z.string(), slug: z.string() }), role: z.string() })
      .parse(await api("/api/token"));

    orgId = me.org.id;
    info.set("org", me.org.slug);
    info.set("role", me.role);

    // Leftovers of runs that died before their own rm, found through the org's fleet because some
    // providers (Archil) have no labels for gc and pause, rather than delete, at the TTL.
    await writeFile(join(work, "bare.json"), JSON.stringify({ adapters: { searchProject: true } }));
    const sweeper = await cli("sweep", join(work, "bare.json"));

    const ours = z
      .object({ sandboxes: z.array(FleetRow) })
      .parse(await api(`/api/orgs/${orgId}/fleet?q=-cloud-&limit=100`))
      .sandboxes.filter(
        (row) => /^smoke-[0-9a-f]{8}-cloud-[1-3]$/.test(row.name) && row.provider === provider,
      );

    const stale = ours.filter(
      (row) => row.status !== "failed" && Date.now() - Date.parse(row.createdAt) > 60 * 60_000,
    );

    for (const row of stale) await sweeper.run(["rm", row.name, "--force", "--json"]);
    await archiveFailed(ours);

    info.set("swept", String(stale.length));
  }, 600_000);

  afterAll(async () => {
    if (!entry || !work) return;

    try {
      if (attempted && !removed) await clis.get("first")?.run(["rm", name, "--force", "--json"]);

      if (attempted) await archiveFailed(await fleetRows(name).catch(() => []));

      if (minted && !revoked)
        await clis
          .get("push")
          ?.run(["board", "token", "revoke", minted.id, "--board", board, "--json"]);
    } finally {
      await mkdir(reportDirectory, { recursive: true });

      const report = {
        provider,
        suite: "cloud",
        runId,
        cli: info.get("cli") ?? "",
        startedAt,
        finishedAt: new Date().toISOString(),
        checks: Object.fromEntries(
          cloudCheckNames.map((name) => [
            name,
            checks.get(name) ?? { status: "skipped", detail: "not reached" },
          ]),
        ),
        info: Object.fromEntries(info),
        scrubHits: scrubber.hits,
      };

      await writeFile(
        join(reportDirectory, `${provider}.cloud.json`),
        scrubber.scrub(JSON.stringify(report, null, 2)),
        { mode: 0o600 },
      );
      await rm(work, { recursive: true, force: true });
    }

    expect(scrubber.hits).toBe(0);
  }, 300_000);

  check("config-push", async () => {
    const pusher = await cli("push", orgConfigPath);
    info.set("cli", text(await pusher.run(["--version"])).trim());

    const pushed = data(
      (
        await pusher.json([
          "config",
          "push",
          `profile/${profile}`,
          "env/smoke-env",
          "--note",
          "provider smoke",
        ])
      ).envelope,
      "config push",
    );

    info.set("config_push", JSON.stringify(pushed).slice(0, 200));
  });

  check(
    "create",
    async () => {
      await create("first", join(work, "bare.json"));
      const [row] = await fleetRows(name);

      if (row) ref = row.ref;
    },
    900_000,
  );

  check("config-profile", async () => {
    // The profile is in no local file this CLI read, so it can only have come from the org.
    expect((await stateRecord()).config?.profile).toMatchObject({ name: profile, source: "org" });
    await checkSize();
  });

  check("config-env", async () => {
    await checkEnv();
  });

  check("fleet-record", async () => {
    const rows = await fleetRows(name);
    expect(rows).toHaveLength(1);
    const [row] = rows;

    expect(row?.provider).toBe(provider);
    expect(row?.status).toBe("running");
    expect(row?.archivedAt).toBeNull();
    // A record the CLI claimed before the provider call and confirmed after it, seen just now.
    expect(Date.now() - Date.parse(row?.createdAt ?? "")).toBeLessThan(20 * 60_000);
    expect(Date.now() - Date.parse(row?.lastSeenAt ?? "")).toBeLessThan(20 * 60_000);
  });

  check(
    "rm",
    async () => {
      ok(await clis.get("first")!.run(["rm", name]), `rm ${name}`);
      removed = true;
    },
    300_000,
  );

  check("fleet-removed", async () => {
    // rm deletes the Cloud record: the sandbox leaves the org's fleet and its name is free again.
    // (The list of ended sandboxes is for people only; an org token cannot read it.)
    if (!removed) throw new Error(`${name} was not removed`);
    expect(await fleetRows(name)).toEqual([]);

    const response = await fetch(
      `${cloudUrl}/api/orgs/${orgId}/state/sandbox/${encodeURIComponent(ref)}`,
      { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) },
    );

    await response.body?.cancel();
    expect(response.status).toBe(404);
  });

  check("board-mint", async () => {
    const pusher = clis.get("push")!;

    const boards = z
      .object({
        boards: z.array(z.object({ name: z.string(), source: z.string(), state: z.string() })),
      })
      .parse(data((await pusher.json(["board", "ls", "--server", "cloud"])).envelope, "board ls"))
      .boards.filter((row) => row.source === "cloud" && row.state === "active");

    // An existing board: the smoke never creates one (boards count against the org's plan).
    board = process.env.SMOKE_BOARD || boards[0]?.name || "";

    if (!boards.some((row) => row.name === board))
      throw new Error(
        `no active org board ${board || "at all"} to mint a token on (${boards.length} active)`,
      );
    info.set("board", board);

    const { envelope } = await pusher.json(
      ["board", "token", "mint", agent, "--board", board, "--ttl", "10m"],
      true,
    );

    minted = z
      .object({ id: z.string(), token: z.string().min(1), url: z.string().min(1) })
      .parse(data(envelope, "board token mint"));
    scrubber.add(minted.token);
  });

  check("board-post", async () => {
    if (!minted) throw new Error("no token was minted");

    // The agent's own environment, as `create --board` gives a sandbox: no org token at all.
    const asAgent = await cli("agent", join(work, "bare.json"), {
      BEACHSIDE_TOKEN: "",
      BEACHBAR_URL: minted.url,
      BEACHBAR_TOKEN: minted.token,
    });

    const posted = z
      .object({ message: z.looseObject({ id: z.union([z.string(), z.number()]) }) })
      .loose()
      .parse(
        data(
          (await asAgent.json(["board", "post", `provider smoke ${runId}: cloud identity check`]))
            .envelope,
          "board post",
        ),
      );

    postedId = String(posted.message.id);

    const thread = JSON.stringify(
      data((await asAgent.json(["board", "read", `#${postedId}`])).envelope, "board read"),
    );

    expect(thread).toContain(`provider smoke ${runId}`);
    expect(thread).toContain(agent);
  });

  check("board-revoke", async () => {
    if (!minted) throw new Error("no token was minted");
    const pusher = clis.get("push")!;

    data(
      (await pusher.json(["board", "token", "revoke", minted.id, "--board", board])).envelope,
      "board token revoke",
    );
    revoked = true;

    const tokens = z
      .array(z.object({ id: z.string(), revokedAt: z.number().nullable() }).loose())
      .safeParse(
        data(
          (await pusher.json(["board", "token", "ls", "--board", board])).envelope,
          "board token ls",
        ),
      );

    // A revoked token is either gone from the list or marked revoked.
    const row = tokens.success ? tokens.data.find((token) => token.id === minted!.id) : undefined;

    if (row) expect(row.revokedAt).not.toBeNull();
  });

  check("board-rejected", async () => {
    if (!minted) throw new Error("no token was minted");
    const asAgent = clis.get("agent")!;

    const { run, envelope } = await asAgent.json([
      "board",
      "post",
      `provider smoke ${runId}: after revoke`,
    ]);

    expect(envelope.ok).toBe(false);
    expect(run.code).not.toBe(0);
    info.set("rejected", envelope.ok ? "-" : envelope.error.code);
  });
});
