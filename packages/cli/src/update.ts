import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import manifest from "../package.json" with { type: "json" };
import type { Flags } from "./commands";
import { configHome, type Env } from "./config";
import { CliError, usage, type UpdateNotice } from "./output";
import type { Session } from "./session";

export const PACKAGE_NAME = "@beachside/cli";

/** Check npm at most once every 6 hours in the background. */
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org";

const BACKGROUND_FETCH_TIMEOUT_MS = 3_000;

const INTERACTIVE_FETCH_TIMEOUT_MS = 10_000;

const UpdateCache = z.object({
  checkedAt: z.number().finite().nonnegative(),
  latest: z.string().min(1),
});

const RegistryVersion = z.object({
  version: z.string().min(1),
});

const Semver = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const VersionArg = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export type InstallKind = "bun" | "pnpm" | "yarn" | "homebrew" | "npm" | "local" | "project";

export type Installation = {
  kind: InstallKind;
  binary: string;
  /** Installer argv prefix before the target package spec (absent for local/project/homebrew). */
  argv: string[] | null;
  commandDisplay: string | null;
};

export type PathInstallation = {
  path: string;
  realPath: string;
  kind: InstallKind;
};

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | undefined;
};

function parseSemver(value: string): ParsedSemver | null {
  const match = Semver.exec(value.trim());

  if (!match) return null;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4],
  };
}

/** True when `candidate` is strictly newer than `current` (prereleases never override stable). */
export function isNewerVersion(current: string, candidate: string): boolean {
  const cur = parseSemver(current);
  const next = parseSemver(candidate);

  if (!cur || !next) return false;

  // Never advertise a prerelease as an automatic update over a stable install.
  if (next.prerelease && !cur.prerelease) return false;

  if (next.major !== cur.major) return next.major > cur.major;

  if (next.minor !== cur.minor) return next.minor > cur.minor;

  if (next.patch !== cur.patch) return next.patch > cur.patch;

  if (cur.prerelease && !next.prerelease) return true;

  if (cur.prerelease && next.prerelease) return next.prerelease > cur.prerelease;

  return false;
}

function isCI(env: Env): boolean {
  return [
    env.CI,
    env.CONTINUOUS_INTEGRATION,
    env.GITHUB_ACTIONS,
    env.GITLAB_CI,
    env.BUILDKITE,
    env.CIRCLECI,
    env.TF_BUILD,
    env.JENKINS_URL,
  ].some((value) => Boolean(value && value !== "0" && value.toLowerCase() !== "false"));
}

function truthy(value: string | undefined): boolean {
  return Boolean(value && value !== "0" && value.toLowerCase() !== "false");
}

function falsy(value: string | undefined): boolean {
  return value === "0" || value?.toLowerCase() === "false";
}

/** True when automatic update notices and background checks should stay quiet. */
export function updateCheckSuppressed(env: Env): boolean {
  if (truthy(env.BEACHSIDE_NO_UPDATE_NOTIFIER) || truthy(env.NO_UPDATE_NOTIFIER)) return true;

  if (falsy(env.BEACHSIDE_UPDATE_CHECK)) return true;

  if (isCI(env)) return true;

  return false;
}

export function updateCachePath(env: Env): string {
  return join(configHome(env), "update-check.json");
}

function registryBase(env: Env): string {
  const custom = env.BEACHSIDE_UPDATE_REGISTRY_URL?.trim();

  return (custom || DEFAULT_REGISTRY_URL).replace(/\/+$/, "");
}

export type CachedUpdateState = {
  notice: UpdateNotice | null;
  stale: boolean;
  checkedAt: number | null;
  latest: string | null;
};

/**
 * Read `~/.config/beachside/update-check.json` without blocking on the network.
 * Missing or malformed files fail closed (`notice: null`, `stale: true`).
 */
export async function readCachedUpdate(
  env: Env,
  currentVersion: string = manifest.version,
  now = Date.now(),
): Promise<CachedUpdateState> {
  if (updateCheckSuppressed(env))
    return { notice: null, stale: false, checkedAt: null, latest: null };

  let raw: string;

  try {
    raw = await readFile(updateCachePath(env), "utf8");
  } catch {
    return { notice: null, stale: true, checkedAt: null, latest: null };
  }

  let json: unknown;

  try {
    json = JSON.parse(raw);
  } catch {
    return { notice: null, stale: true, checkedAt: null, latest: null };
  }

  const parsed = UpdateCache.safeParse(json);

  if (!parsed.success) return { notice: null, stale: true, checkedAt: null, latest: null };

  const { checkedAt, latest } = parsed.data;
  const stale = now - checkedAt >= UPDATE_CHECK_INTERVAL_MS || checkedAt > now;

  const notice: UpdateNotice | null = isNewerVersion(currentVersion, latest)
    ? { current: currentVersion, latest, command: "beachside upgrade" }
    : null;

  return { notice, stale, checkedAt, latest };
}

/** Persist the latest version check atomically under the CLI config directory. */
export async function writeUpdateCache(env: Env, latest: string, now = Date.now()): Promise<void> {
  const dir = configHome(env);
  const target = updateCachePath(env);
  const tmp = `${target}.${process.pid}.tmp`;

  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(tmp, `${JSON.stringify({ checkedAt: now, latest })}\n`, { mode: 0o600 });
  await rename(tmp, target);
}

/** Query the npm registry for `latest` or an exact version of `@beachside/cli`. */
export async function fetchRegistryVersion(
  tagOrVersion: string,
  env: Env,
  signal?: AbortSignal,
  timeoutMs = INTERACTIVE_FETCH_TIMEOUT_MS,
): Promise<string> {
  const url = `${registryBase(env)}/${PACKAGE_NAME}/${encodeURIComponent(tagOrVersion)}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let response: Response;

  try {
    response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": `beachside-cli/${manifest.version}` },
      signal: combined,
    });
  } catch (cause) {
    if (signal?.aborted) throw new CliError("INTERRUPTED", "Interrupted");

    throw new CliError(
      "UNAVAILABLE",
      `Could not reach the npm registry (${cause instanceof Error ? cause.message : String(cause)})`,
      "check your network connection or try again later",
      undefined,
      "rejected",
      undefined,
      true,
    );
  }

  if (response.status === 404)
    throw new CliError(
      "NOT_FOUND",
      `Version ${tagOrVersion} of ${PACKAGE_NAME} was not found on npm`,
      "run `beachside upgrade --check` to see the latest published version",
    );

  if (!response.ok)
    throw new CliError(
      "UNAVAILABLE",
      `npm registry returned HTTP ${response.status}`,
      "try again later",
      undefined,
      "rejected",
      undefined,
      response.status >= 500 || response.status === 429,
    );

  const body = await response.json().catch(() => null);
  const parsed = RegistryVersion.safeParse(body);

  if (!parsed.success)
    throw new CliError("INTERNAL", "npm registry returned an unexpected version response");

  return parsed.data.version;
}

/** Background worker entrypoint (`beachside __update-check`): refresh cache quietly and exit 0. */
export async function runBackgroundUpdateCheck(env: Env): Promise<number> {
  if (updateCheckSuppressed(env)) return 0;

  try {
    const latest = await fetchRegistryVersion(
      "latest",
      env,
      undefined,
      BACKGROUND_FETCH_TIMEOUT_MS,
    );

    await writeUpdateCache(env, latest);
  } catch {
    // Background checks never surface errors to the user.
  }

  return 0;
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function normalizePosix(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

function isUnder(child: string, parent: string): boolean {
  const rel = relative(parent, child);

  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function npmBesideExec(execPath: string): string {
  const name = process.platform === "win32" ? "npm.cmd" : "npm";
  const candidate = join(dirname(execPath), name);

  return existsSync(candidate) ? candidate : name;
}

/** Classify how a resolved `beachside` entrypoint was installed. */
export function classifyInstallPath(
  resolvedPath: string,
  env: Env,
  cwd: string,
  execPath = process.execPath,
): Installation {
  const posix = normalizePosix(resolvedPath);
  const bunInstall = env.BUN_INSTALL ? normalizePosix(resolve(env.BUN_INSTALL)) : null;
  const pnpmHome = env.PNPM_HOME ? normalizePosix(resolve(env.PNPM_HOME)) : null;
  const home = normalizePosix(env.HOME || homedir());

  // Source checkout (dev or workspace repo): never overwrite via a global package manager.
  if (
    !posix.includes("/node_modules/@beachside/cli/") &&
    (posix.endsWith("/packages/cli/src/main.ts") || posix.endsWith("/packages/cli/dist/main.js"))
  )
    return { kind: "local", binary: resolvedPath, argv: null, commandDisplay: null };

  // Homebrew formula install.
  if (
    posix.includes("/Cellar/beachside/") ||
    posix.includes("/homebrew/Cellar/") ||
    posix.includes("/linuxbrew/")
  )
    return {
      kind: "homebrew",
      binary: resolvedPath,
      argv: ["brew", "upgrade", "beachside"],
      commandDisplay: "brew upgrade beachside",
    };

  // Bun global install (~/.bun/install/global or $BUN_INSTALL).
  if (
    (bunInstall && posix.startsWith(`${bunInstall}/`)) ||
    posix.startsWith(`${home}/.bun/`) ||
    posix.includes("/.bun/install/global/") ||
    posix.includes("/.bun/bin/")
  )
    return {
      kind: "bun",
      binary: resolvedPath,
      argv: ["bun", "add", "-g"],
      commandDisplay: `bun add -g ${PACKAGE_NAME}@latest`,
    };

  // pnpm global install.
  if (
    (pnpmHome && posix.startsWith(`${pnpmHome}/`)) ||
    posix.includes("/pnpm/global/") ||
    posix.includes("/Library/pnpm/global/")
  )
    return {
      kind: "pnpm",
      binary: resolvedPath,
      argv: ["pnpm", "add", "-g"],
      commandDisplay: `pnpm add -g ${PACKAGE_NAME}@latest`,
    };

  // yarn global install.
  if (posix.includes("/yarn/global/") || posix.includes("/.config/yarn/global/"))
    return {
      kind: "yarn",
      binary: resolvedPath,
      argv: ["yarn", "global", "add"],
      commandDisplay: `yarn global add ${PACKAGE_NAME}@latest`,
    };

  // Project-local node_modules inside the working directory.
  const projectModules = resolve(cwd, "node_modules");

  if (isUnder(resolvedPath, projectModules))
    return { kind: "project", binary: resolvedPath, argv: null, commandDisplay: null };

  // Standard global npm install (including nvm, fnm, mise, volta, ~/.local, /usr/local).
  const npmBin = npmBesideExec(execPath);

  return {
    kind: "npm",
    binary: resolvedPath,
    argv: [npmBin, "install", "-g"],
    commandDisplay: `npm install -g ${PACKAGE_NAME}@latest`,
  };
}

/** Detect how the currently running `beachside` binary was installed. */
export function detectInstallation(
  env: Env,
  cwd: string,
  scriptPath = env.BEACHSIDE_UPDATE_SCRIPT || process.argv[1] || "",
  execPath = env.BEACHSIDE_UPDATE_EXEC || process.execPath,
): Installation {
  const resolved = scriptPath ? safeRealpath(scriptPath) : "";

  return classifyInstallPath(resolved, env, cwd, execPath);
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);

    return true;
  } catch {
    return false;
  }
}

/**
 * Scan `PATH` in order for distinct `beachside` binaries (deduplicated by `realpath`) so we can
 * warn when a second install (such as `~/.bun/bin/beachside`) shadows an upgraded copy.
 */
export function findPathInstallations(
  env: Env,
  cwd: string,
  execPath = process.execPath,
): PathInstallation[] {
  const pathValue = env.PATH ?? "";

  if (!pathValue) return [];

  const names =
    process.platform === "win32" ? ["beachside.cmd", "beachside.exe", "beachside"] : ["beachside"];

  const seenReal = new Set<string>();
  const found: PathInstallation[] = [];

  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;

    for (const name of names) {
      const candidate = join(dir, name);

      if (!isExecutable(candidate)) continue;

      const realPath = safeRealpath(candidate);

      if (seenReal.has(realPath)) continue;

      seenReal.add(realPath);

      found.push({
        path: candidate,
        realPath,
        kind: classifyInstallPath(realPath, env, cwd, execPath).kind,
      });

      break;
    }
  }

  return found;
}

/**
 * Spawn a detached background child (`beachside __update-check`) when the 6h cache is stale.
 * Skips source checkouts unless `BEACHSIDE_UPDATE_REGISTRY_URL` is explicitly set (for tests).
 */
export function maybeSpawnUpdateCheck(
  env: Env,
  cwd: string,
  stale: boolean,
  offline: boolean,
  scriptPath = process.argv[1] ?? "",
): void {
  if (!stale || offline || updateCheckSuppressed(env) || !scriptPath) return;

  const install = detectInstallation(env, cwd, scriptPath);

  if (install.kind === "local" && !env.BEACHSIDE_UPDATE_REGISTRY_URL?.trim()) return;

  try {
    const child = spawn(process.execPath, [...process.execArgv, scriptPath, "__update-check"], {
      detached: true,
      stdio: "ignore",
      env: { ...env },
    });

    child.unref();
  } catch {
    // Never fail a user command because a background update check could not spawn.
  }
}

/** Human-readable stderr line for an available update. */
export function formatUpdateNotice(notice: UpdateNotice): string {
  return `Update available: ${notice.current} -> ${notice.latest} (run \`${notice.command}\`)`;
}

type InstallerCommand = {
  argv: string[];
  display: string;
};

function installerCommandFor(install: Installation, targetVersion: string): InstallerCommand {
  const spec = `${PACKAGE_NAME}@${targetVersion}`;

  if (install.kind === "homebrew")
    return { argv: ["brew", "upgrade", "beachside"], display: "brew upgrade beachside" };

  const prefix = install.argv ?? ["npm", "install", "-g"];

  const displayBin = install.kind === "npm" ? "npm" : (prefix[0] ?? "npm");

  return {
    argv: [...prefix, spec],
    display: `${[displayBin, ...prefix.slice(1), spec].join(" ")}`,
  };
}

function duplicateWarnings(installations: PathInstallation[], activeBinary: string): string[] {
  if (installations.length <= 1) return [];

  const activeReal = safeRealpath(activeBinary);
  const first = installations[0]!;
  const others = installations.filter((entry) => entry.realPath !== activeReal);

  if (!others.length) return [];

  if (first.realPath !== activeReal)
    return [
      `${first.path} (${first.kind}) appears earlier on PATH and shadows ${activeBinary}; remove the duplicate or update it too`,
    ];

  return [
    `another beachside binary also exists on PATH: ${others.map((entry) => `${entry.path} (${entry.kind})`).join(", ")}`,
  ];
}

function runCommand(
  argv: string[],
  env: Env,
  signal: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const [bin, ...args] = argv;

    const child = spawn(bin!, args, {
      env: { ...env },
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (error) => {
      if (signal.aborted) {
        reject(new CliError("INTERRUPTED", "Interrupted"));

        return;
      }

      reject(error);
    });

    child.on("close", (code) => {
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

/** `beachside upgrade [version] [--check] [--json]`: check for or install a newer CLI release. */
export async function upgradeCommand(session: Session, flags: Flags): Promise<number> {
  const { env, cwd, out, signal } = session.ctx;

  if (flags.positionals.length > 1)
    throw usage(
      `upgrade takes at most one version, got ${flags.positionals.join(" ")}`,
      "run `beachside upgrade`, `beachside upgrade --check`, or `beachside upgrade <version>`",
    );

  const rawTarget = flags.positionals[0];

  if (rawTarget !== undefined && rawTarget !== "latest" && !VersionArg.test(rawTarget))
    throw usage(
      `Invalid version ${rawTarget}`,
      "pass a semver version such as 0.28.1, or omit it for latest",
    );

  const requested = rawTarget === undefined ? "latest" : rawTarget.replace(/^v/, "");
  const checkOnly = flags.bool("check");
  const current = manifest.version;
  const install = detectInstallation(env, cwd);
  const installations = findPathInstallations(env, cwd);
  const targetVersion = await fetchRegistryVersion(requested, env, signal);

  if (requested === "latest") await writeUpdateCache(env, targetVersion).catch(() => undefined);

  const updateAvailable = isNewerVersion(current, targetVersion);
  const installer = installerCommandFor(install, targetVersion);
  const warnings = duplicateWarnings(installations, install.binary);

  if (checkOnly) {
    const lines = [
      `current   ${current}`,
      `latest    ${targetVersion}${updateAvailable ? " (update available)" : " (up to date)"}`,
      `install   ${install.kind} (${install.binary})`,
      ...(updateAvailable && install.argv
        ? [`upgrade   beachside upgrade  (${installer.display})`]
        : []),
      ...warnings.map((warning) => `warning   ${warning}`),
    ];

    out.success(
      {
        current,
        latest: targetVersion,
        updateAvailable,
        manager: install.kind,
        binary: install.binary,
        command: install.argv ? installer.display : null,
        installations,
        warnings,
      },
      lines.join("\n"),
    );

    return 0;
  }

  if (current === targetVersion || (requested === "latest" && !updateAvailable)) {
    const lines = [
      `beachside is already up to date (${current})`,
      ...warnings.map((warning) => `warning: ${warning}`),
    ];

    out.success(
      {
        current,
        target: targetVersion,
        upgraded: false,
        manager: install.kind,
        binary: install.binary,
        installations,
        warnings,
      },
      lines.join("\n"),
    );

    return 0;
  }

  if (install.kind === "local")
    throw new CliError(
      "UNSUPPORTED",
      `beachside is running from a local source checkout (${install.binary})`,
      "pull and rebuild this checkout, or install globally with `npm install -g @beachside/cli@latest`",
    );

  if (install.kind === "project")
    throw new CliError(
      "UNSUPPORTED",
      `beachside is running from this project's node_modules (${install.binary})`,
      `update ${PACKAGE_NAME} in this project's package.json instead`,
    );

  if (install.kind === "homebrew" && requested !== "latest")
    throw new CliError(
      "UNSUPPORTED",
      "Homebrew installs cannot be pinned to an arbitrary npm version via `beachside upgrade`",
      "run `brew upgrade beachside` to upgrade to the latest Homebrew release",
    );

  let result: { code: number; stdout: string; stderr: string };

  try {
    result = await runCommand(installer.argv, env, signal);
  } catch (cause) {
    if (cause instanceof CliError) throw cause;

    throw new CliError(
      "UPGRADE_FAILED",
      `Could not run ${installer.argv[0]}: ${cause instanceof Error ? cause.message : String(cause)}`,
      `run \`${installer.display}\` manually`,
    );
  }

  if (result.code !== 0) {
    const detail = result.stderr.trim().split("\n").slice(-3).join(" | ");

    throw new CliError(
      "UPGRADE_FAILED",
      `Upgrade via ${install.kind} failed (exit ${result.code})${detail ? `: ${detail}` : ""}`,
      `run \`${installer.display}\` manually`,
    );
  }

  await writeUpdateCache(env, targetVersion).catch(() => undefined);

  const afterInstallations = findPathInstallations(env, cwd);
  const afterWarnings = duplicateWarnings(afterInstallations, install.binary);

  const lines = [
    `upgraded ${PACKAGE_NAME}: ${current} -> ${targetVersion} (via ${install.kind})`,
    ...afterWarnings.map((warning) => `warning: ${warning}`),
  ];

  out.success(
    {
      current,
      target: targetVersion,
      upgraded: true,
      manager: install.kind,
      binary: install.binary,
      command: installer.display,
      installations: afterInstallations,
      warnings: afterWarnings,
    },
    lines.join("\n"),
  );

  return 0;
}
