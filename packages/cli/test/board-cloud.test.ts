import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeProviderServer } from "@beachside-internal/provider-fake/server";
import { hostedBoardUrl, sameOrg } from "../src/board-cloud";
import { adminKey, ownerToken, startFakeBoard } from "./fake-board";
import { runCli } from "./run-cli";

// `beachside board` and `create --board` while signed in: the org's boards through a stand-in
// Beachside Cloud, with the board itself served by the fake beachbar Worker.

const providerToken = "local-test-token-12345";
const sessionToken = "cloud-session-token-0123456789abcdef";
const apiToken = `bst_${"a".repeat(40)}`;
let agentToken = `bbr_${"g".repeat(43)}`;
let agentTokenCounter = 0;
const humanToken = `bbr_${"h".repeat(43)}`;
const agentTokenId = "tok_agentagentag";
const humanTokenId = "tok_humanhumanhu";
const boardId = "b_aaaaaaaaaaaaaaaaaaaa";
const fixture = join(import.meta.dir, "fake-adapter.ts");

let root: string;
let dir: string;
let provider: Awaited<ReturnType<typeof startFakeProviderServer>>;
let board: Awaited<ReturnType<typeof startFakeBoard>>;
let cloud: ReturnType<typeof Bun.serve>;
let revokeGone = false;

/** Boards a test created through the stand-in cloud. */
const created = new Set<string>();

/** Where the cloud says the board is served, when a test moves it. */
let servedAt: string | null = null;

type Call = { method: string; path: string; auth: string | null; body: unknown };

const calls: Call[] = [];

const info = { id: boardId, name: "fix-auth", createdAt: 1, archivedAt: null };

function token(id: string, agent: string, role: string) {
  return { id, agent, role, createdAt: 1, expiresAt: Date.UTC(2030, 0, 1), revokedAt: null };
}

function failure(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "beachside-board-cloud-")));
  provider = await startFakeProviderServer({
    hostname: "127.0.0.1",
    port: 0,
    statePath: join(root, "fake.json"),
    token: providerToken,
    testMode: true,
  });
  board = await startFakeBoard();

  cloud = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const auth = request.headers.get("authorization");
      const text = await request.text();
      const body: unknown = text ? JSON.parse(text) : null;

      calls.push({ method: request.method, path: pathname, auth, body });

      if (auth !== `Bearer ${sessionToken}` && auth !== `Bearer ${apiToken}`)
        return failure(401, "unauthenticated", "Sign in to continue.");

      if (pathname === "/api/token")
        return Response.json({
          org: { id: "org_alpha", slug: "alpha-labs", name: "Alpha Labs" },
          role: "developer",
          name: "ci",
        });

      const base = "/api/orgs/org_alpha/boards";

      if (!pathname.startsWith(base)) return failure(404, "not_found", "No such org.");
      const rest = pathname.slice(base.length);
      const route = `${request.method} ${rest}`;

      if (route === "GET ")
        return Response.json({
          orgId: "org_alpha",
          status: "active",
          tier: "free",
          plan: null,
          usage: null,
          boards: [{ ...info, activity: null, messages: 12, reads: 340 }],
          url: new URL(board.hostedUrl("alpha", boardId)).origin,
        });

      if (route === "GET /usage")
        return Response.json({
          orgId: "org_alpha",
          tier: "free",
          plan: {
            messages: 2000,
            reads: 100_000,
            guardChecks: 0,
            boards: 2,
            retentionDays: 15,
            cycleAnchor: 0,
          },
          usage: {
            totals: { messages: 12, reads: 340, guardChecks: 0 },
            period: { startsAt: Date.UTC(2026, 11, 1), endsAt: Date.UTC(2027, 0, 1) },
          },
        });

      if (route === "POST ") {
        // SAFETY: the CLI sends { name }.
        const { name } = body as { name: string };

        created.add(name);

        return Response.json({ ...info, id: "b_bbbbbbbbbbbbbbbbbbbb", name }, { status: 201 });
      }

      const match = /^\/([^/]+)(\/.*)?$/.exec(rest);
      const key = match?.[1];
      const tail = match?.[2] ?? "";

      if (key !== "fix-auth" && key !== boardId && !(key && created.has(key)))
        return failure(404, "board_not_found", "There is no such board.");

      if (request.method === "GET" && tail === "")
        return Response.json({
          orgId: "org_alpha",
          board: info,
          me: { name: "u.riley", role: "owner" },
          people: [{ name: "u.riley", displayName: "Riley Chen" }],
          url: servedAt ?? board.hostedUrl("alpha", boardId),
        });

      if (request.method === "PATCH" && tail === "/settings") {
        // SAFETY: the CLI sends a settings patch.
        const patch = body as { staleMinutes?: number; workerTasks?: boolean; guard?: object };

        return Response.json({
          staleMinutes: patch.staleMinutes ?? 15,
          workerTasks: patch.workerTasks ?? false,
          guard: {
            mode: "off",
            checks: ["secret", "injection"],
            threshold: 0.7,
            onError: "allow",
            ...patch.guard,
          },
        });
      }

      if (request.method === "POST" && tail === "/archive")
        return Response.json({ ...info, archivedAt: 2 });

      if (request.method === "DELETE" && tail === "") return new Response(null, { status: 204 });

      if (request.method === "GET" && tail === "/tokens")
        return Response.json([token(agentTokenId, "worker-1", "worker")]);

      if (request.method === "POST" && tail === "/tokens") {
        const url = board.hostedUrl("alpha", boardId);

        // SAFETY: the CLI sends a human or an agent mint body.
        const input = body as { kind?: string; agent: string; role: string };

        if (input.kind === "human") {
          if (auth === `Bearer ${apiToken}`)
            return failure(403, "forbidden", "Only a signed-in person can sign in to a board.");

          return Response.json(
            { ...token(humanTokenId, "u.riley", "owner"), token: humanToken, url },
            { status: 201 },
          );
        }

        return Response.json(
          { ...token(agentTokenId, input.agent, input.role), token: agentToken, url },
          { status: 201 },
        );
      }

      const revoke = /^\/tokens\/(tok_[a-z]+)$/.exec(tail);

      if (request.method === "DELETE" && revoke) {
        if (revokeGone) return failure(404, "token_not_found", "There is no such token.");

        return Response.json({ ...token(revoke[1]!, "worker-1", "worker"), revokedAt: 3 });
      }

      return failure(404, "not_found", `No route ${route}`);
    },
  });
});

afterAll(async () => {
  await provider.stop(true);
  await board.stop();
  await cloud.stop(true);
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await fetch(new URL("/_test/reset", provider.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${providerToken}`, "Content-Type": "application/json" },
    body: "{}",
  });
  board.reset();
  calls.length = 0;
  revokeGone = false;
  servedAt = null;
  created.clear();
  dir = await mkdtemp(join(root, "case-"));
  // `registerSecret` in `src/output.ts` keeps a process-wide redaction set. Rotate `agentToken`
  // per test so a token passed into a sandbox env in an earlier in-process run does not cause a
  // later `board token mint` or `board mcp` test to redact its own newly minted token output.
  agentToken = `bbr_${String(++agentTokenCounter).padStart(43, "g")}`;
  await writeConfig("org_alpha");
});

async function writeConfig(org: string | null) {
  await writeFile(
    join(dir, "beachside.json"),
    JSON.stringify({
      default: "fake",
      profiles: { fake: { module: fixture, export: "fake" } },
      ...(org !== undefined && {
        cloud: {
          url: cloud.url.origin,
          token: sessionToken,
          ...(org && { org }),
          reporting: false,
        },
      }),
    }),
  );
}

async function signOut() {
  await writeFile(
    join(dir, "beachside.json"),
    JSON.stringify({ default: "fake", profiles: { fake: { module: fixture, export: "fake" } } }),
  );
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
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      BEACHBAR_CONFIG: join(dir, "beachbar.json"),
      NO_PROXY: "127.0.0.1,localhost",
      ...env,
    },
  });

  // The person's session token and the cloud credentials never reach the terminal.
  for (const secret of [sessionToken, apiToken, humanToken]) {
    expect(stdout).not.toContain(secret);
    expect(stderr).not.toContain(secret);
  }

  return { code, stdout, stderr };
}

function cloudCalls(): string[] {
  return calls.map((call) => `${call.method} ${call.path}`);
}

async function sandboxEnv(): Promise<Record<string, string>> {
  const response = await fetch(new URL("/_test/state", provider.url), {
    headers: { Authorization: `Bearer ${providerToken}` },
  });

  // SAFETY: the fake provider's test state endpoint returns this shape.
  const { resources } = (await response.json()) as {
    resources: { state: string; env?: Record<string, string> }[];
  };

  return resources.find((resource) => resource.state === "running")?.env ?? {};
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

const tokens = "/api/orgs/org_alpha/boards/fix-auth/tokens";

test("create --board mints on the org board, records it, and rm revokes it there", async () => {
  const created = await cli([
    "create",
    "--name",
    "worker-1",
    "--prepared",
    "fake-starter",
    "--ttl",
    "2h",
    "--board",
    "fix-auth",
    "--board-role",
    "lead",
    "--json",
  ]);

  expect(created.code, created.stderr).toBe(0);
  expect(created.stdout).not.toContain(agentToken);
  expect(calls.find((call) => call.path === tokens)).toMatchObject({
    method: "POST",
    auth: `Bearer ${sessionToken}`,
    body: { agent: "worker-1", role: "lead", ttlSeconds: 7200 },
  });

  expect(await sandboxEnv()).toMatchObject({
    BEACHBAR_URL: board.hostedUrl("alpha", boardId),
    BEACHBAR_TOKEN: agentToken,
  });

  const record = JSON.parse(
    await readFile(join(dir, "state", "sandboxes", "worker-1.json"), "utf8"),
  );

  expect(record.board).toEqual({
    board: "fix-auth",
    url: board.hostedUrl("alpha", boardId),
    tokenId: agentTokenId,
    agent: "worker-1",
    role: "lead",
    expiresAt: "2030-01-01T00:00:00.000Z",
  });

  // Nothing about the board is saved on this machine.
  expect(await exists(join(dir, "beachbar.json"))).toBe(false);
  expect(await exists(join(dir, ".config", "beachbar"))).toBe(false);

  const removed = await cli(["rm", "worker-1"]);

  expect(removed.code, removed.stderr).toBe(0);
  expect(cloudCalls().at(-1)).toBe(
    `DELETE /api/orgs/org_alpha/boards/${boardId}/tokens/${agentTokenId}`,
  );
  expect(board.calls).toEqual([]);
});

test("create --board refuses a person's name and an org board that does not exist", async () => {
  const person = await cli([
    "create",
    "--name",
    "w",
    "--board",
    "fix-auth",
    "--board-agent",
    "u.riley",
  ]);

  expect(person.code).toBe(2);
  expect(person.stderr).toContain("names starting with u. are for people");

  const missing = await cli(["create", "--name", "w", "--board", "nope"]);

  expect(missing.code).toBe(3);
  expect(missing.stderr).toContain("There is no such board.");
  expect(missing.stderr).toContain("beachside board ls");
  expect(await sandboxEnv()).toEqual({});
});

test("create --board --create-board makes a missing org board first", async () => {
  const made = await cli([
    "create",
    "--name",
    "w",
    "--prepared",
    "fake-starter",
    "--board",
    "fresh",
    "--create-board",
    "--json",
  ]);

  expect(made.code, made.stderr).toBe(0);
  expect(cloudCalls()).toEqual([
    "POST /api/orgs/org_alpha/boards/fresh/tokens",
    "POST /api/orgs/org_alpha/boards",
    "POST /api/orgs/org_alpha/boards/fresh/tokens",
  ]);
  expect(await sandboxEnv()).toMatchObject({ BEACHBAR_TOKEN: agentToken });

  const flagAlone = await cli(["create", "--name", "w2", "--create-board"]);

  expect(flagAlone.code).toBe(2);
  expect(flagAlone.stderr).toContain("--create-board needs --board");
});

test("a recorded org board token is revoked only through the org that issued it", async () => {
  const make = (name: string) =>
    cli(["create", "--name", name, "--prepared", "fake-starter", "--board", "fix-auth"]);

  expect((await make("a")).code).toBe(0);
  await signOut();

  const signedOut = await cli(["rm", "a"]);

  expect(signedOut.code, signedOut.stderr).toBe(0);
  expect(signedOut.stderr).toContain("not signed in");
  expect(signedOut.stderr).toContain(`beachside board token revoke ${agentTokenId}`);

  await writeConfig("org_alpha");
  expect((await make("b")).code).toBe(0);
  await writeConfig("org_beta");
  calls.length = 0;

  const otherOrg = await cli(["rm", "b"]);

  expect(otherOrg.stderr).toContain("belongs to another Beachside Cloud org");
  expect(cloudCalls()).toEqual([]);

  await writeConfig("org_alpha");
  expect((await make("c")).code).toBe(0);
  revokeGone = true;

  const gone = await cli(["rm", "c"]);

  expect(gone.code).toBe(0);
  expect(gone.stderr).not.toContain("could not revoke");
});

test("a recorded org board token is not revoked through another Beachside Cloud", async () => {
  expect(
    (await cli(["create", "--name", "d", "--prepared", "fake-starter", "--board", "fix-auth"]))
      .code,
  ).toBe(0);
  // The same org and board id, served by another Cloud's beachbar.
  servedAt = `https://boards.staging.example/v1/t/alpha/b/${boardId}`;
  calls.length = 0;

  const moved = await cli(["rm", "d"]);

  expect(moved.stderr).toContain("the active Beachside Cloud");
  expect(moved.stderr).toContain("beachside board token revoke");
  expect(cloudCalls()).toEqual([`GET /api/orgs/org_alpha/boards/${boardId}`]);
});

test("board help needs no org, and an agent command finds its board from BEACHBAR_BOARD", async () => {
  await writeConfig(null);

  const help = await cli(["board", "help"]);

  expect(help.code, help.stderr).toBe(0);

  await writeConfig("org_alpha");
  calls.length = 0;

  const agents = await cli(["board", "agents", "--json"], { BEACHBAR_BOARD: "fix-auth" });

  expect(agents.code, agents.stderr).toBe(0);
  expect(board.calls.at(-1)).toMatchObject({ path: "/agents", auth: `Bearer ${humanToken}` });
  expect(cloudCalls()).toEqual([`POST ${tokens}`, `DELETE ${tokens}/${humanTokenId}`]);
});

test("board management words call the cloud API", async () => {
  const listed = await cli(["board", "ls"]);

  expect(listed.code, listed.stderr).toBe(0);
  expect(listed.stdout).toContain("fix-auth");
  expect(listed.stdout).toContain(boardId);

  const json = await cli(["board", "ls", "--json"]);

  expect(JSON.parse(json.stdout)).toMatchObject({
    ok: true,
    data: { boards: [{ name: "fix-auth", messages: 12 }] },
  });

  const shown = await cli(["board", "show", "fix-auth"]);

  expect(shown.stdout).toContain("you    u.riley (owner)");

  const usage = await cli(["board", "usage"]);

  expect(usage.stdout).toContain("messages     12 of 2000");

  expect((await cli(["board", "create", "new-one"])).stdout).toContain("created board new-one");
  expect((await cli(["board", "archive", "fix-auth"])).stdout).toContain("archived fix-auth");

  const unconfirmed = await cli(["board", "rm", "fix-auth"]);

  expect(unconfirmed.code).toBe(2);
  expect((await cli(["board", "rm", "fix-auth", "--yes"])).stdout).toContain("deleted fix-auth");

  expect(cloudCalls()).toEqual([
    "GET /api/orgs/org_alpha/boards",
    "GET /api/orgs/org_alpha/boards",
    "GET /api/orgs/org_alpha/boards/fix-auth",
    "GET /api/orgs/org_alpha/boards/usage",
    "POST /api/orgs/org_alpha/boards",
    "POST /api/orgs/org_alpha/boards/fix-auth/archive",
    "DELETE /api/orgs/org_alpha/boards/fix-auth",
  ]);
  expect(calls[4]?.body).toEqual({ name: "new-one" });
  expect(board.calls).toEqual([]);
});

test("board token mint, ls and revoke work on the org board", async () => {
  const minted = await cli([
    "board",
    "token",
    "mint",
    "agent-7",
    "--board",
    "fix-auth",
    "--role",
    "observer",
    "--ttl",
    "1d",
  ]);

  expect(minted.code, minted.stderr).toBe(0);
  expect(minted.stdout).toContain(`export BEACHBAR_URL=${board.hostedUrl("alpha", boardId)}`);
  expect(minted.stdout).toContain(`export BEACHBAR_TOKEN=${agentToken}`);
  expect(calls[0]?.body).toEqual({ agent: "agent-7", role: "observer", ttlSeconds: 86_400 });

  const listed = await cli(["board", "token", "ls"], { BEACHBAR_BOARD: "fix-auth" });

  expect(listed.code, listed.stderr).toBe(0);
  expect(listed.stdout).toContain(agentTokenId);

  const revoked = await cli(["board", "token", "revoke", agentTokenId, "--board", "fix-auth"]);

  expect(revoked.code, revoked.stderr).toBe(0);
  expect(cloudCalls()).toEqual([
    `POST ${tokens}`,
    `GET ${tokens}`,
    `DELETE ${tokens}/${agentTokenId}`,
  ]);

  for (const [args, message] of [
    [["board", "token", "ls"], "needs a board"],
    [["board", "token", "mint", "a", "--board", "fix-auth", "--ttl", "never"], "always expire"],
    [
      ["board", "token", "mint", "a", "--board", "fix-auth", "--role", "owner"],
      "not an agent role",
    ],
  ] as const) {
    const refused = await cli([...args]);

    expect(refused.code, refused.stderr).toBe(2);
    expect(refused.stderr).toContain(message);
  }

  const unknown = await cli(["board", "token", "ls", "--board", "fix-auth", "--server", "prod"]);

  expect(unknown.code).toBe(3);
  expect(unknown.stderr).toContain("No self-hosted beachbar server named prod");
});

test("board tui and agent commands run as the person, and the session token is revoked after", async () => {
  // The fake board answers no watch call; what matters is the board and token beachbar used.
  await cli(["board", "tui", "fix-auth", "--once"]);

  expect(calls[0]).toMatchObject({ method: "POST", path: tokens, body: { kind: "human" } });
  expect(board.calls[0]).toMatchObject({ auth: `Bearer ${humanToken}` });
  expect(cloudCalls().at(-1)).toBe(`DELETE ${tokens}/${humanTokenId}`);

  calls.length = 0;

  const agents = await cli(["board", "agents", "--board", "fix-auth", "--json"]);

  expect(agents.code, agents.stderr).toBe(0);
  expect(JSON.parse(agents.stdout)).toMatchObject({ ok: true, data: [] });
  expect(board.calls.at(-1)).toMatchObject({
    method: "GET",
    path: "/agents",
    auth: `Bearer ${humanToken}`,
  });
  expect(cloudCalls()).toEqual([`POST ${tokens}`, `DELETE ${tokens}/${humanTokenId}`]);
  expect(await exists(join(dir, "beachbar.json"))).toBe(false);

  const unnamed = await cli(["board", "tui"]);

  expect(unnamed.code).toBe(2);
  expect(unnamed.stderr).toContain("--board <name>");
});

test("an org API token manages boards but cannot act as a person", async () => {
  await signOut();

  const listed = await cli(["board", "ls"], { BEACHSIDE_TOKEN: apiToken });

  expect(listed.code, listed.stderr).toBe(0);

  calls.length = 0;

  const refused = await cli(["board", "tui", "fix-auth"], { BEACHSIDE_TOKEN: apiToken });

  expect(refused.code).toBe(5);
  expect(refused.stderr).toContain("beachside login");
  // Only the token's own org lookup: no session token is asked for.
  expect(cloudCalls()).toEqual(["GET /api/token"]);
});

test("board set and guard change the org board's settings through the cloud", async () => {
  const set = await cli([
    "board",
    "set",
    "--stale",
    "30m",
    "--worker-tasks",
    "on",
    "--board",
    "fix-auth",
  ]);

  expect(set.code, set.stderr).toBe(0);
  expect(set.stdout).toContain("after 30 min");
  expect(calls.at(-1)).toMatchObject({
    method: "PATCH",
    path: "/api/orgs/org_alpha/boards/fix-auth/settings",
    body: { staleMinutes: 30, workerTasks: true },
  });

  const guard = await cli(
    ["board", "guard", "enforce", "--checks", "secret", "--on-error", "block"],
    { BEACHBAR_BOARD: "fix-auth" },
  );

  expect(guard.code, guard.stderr).toBe(0);
  expect(calls.at(-1)).toMatchObject({
    body: { guard: { mode: "enforce", checks: ["secret"], onError: "block" } },
  });

  const bad = await cli(["board", "guard", "loud", "--board", "fix-auth"]);

  expect(bad.code).toBe(2);
});

test("words with no org board equivalent fail and say so", async () => {
  const renew = await cli(["board", "token", "renew", agentTokenId, "--board", "fix-auth"]);

  expect(renew.code, renew.stderr).toBe(4);
  expect(renew.stderr).toContain("no equivalent for Beachside Cloud org boards");

  const login = await cli(["board", "login"]);

  expect(login.code).toBe(4);
  expect(login.stderr).toContain("beachside board server add");
  expect(calls).toEqual([]);
  expect(board.calls).toEqual([]);
});

test("board use saves only the board's name, and later commands use it", async () => {
  const used = await cli(["board", "use", "fix-auth"]);

  expect(used.code, used.stderr).toBe(0);
  expect(JSON.parse(await readFile(join(dir, "beachside.json"), "utf8")).board).toEqual({
    defaultBoard: "fix-auth",
  });

  const listed = await cli(["board", "token", "ls"]);

  expect(listed.code, listed.stderr).toBe(0);
  expect(cloudCalls()).toEqual([`GET /api/orgs/org_alpha/boards/fix-auth`, `GET ${tokens}`]);

  const missing = await cli(["board", "use", "no-such-board"]);

  expect(missing.code).toBe(3);

  const ls = await cli(["board", "ls", "--json"]);

  expect(JSON.parse(ls.stdout).data.boards).toEqual([
    expect.objectContaining({ name: "fix-auth", source: "cloud", current: true }),
  ]);
});

test("board mcp mints an agent token and prints a ready .mcp.json", async () => {
  const mcp = await cli([
    "board",
    "mcp",
    "reviewer",
    "--board",
    "fix-auth",
    "--role",
    "observer",
    "--ttl",
    "8h",
    "--json",
  ]);

  expect(mcp.code, mcp.stderr).toBe(0);
  const { data } = JSON.parse(mcp.stdout);
  const url = board.hostedUrl("alpha", boardId);

  expect(data.mcpJson.mcpServers.beachbar).toEqual({
    type: "http",
    url: `${url}/mcp`,
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  expect(data.env).toEqual({ BEACHBAR_URL: url, BEACHBAR_TOKEN: agentToken });
  expect(calls[0]?.body).toEqual({ agent: "reviewer", role: "observer", ttlSeconds: 28_800 });

  const plain = await cli(["board", "mcp", "--board", "fix-auth"]);

  expect(plain.code, plain.stderr).toBe(0);
  expect(plain.stdout).toContain("Bearer $BEACHBAR_TOKEN");
});

test("an agent's own board token wins for board operations, and Cloud still mints for workers", async () => {
  const lead = `bbr_${"l".repeat(43)}`;

  const own = {
    BEACHBAR_URL: board.url("b_lead"),
    BEACHBAR_TOKEN: lead,
    BEACHBAR_BOARD: "fix-auth",
  };

  const agents = await cli(["board", "agents", "--json"], own);

  expect(agents.code, agents.stderr).toBe(0);
  expect(board.calls.at(-1)).toMatchObject({ path: "/agents", auth: `Bearer ${lead}` });
  expect(calls).toEqual([]);

  const minted = await cli(["board", "token", "mint", "worker-1", "--board", "fix-auth"], own);

  expect(minted.code, minted.stderr).toBe(0);
  expect(cloudCalls()).toEqual([`POST ${tokens}`]);
});

test("a self-hosted server works beside a Cloud sign-in, without logging out", async () => {
  const env = { BEACHBAR_ADMIN_KEY: adminKey };
  const origin = new URL(board.url("b_x")).origin;

  const added = await cli(
    ["board", "server", "add", "local", "--url", origin, "--admin-key", "env:BEACHBAR_ADMIN_KEY"],
    env,
  );

  expect(added.code, added.stderr).toBe(0);

  const created = await cli(["board", "create", "test", "--server", "local"], env);

  expect(created.code, created.stderr).toBe(0);

  const config = JSON.parse(await readFile(join(dir, "beachside.json"), "utf8"));

  expect(config.board.servers.local).toEqual({ url: origin, adminKey: "env:BEACHBAR_ADMIN_KEY" });
  expect(config.board.saved.test).toMatchObject({
    server: "local",
    url: board.url("b_test"),
    agent: "owner",
  });
  // Signed in, a self-hosted board never becomes the default by itself.
  expect(config.board.default).toBeUndefined();

  const listed = await cli(
    ["board", "token", "ls", "--board", "test", "--server", "local", "--json"],
    env,
  );

  expect(listed.code, listed.stderr).toBe(0);
  expect(board.calls.at(-1)).toMatchObject({ path: "/tokens", auth: `Bearer ${ownerToken}` });

  const ls = await cli(["board", "ls", "--json"], env);
  const sources = JSON.parse(ls.stdout).data.boards.map((row: { source: string }) => row.source);

  expect(sources).toEqual(["cloud", "local"]);

  // Cloud is still the default, so the org's board is reached as before.
  calls.length = 0;
  expect((await cli(["board", "token", "ls", "--board", "fix-auth"], env)).code).toBe(0);
  expect(cloudCalls()).toEqual([`GET ${tokens}`]);

  const removed = await cli(["board", "rm", "test", "--server", "local", "--yes"], env);

  expect(removed.code, removed.stderr).toBe(0);
  expect(
    JSON.parse(await readFile(join(dir, "beachside.json"), "utf8")).board.saved,
  ).toBeUndefined();
});

test("a self-hosted board stays on its server: use, ls --server cloud and server rm", async () => {
  const env = { BEACHBAR_ADMIN_KEY: adminKey };
  const origin = new URL(board.url("b_x")).origin;
  const read = async () => JSON.parse(await readFile(join(dir, "beachside.json"), "utf8")).board;

  await cli(
    ["board", "server", "add", "prod", "--url", origin, "--admin-key", "env:BEACHBAR_ADMIN_KEY"],
    env,
  );
  expect((await cli(["board", "create", "api-backend", "--server", "prod"], env)).code).toBe(0);

  const used = await cli(["board", "use", "api-backend", "--server", "prod"], env);

  expect(used.code, used.stderr).toBe(0);
  expect(await read()).toMatchObject({ default: "prod", defaultBoard: "api-backend" });

  const cloudOnly = await cli(["board", "ls", "--server", "cloud", "--json"], env);

  const sources = JSON.parse(cloudOnly.stdout).data.boards.map(
    (row: { source: string }) => row.source,
  );

  expect(sources).toEqual(["cloud"]);

  const refused = await cli(["board", "server", "rm", "prod"], env);

  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain("api-backend");

  expect((await cli(["board", "server", "rm", "prod", "--yes"], env)).code).toBe(0);

  const after = await read();

  expect(after.servers).toBeUndefined();
  expect(after.saved).toBeUndefined();
  expect(after.default).toBeUndefined();
  expect(after.defaultBoard).toBeUndefined();
});

test("a server URL edited to plain http is refused before any key is sent", async () => {
  await writeFile(
    join(dir, "beachside.json"),
    JSON.stringify({
      board: {
        servers: { prod: { url: "http://bar.example.com", adminKey: "env:BEACHBAR_ADMIN_KEY" } },
      },
    }),
  );

  const result = await cli(["board", "usage", "--server", "prod"], {
    BEACHBAR_ADMIN_KEY: adminKey,
  });

  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("not HTTPS");
  expect(board.calls).toEqual([]);
});

test("signed in without an active org is an error, not a fallback to beachbar's config", async () => {
  await writeConfig(null);

  const refused = await cli(["board", "ls"]);

  expect(refused.code).toBe(5);
  expect(refused.stderr).toContain("No active Beachside Cloud org");
});

test("hosted board URLs are told apart from self-hosted ones", () => {
  expect(hostedBoardUrl(`https://boards.example.com/v1/t/alpha/b/${boardId}`)).toEqual({
    tenant: "alpha",
    boardId,
  });
  expect(hostedBoardUrl(`https://bar.example.com/v1/b/${boardId}`)).toBeNull();
  expect(hostedBoardUrl("not a url")).toBeNull();
  expect(sameOrg("alpha", "org_alpha")).toBe(true);
  expect(sameOrg("alpha", "org_beta")).toBe(false);
});
