import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

// Each sign-in polls the fake server at its 1 second interval.
setDefaultTimeout(20_000);

const main = join(import.meta.dir, "..", "src", "main.ts");
const sessionToken = "cloud-session-token-0123456789abcdef";

let root: string;
let dir: string;
let cloud: ReturnType<typeof Bun.serve>;
let other: ReturnType<typeof Bun.serve>;

/** How the fake cloud answers the next sign-in: approve after one poll, deny, or let it expire. */
let outcome: "approve" | "deny" | "expire" = "approve";
let polls = 0;
let sandcastleSlug = "sandcastle";
let sessionValid = true;
const seen: { server: string; path: string; auth: string | null }[] = [];

const TokenRequest = z.object({
  name: z.string(),
  role: z.string(),
  expiresInDays: z.number().nullable(),
});

const tokenRequests: z.infer<typeof TokenRequest>[] = [];
const apiSecret = "bst_0123456789abcdefghjkmnpqrstvwxyz012345";

const apiToken = {
  id: "0123456789abcdefghjkmnpqrstvwxy",
  name: "worker",
  role: "developer",
  start: apiSecret.slice(0, 10),
  createdBy: { id: "user_1", name: "Riley Chen" },
  createdAt: "2026-12-10T08:00:00.000Z",
  expiresAt: "2027-03-10T08:00:00.000Z",
  lastUsedAt: null,
};

function me() {
  return {
    user: { id: "user_1", email: "riley@example.com", name: "Riley Chen" },
    orgs: [
      {
        id: "org_personal",
        slug: "rileys-org",
        name: "Riley's Org",
        personal: true,
        role: "owner",
        previousSlugs: [],
        color: "pink",
      },
      {
        id: "org_sandcastle",
        slug: sandcastleSlug,
        name: "Sandcastle Labs",
        personal: false,
        role: "developer",
        previousSlugs: sandcastleSlug === "sandcastle" ? [] : ["sandcastle"],
        color: "aqua",
      },
    ],
  };
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "beachside-cloud-")));
  cloud = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const auth = request.headers.get("authorization");
      seen.push({ server: "cloud", path: pathname, auth });

      if (pathname === "/api/auth/device/code") {
        polls = 0;

        return Response.json({
          device_code: "device-code-secret",
          user_code: "WDJBMJHT",
          verification_uri: `${cloud.url.origin}/sign-in/device`,
          verification_uri_complete: `${cloud.url.origin}/sign-in/device?user_code=WDJBMJHT`,
          expires_in: 600,
          interval: 1,
        });
      }

      if (pathname === "/api/auth/device/token") {
        polls++;

        if (outcome === "deny") return Response.json({ error: "access_denied" }, { status: 400 });

        if (outcome === "expire") return Response.json({ error: "expired_token" }, { status: 400 });

        if (polls < 2) return Response.json({ error: "authorization_pending" }, { status: 400 });
        sessionValid = true;

        return Response.json({ access_token: sessionToken, token_type: "Bearer" });
      }

      if (auth !== `Bearer ${sessionToken}` || !sessionValid)
        return Response.json({ error: { code: "unauthenticated" } }, { status: 401 });

      if (pathname === "/api/me") return Response.json(me());

      if (pathname === "/api/orgs/org_personal/tokens" && request.method === "POST") {
        const body = TokenRequest.parse(await request.json());
        tokenRequests.push(body);

        if (body.name === "lost") return Response.json({ error: {} }, { status: 502 });

        if (body.name === "bare") return Response.json({ secret: apiSecret }, { status: 201 });

        if (body.name === "taken")
          return Response.json(
            { error: { code: "conflict", message: "A token has this name." } },
            { status: 409 },
          );

        return Response.json(
          {
            token: {
              ...apiToken,
              name: body.name,
              role: body.role,
              expiresAt: body.expiresInDays ? apiToken.expiresAt : null,
            },
            secret: apiSecret,
          },
          { status: 201 },
        );
      }

      if (pathname === "/api/orgs/org_personal/tokens")
        return Response.json({ tokens: [apiToken] });

      if (
        pathname === `/api/orgs/org_personal/tokens/${apiToken.id}` &&
        request.method === "DELETE"
      )
        return new Response(null, { status: 204 });

      if (pathname === "/api/auth/sign-out") {
        sessionValid = false;

        return Response.json({ success: true });
      }

      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
  });

  other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push({
        server: "other",
        path: new URL(request.url).pathname,
        auth: request.headers.get("authorization"),
      });

      return Response.json({ error: "nope" }, { status: 500 });
    },
  });
});

afterAll(async () => {
  await cloud.stop(true);
  await other.stop(true);
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  outcome = "approve";
  sandcastleSlug = "sandcastle";
  sessionValid = true;
  seen.length = 0;
  tokenRequests.length = 0;
  dir = await mkdtemp(join(root, "case-"));
});

async function cli(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(["bun", main, ...args], {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "",
      BEACHSIDE_TELEMETRY: "0",
      HOME: dir,
      BEACHSIDE_STATE_DIR: join(dir, "state"),
      BEACHSIDE_CLOUD_URL: cloud.url.origin,
      NO_PROXY: "127.0.0.1,localhost",
      ...env,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  // The session token never reaches the terminal, whatever the command.
  expect(stdout).not.toContain(sessionToken);
  expect(stderr).not.toContain(sessionToken);

  return { code, stdout, stderr };
}

function configPath() {
  return join(dir, ".config", "beachside", "beachside.json");
}

async function config() {
  return JSON.parse(await readFile(configPath(), "utf8"));
}

test("login prints the address and code, waits for approval and keeps the session in beachside.json", async () => {
  const login = await cli(["login", "--no-browser"]);

  expect(login.code).toBe(0);
  expect(login.stderr).toContain(`open ${cloud.url.origin}/sign-in/device`);
  expect(login.stderr).toContain("WDJB-MJHT");
  expect(login.stdout).toContain("signed in to");
  expect(login.stdout).toContain("current org: Riley's Org (rileys-org), owner");
  expect((await config()).cloud).toEqual({
    url: cloud.url.origin,
    token: sessionToken,
    org: "org_personal",
    orgSlug: "rileys-org",
  });
  expect((await stat(configPath())).mode & 0o777).toBe(0o600);
  expect(seen.find((call) => call.path === "/api/auth/device/token")?.auth).toBeNull();
});

test("login --json prints the code as data, then the result", async () => {
  const login = await cli(["login", "--json"]);

  const [pending, done] = login.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  expect(pending).toMatchObject({
    ok: true,
    data: {
      state: "pending",
      userCode: "WDJB-MJHT",
      verificationUri: `${cloud.url.origin}/sign-in/device`,
      verificationUriComplete: `${cloud.url.origin}/sign-in/device?user_code=WDJBMJHT`,
    },
  });
  expect(done).toMatchObject({
    ok: true,
    data: { state: "signed_in", user: { email: "riley@example.com" }, store: "config" },
  });
});

test("a denied or expired code leaves the CLI signed out", async () => {
  outcome = "deny";
  const denied = await cli(["login", "--no-browser"]);

  expect(denied.code).toBe(5);
  expect(denied.stderr).toContain("denied");

  outcome = "expire";
  const expired = await cli(["login", "--no-browser"]);

  expect(expired.code).toBe(5);
  expect(expired.stderr).toContain("expired");
  await expect(readFile(configPath(), "utf8")).rejects.toThrow();
});

test("whoami shows the account, org and role, and fails clearly when signed out or expired", async () => {
  const before = await cli(["whoami"]);

  expect(before.code).toBe(5);
  expect(before.stderr).toContain("Not signed in to Beachside Cloud");
  expect(before.stderr).toContain("beachside login");

  await cli(["login", "--no-browser"]);
  const who = await cli(["whoami", "--json"]);

  expect(who.code).toBe(0);
  expect(JSON.parse(who.stdout).data).toEqual({
    url: cloud.url.origin,
    user: { id: "user_1", email: "riley@example.com", name: "Riley Chen" },
    org: { id: "org_personal", slug: "rileys-org", name: "Riley's Org", role: "owner" },
    traces: {
      enabled: false,
      source: "local_state",
      reason: "local state store",
      endpoint: null,
      host: null,
    },
  });

  sessionValid = false;
  const expired = await cli(["whoami"]);

  expect(expired.code).toBe(5);
  expect(expired.stderr).toContain("expired or was signed out");
});

test("login warns when local FsStateStore has existing records and state.kind is not fs", async () => {
  const localDir = join(dir, ".config", "beachside", "state");
  await mkdir(join(localDir, "sandboxes"), { recursive: true });
  await mkdir(join(localDir, "snapshots"), { recursive: true });
  await writeFile(join(localDir, "sandboxes", "dev.json"), "{}");
  await writeFile(join(localDir, "snapshots", "snap-1.json"), "{}");

  const login = await cli(["login", "--no-browser"], { BEACHSIDE_STATE_DIR: "" });

  expect(login.code).toBe(0);
  expect(login.stdout).toContain("found 1 sandbox, 1 snapshot in local state");
  expect(login.stdout).toContain("Beachside Cloud is now the active state store");
  expect(login.stdout).toContain("--state-dir");
  expect(login.stdout).toContain('"state": { "kind": "fs" }');

  // When BEACHSIDE_STATE_DIR keeps local state active, no warning is printed.
  const loginEnvDir = await cli(["login", "--no-browser"]);
  expect(loginEnvDir.code).toBe(0);
  expect(loginEnvDir.stdout).not.toContain("Beachside Cloud is now the active state store");

  // When state.kind is explicitly "fs", no warning is printed.
  const saved = await config();
  await writeFile(configPath(), JSON.stringify({ ...saved, state: { kind: "fs" } }));

  const loginFs = await cli(["login", "--no-browser"], { BEACHSIDE_STATE_DIR: "" });
  expect(loginFs.code).toBe(0);
  expect(loginFs.stdout).not.toContain("Beachside Cloud is now the active state store");
});

test("signing in again keeps the reporting opt-out", async () => {
  await cli(["login", "--no-browser"]);
  const saved = await config();

  await writeFile(
    configPath(),
    JSON.stringify({ ...saved, cloud: { ...saved.cloud, reporting: false } }),
  );
  await cli(["login", "--no-browser"]);

  expect((await config()).cloud.reporting).toBe(false);
});

test("org use stores the org's id, so a rename does not break it", async () => {
  await cli(["login", "--no-browser"]);

  const missing = await cli(["org", "use", "nowhere"]);

  expect(missing.code).toBe(3);

  expect((await cli(["org", "use", "sandcastle"])).code).toBe(0);
  expect((await config()).cloud.org).toBe("org_sandcastle");

  sandcastleSlug = "castle";
  const list = await cli(["org", "ls", "--json"]);

  expect(JSON.parse(list.stdout).data.orgs).toEqual([
    {
      id: "org_personal",
      slug: "rileys-org",
      name: "Riley's Org",
      role: "owner",
      personal: true,
      current: false,
    },
    {
      id: "org_sandcastle",
      slug: "castle",
      name: "Sandcastle Labs",
      role: "developer",
      personal: false,
      current: true,
    },
  ]);
  expect((await cli(["whoami"])).stdout).toContain("org: Sandcastle Labs (castle), developer");
});

test("the session is only sent to the address that issued it", async () => {
  await cli(["login", "--no-browser"]);
  seen.length = 0;

  const elsewhere = await cli(["whoami"], { BEACHSIDE_CLOUD_URL: other.url.origin });

  expect(elsewhere.code).toBe(5);
  expect(elsewhere.stderr).toContain(`Signed in to ${cloud.url.origin}, not ${other.url.origin}`);
  expect(seen).toEqual([]);

  const plain = await cli(["whoami"], { BEACHSIDE_CLOUD_URL: "http://cloud.example.com" });

  expect(plain.code).toBe(2);
});

test("logout ends the session, and still signs out when the server cannot be reached", async () => {
  await cli(["login", "--no-browser"]);
  const out = await cli(["logout"]);

  expect(out.code).toBe(0);
  expect(out.stdout).toContain("signed out of");
  expect(sessionValid).toBe(false);
  expect((await config()).cloud).toBeUndefined();

  await cli(["login", "--no-browser"]);
  const saved = await config();

  await writeFile(
    configPath(),
    JSON.stringify({ ...saved, cloud: { ...saved.cloud, url: "http://127.0.0.1:9" } }),
  );
  const offline = await cli(["logout"], { BEACHSIDE_CLOUD_URL: "http://127.0.0.1:9" });

  expect(offline.code).toBe(0);
  expect(offline.stdout).toContain("may still exist");
  expect((await config()).cloud).toBeUndefined();

  const again = await cli(["logout"]);

  expect(again.code).toBe(0);
  expect(again.stdout).toContain("not signed in");
});

test("login keeps an existing self-hosted default broker and prints a switch hint; logout clears defaultBroker: cloud", async () => {
  await mkdir(dirname(configPath()), { recursive: true });
  await writeFile(
    configPath(),
    JSON.stringify({
      defaultBroker: "work",
      brokers: { work: { url: "https://broker.example.com", issuerKey: "env:BROKER_ISSUER_KEY" } },
    }),
  );

  const login = await cli(["login", "--no-browser"]);

  expect(login.code, login.stderr).toBe(0);
  expect(login.stdout).toContain(
    "Keeping your default broker (work). Run `beachside broker use cloud` to use rileys-org's hosted broker.",
  );
  expect((await config()).defaultBroker).toBe("work");

  // Logout preserves a self-hosted defaultBroker.
  const logoutSelfHosted = await cli(["logout"]);
  expect(logoutSelfHosted.code, logoutSelfHosted.stderr).toBe(0);
  expect((await config()).defaultBroker).toBe("work");
  expect((await config()).brokers).toHaveProperty("work");

  // Switching defaultBroker to cloud and logging out clears defaultBroker while keeping self-hosted brokers.
  await cli(["login", "--no-browser"]);
  const switched = await cli(["broker", "use", "cloud"]);
  expect(switched.code, switched.stderr).toBe(0);
  expect((await config()).defaultBroker).toBe("cloud");

  const logoutCloud = await cli(["logout"]);
  expect(logoutCloud.code, logoutCloud.stderr).toBe(0);
  const after = await config();
  expect(after.cloud).toBeUndefined();
  expect(after.defaultBroker).toBeUndefined();
  expect(after.brokers).toHaveProperty("work");
});

/** A secret-tool that keeps items as files and refuses anything it does not know. */
async function fakeSecretTool(): Promise<{ bin: string; store: string }> {
  const bin = join(dir, "bin");
  const store = join(dir, "keyring");

  await mkdir(bin, { recursive: true });
  await mkdir(store, { recursive: true });
  await writeFile(
    join(bin, "secret-tool"),
    `#!/bin/sh
set -e
action="$1"; shift
case "$1" in --label=*) shift ;; esac
[ "$1" = service ] && [ "$2" = beachside ] && [ "$3" = account ] || exit 2
case "$action" in
  store) cat > "${store}/$4" ;;
  lookup) cat "${store}/$4" ;;
  clear) rm "${store}/$4" ;;
  *) exit 2 ;;
esac
`,
  );
  await chmod(join(bin, "secret-tool"), 0o755);

  return { bin, store };
}

test.skipIf(process.platform === "darwin")(
  "with --store keychain the session goes to the keychain, and logout removes it",
  async () => {
    const { bin, store } = await fakeSecretTool();
    const env = { PATH: `${bin}:${process.env.PATH ?? ""}` };

    expect((await cli(["login", "--no-browser", "--store", "keychain"], env)).code).toBe(0);
    const reference = (await config()).cloud.token;

    expect(reference).toMatch(/^keychain:\/\/beachside\/cloud\.token\.[0-9a-f]{8}$/);
    expect(await readFile(join(store, reference.split("/").at(-1)), "utf8")).toBe(sessionToken);
    expect((await cli(["whoami"], env)).code).toBe(0);

    const out = await cli(["logout"], env);

    expect(out.stdout).toContain("signed out of");
    expect(out.stdout).not.toContain("could not be removed");
    expect(await readdir(store)).toEqual([]);
  },
);

test.skipIf(process.platform === "darwin")(
  "with --store keychain and no keychain, login stops before a code is issued",
  async () => {
    const login = await cli(["login", "--no-browser", "--store", "keychain"], {
      PATH: dirname(process.execPath),
    });

    expect(login.code).not.toBe(0);
    expect(login.stderr).toContain("no OS keychain");
    expect(seen).toEqual([]);
  },
);

test("token create shows a new org API token once, in the current org; ls and revoke manage them", async () => {
  await cli(["login", "--no-browser"]);

  const bad = await cli(["token", "create", "worker", "--expires", "7"]);

  expect(bad.code).not.toBe(0);
  expect(bad.stderr).toContain("--expires must be 30, 90, 365 or never");

  const created = await cli(["token", "create", "worker"]);

  expect(created.code).toBe(0);
  expect(created.stdout).toContain(`export BEACHSIDE_TOKEN=${apiSecret}`);
  expect(created.stdout).toContain("in rileys-org");
  expect(tokenRequests).toEqual([{ name: "worker", role: "developer", expiresInDays: 90 }]);

  const json = await cli([
    "token",
    "create",
    "ci",
    "--role",
    "viewer",
    "--expires",
    "never",
    "--json",
  ]);

  expect(JSON.parse(json.stdout).data).toMatchObject({
    org: { id: "org_personal", slug: "rileys-org" },
    name: "ci",
    role: "viewer",
    expiresAt: null,
    token: apiSecret,
  });
  expect(tokenRequests[1]).toEqual({ name: "ci", role: "viewer", expiresInDays: null });

  const listed = await cli(["token", "ls"]);

  expect(listed.stdout).toContain(apiToken.id);
  expect(listed.stdout).not.toContain(apiSecret);

  const revoked = await cli(["token", "revoke", apiToken.id]);

  expect(revoked.code).toBe(0);
  expect(revoked.stdout).toContain(`revoked ${apiToken.id}`);

  const lost = await cli(["token", "create", "lost", "--json"]);

  expect(JSON.parse(lost.stdout).error).toMatchObject({
    code: "OUTCOME_UNKNOWN",
    outcome: "unknown",
  });

  const bare = await cli(["token", "create", "bare", "--json"]);

  expect(JSON.parse(bare.stdout).data).toMatchObject({
    name: "bare",
    role: "developer",
    token: apiSecret,
  });

  const taken = await cli(["token", "create", "taken", "--json"]);

  expect(JSON.parse(taken.stdout).error).toMatchObject({ code: "CONFLICT", outcome: "rejected" });
});

test("token commands refuse an org API token and create-only flags elsewhere, before any call", async () => {
  const withToken = await cli(["token", "ls"], { BEACHSIDE_TOKEN: apiSecret });

  expect(withToken.code).toBe(5);
  expect(withToken.stderr).toContain("unset BEACHSIDE_TOKEN");

  const flag = await cli(["token", "ls", "--role", "viewer"]);

  expect(flag.code).not.toBe(0);
  expect(flag.stderr).toContain("--role and --expires only apply to `beachside token create`");

  const long = await cli(["token", "create", "x".repeat(65)]);

  expect(long.stderr).toContain("1 to 64 characters");
  expect(seen).toEqual([]);
});
