import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { main } from "../src/cli";
import {
  UPDATE_CHECK_INTERVAL_MS,
  classifyInstallPath,
  findPathInstallations,
  isNewerVersion,
  readCachedUpdate,
  updateCachePath,
  writeUpdateCache,
} from "../src/update";

let root: string;
let dir: string;
let registry: ReturnType<typeof Bun.serve>;
let registryLatest = "9.9.9";
let registryStatus = 200;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "beachside-update-")));

  registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (registryStatus !== 200) return new Response("error", { status: registryStatus });

      const { pathname } = new URL(request.url);

      if (pathname === "/@beachside/cli/latest") return Response.json({ version: registryLatest });

      const exact = /^\/@beachside\/cli\/([^/]+)$/.exec(pathname);

      if (exact && exact[1] === "9.9.9") return Response.json({ version: "9.9.9" });

      if (exact && exact[1] === manifest.version)
        return Response.json({ version: manifest.version });

      return new Response("not found", { status: 404 });
    },
  });
});

beforeEach(async () => {
  dir = await mkdtemp(join(root, "case-"));
  registryLatest = "9.9.9";
  registryStatus = 200;
});

afterAll(async () => {
  await registry.stop(true);
  await rm(root, { recursive: true, force: true });
});

function env(extra: Record<string, string | undefined> = {}) {
  return {
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    PATH: process.env.PATH,
    BEACHSIDE_TELEMETRY: "0",
    BEACHSIDE_UPDATE_REGISTRY_URL: registry.url.origin,
    ...extra,
  };
}

async function runCli(
  argv: string[],
  extraEnv: Record<string, string | undefined> = {},
  options: { stderrTerminal?: boolean } = {},
) {
  let stdout = "";
  let stderr = "";

  const code = await main(argv, {
    env: env(extraEnv),
    cwd: dir,
    signal: new AbortController().signal,
    stderrTerminal: options.stderrTerminal ?? false,
    stdin: async function* () {},
    streams: {
      stdout: (chunk) => {
        stdout += chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : chunk;
      },
      stderr: (chunk) => {
        stderr += chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : chunk;
      },
    },
  });

  return { code, stdout, stderr };
}

test("isNewerVersion compares semver cleanly and ignores prereleases over stable", () => {
  expect(isNewerVersion("0.28.0", "0.28.1")).toBe(true);
  expect(isNewerVersion("0.28.2", "0.28.10")).toBe(true);
  expect(isNewerVersion("0.28.1", "1.0.0")).toBe(true);
  expect(isNewerVersion("0.28.1", "0.28.1")).toBe(false);
  expect(isNewerVersion("0.28.2", "0.28.1")).toBe(false);
  expect(isNewerVersion("0.28.1", "0.29.0-beta.1")).toBe(false);
  expect(isNewerVersion("0.29.0-beta.1", "0.29.0")).toBe(true);
});

test("readCachedUpdate uses a 6-hour TTL and fails closed on missing or corrupt cache", async () => {
  expect(UPDATE_CHECK_INTERVAL_MS).toBe(6 * 60 * 60 * 1000);

  const testEnv = env();
  const missing = await readCachedUpdate(testEnv, "0.28.0", 1_000_000);

  expect(missing).toEqual({ notice: null, stale: true, checkedAt: null, latest: null });

  const now = 10_000_000;
  await writeUpdateCache(testEnv, "0.28.1", now);

  const fresh = await readCachedUpdate(testEnv, "0.28.0", now + UPDATE_CHECK_INTERVAL_MS - 1);

  expect(fresh.stale).toBe(false);
  expect(fresh.notice).toEqual({
    current: "0.28.0",
    latest: "0.28.1",
    command: "beachside upgrade",
  });

  const stale = await readCachedUpdate(testEnv, "0.28.0", now + UPDATE_CHECK_INTERVAL_MS);

  expect(stale.stale).toBe(true);
  expect(stale.notice?.latest).toBe("0.28.1");

  await writeFile(updateCachePath(testEnv), "not-json");
  const corrupt = await readCachedUpdate(testEnv, "0.28.0", now);

  expect(corrupt).toEqual({ notice: null, stale: true, checkedAt: null, latest: null });

  const suppressed = await readCachedUpdate(env({ CI: "true" }), "0.28.0", now);

  expect(suppressed).toEqual({ notice: null, stale: false, checkedAt: null, latest: null });
});

test("commands include optional `update` in --json and stderr notice on TTY when newer version is cached", async () => {
  const testEnv = env();

  // Without cache, --json envelope has no `update` key.
  const clean = await runCli(["providers", "--json"]);

  expect(clean.code).toBe(0);
  const cleanJson = JSON.parse(clean.stdout);

  expect("update" in cleanJson).toBe(false);

  // With cached newer version, --json includes `update` cleanly on stdout and nothing on stderr.
  await writeUpdateCache(testEnv, "9.9.9");

  const withJson = await runCli(["providers", "--json"], {}, { stderrTerminal: true });

  expect(withJson.code).toBe(0);
  expect(withJson.stderr).toBe("");
  expect(JSON.parse(withJson.stdout).update).toEqual({
    current: manifest.version,
    latest: "9.9.9",
    command: "beachside upgrade",
  });

  // In human TTY mode, prints a single update notice on stderr.
  const humanTty = await runCli(["providers"], {}, { stderrTerminal: true });

  expect(humanTty.code).toBe(0);
  expect(humanTty.stderr).toContain(
    `Update available: ${manifest.version} -> 9.9.9 (run \`beachside upgrade\`)`,
  );

  // In non-TTY human mode, stderr stays clean.
  const humanPipe = await runCli(["providers"], {}, { stderrTerminal: false });

  expect(humanPipe.code).toBe(0);
  expect(humanPipe.stderr).toBe("");

  // Suppressed via NO_UPDATE_NOTIFIER=1 or CI=true.
  const optedOut = await runCli(["providers", "--json"], { NO_UPDATE_NOTIFIER: "1" });

  expect("update" in JSON.parse(optedOut.stdout)).toBe(false);
});

test("__update-check refreshes the cache silently and never fails on registry errors", async () => {
  const result = await runCli(["__update-check"]);

  expect(result.code).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("");

  const cached = JSON.parse(await readFile(updateCachePath(env()), "utf8"));

  expect(cached.latest).toBe("9.9.9");

  registryStatus = 503;
  const offline = await runCli(["__update-check"]);

  expect(offline.code).toBe(0);
  expect(offline.stderr).toBe("");

  // A failed background check still records `checkedAt` so offline runs back off for 6 hours.
  const freshDir = await mkdtemp(join(root, "offline-"));
  const offlineEnv = env({ HOME: freshDir, XDG_CONFIG_HOME: freshDir });

  const failedFirst = await runCli(["__update-check"], {
    HOME: freshDir,
    XDG_CONFIG_HOME: freshDir,
  });

  expect(failedFirst.code).toBe(0);
  const afterFailure = await readCachedUpdate(offlineEnv, manifest.version);

  expect(afterFailure.stale).toBe(false);
  expect(afterFailure.notice).toBeNull();
});

test("classifyInstallPath detects bun, pnpm, yarn, homebrew, npm, project, and local installs", () => {
  const baseEnv = { HOME: "/home/dev" };

  expect(
    classifyInstallPath(
      "/home/dev/.bun/install/global/node_modules/@beachside/cli/dist/main.js",
      baseEnv,
      "/work",
    ).kind,
  ).toBe("bun");

  expect(
    classifyInstallPath(
      "/home/dev/.local/share/pnpm/global/5/node_modules/@beachside/cli/dist/main.js",
      baseEnv,
      "/work",
    ).kind,
  ).toBe("pnpm");

  expect(
    classifyInstallPath(
      "/home/dev/.config/yarn/global/node_modules/@beachside/cli/dist/main.js",
      baseEnv,
      "/work",
    ).kind,
  ).toBe("yarn");

  expect(
    classifyInstallPath("/opt/homebrew/Cellar/beachside/0.28.1/libexec/main.js", baseEnv, "/work")
      .kind,
  ).toBe("homebrew");

  expect(
    classifyInstallPath(
      "/home/dev/.local/lib/node_modules/@beachside/cli/dist/main.js",
      baseEnv,
      "/work",
    ).kind,
  ).toBe("npm");

  expect(
    classifyInstallPath("/work/node_modules/@beachside/cli/dist/main.js", baseEnv, "/work").kind,
  ).toBe("project");

  expect(
    classifyInstallPath("/home/dev/projects/beachside/packages/cli/src/main.ts", baseEnv, "/work")
      .kind,
  ).toBe("local");
});

test("beachside upgrade --check reports version, manager, and shadowed PATH duplicates", async () => {
  const bunBin = join(dir, ".bun", "bin");
  const npmBin = join(dir, ".local", "bin");

  const npmScript = join(
    dir,
    ".local",
    "lib",
    "node_modules",
    "@beachside",
    "cli",
    "dist",
    "main.js",
  );

  await mkdir(bunBin, { recursive: true });
  await mkdir(npmBin, { recursive: true });
  await mkdir(join(dir, ".local", "lib", "node_modules", "@beachside", "cli", "dist"), {
    recursive: true,
  });

  await writeFile(join(bunBin, "beachside"), "#!/bin/sh\nexit 0\n");
  await chmod(join(bunBin, "beachside"), 0o755);
  await writeFile(join(npmBin, "beachside"), "#!/bin/sh\nexit 0\n");
  await chmod(join(npmBin, "beachside"), 0o755);
  await writeFile(npmScript, "// fake cli\n");

  const pathEnv = `${bunBin}:${npmBin}`;
  const found = findPathInstallations({ HOME: dir, PATH: pathEnv }, dir);

  expect(found).toHaveLength(2);
  expect(found[0]!.kind).toBe("bun");

  const result = await runCli(["upgrade", "--check", "--json"], {
    PATH: pathEnv,
    BEACHSIDE_UPDATE_SCRIPT: npmScript,
  });

  expect(result.code).toBe(0);
  const parsed = JSON.parse(result.stdout);

  expect("update" in parsed).toBe(false);
  expect(parsed.data).toMatchObject({
    current: manifest.version,
    latest: "9.9.9",
    updateAvailable: true,
    manager: "npm",
    command: "npm install -g @beachside/cli@9.9.9",
  });
  expect(parsed.data.warnings[0]).toContain("shadows");
});

test("beachside upgrade executes the detected package manager and updates the cache", async () => {
  const binDir = join(dir, "fake-bin");
  const logFile = join(dir, "invoked.txt");

  const bunScript = join(
    dir,
    ".bun",
    "install",
    "global",
    "node_modules",
    "@beachside",
    "cli",
    "dist",
    "main.js",
  );

  await mkdir(binDir, { recursive: true });
  await mkdir(join(dir, ".bun", "install", "global", "node_modules", "@beachside", "cli", "dist"), {
    recursive: true,
  });
  await writeFile(bunScript, "// fake bun global cli\n");

  await writeFile(join(binDir, "bun"), `#!/bin/sh\necho "$@" > "${logFile}"\nexit 0\n`);
  await chmod(join(binDir, "bun"), 0o755);

  const result = await runCli(["upgrade", "--json"], {
    PATH: binDir,
    BEACHSIDE_UPDATE_SCRIPT: bunScript,
  });

  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).data).toMatchObject({
    current: manifest.version,
    target: "9.9.9",
    upgraded: true,
    manager: "bun",
    command: "bun add -g @beachside/cli@9.9.9",
  });
  expect((await readFile(logFile, "utf8")).trim()).toBe("add -g @beachside/cli@9.9.9");

  const cached = JSON.parse(await readFile(updateCachePath(env()), "utf8"));

  expect(cached.latest).toBe("9.9.9");
});

test("beachside upgrade surfaces missing installer binary clearly", async () => {
  const emptyBin = join(dir, "empty-bin");

  const bunScript = join(
    dir,
    ".bun",
    "install",
    "global",
    "node_modules",
    "@beachside",
    "cli",
    "dist",
    "main.js",
  );

  await mkdir(emptyBin, { recursive: true });
  await mkdir(join(dir, ".bun", "install", "global", "node_modules", "@beachside", "cli", "dist"), {
    recursive: true,
  });
  await writeFile(bunScript, "// fake bun global cli\n");

  const missing = await runCli(["upgrade", "--json"], {
    PATH: emptyBin,
    BEACHSIDE_UPDATE_SCRIPT: bunScript,
  });

  expect(missing.code).toBe(4);
  expect(JSON.parse(missing.stdout).error).toMatchObject({
    code: "ADAPTER_INSTALLER_MISSING",
    message: "bun is not on PATH",
  });
});

test("beachside upgrade refuses local source checkouts cleanly and reports up-to-date installs", async () => {
  const localScript = join(dir, "repo", "packages", "cli", "src", "main.ts");

  await mkdir(join(dir, "repo", "packages", "cli", "src"), { recursive: true });
  await writeFile(localScript, "// local\n");

  const localRes = await runCli(["upgrade", "--json"], {
    BEACHSIDE_UPDATE_SCRIPT: localScript,
  });

  expect(localRes.code).toBe(4);
  expect(JSON.parse(localRes.stdout).error.code).toBe("UNSUPPORTED");

  registryLatest = manifest.version;

  const upToDate = await runCli(["upgrade", "--json"], {
    BEACHSIDE_UPDATE_SCRIPT: localScript,
  });

  expect(upToDate.code).toBe(0);
  expect(JSON.parse(upToDate.stdout).data).toMatchObject({
    current: manifest.version,
    target: manifest.version,
    upgraded: false,
  });
});
