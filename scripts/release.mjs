import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

const entries = JSON.parse(readFileSync(join(root, "scripts/release-packages.json"), "utf8"));

const prereleaseIdentifier = "(?:0|[1-9]\\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)";

const versionPattern = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-${prereleaseIdentifier}(?:\\.${prereleaseIdentifier})*)?$`,
);

function run(command, args, cwd = root, options = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    ...options,
  });

  if (result.error || result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status}):\n${result.error ?? ""}${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
  }

  return result.stdout.trim();
}

function packageTag(name, version) {
  return `${name}@${version}`;
}

function parsePackageTag(tag) {
  const at = tag.lastIndexOf("@");

  if (at <= 0) throw new Error(`Invalid package release tag: ${tag}`);
  const name = tag.slice(0, at);
  const version = tag.slice(at + 1);

  if (!versionPattern.test(version))
    throw new Error(`Invalid version in release tag ${tag}: ${version}`);

  return { name, version };
}

function tagExists(tag) {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], {
    cwd: root,
    encoding: "utf8",
  });

  if (result.error || (result.status !== 0 && result.status !== 1)) {
    throw new Error(
      `Cannot check git tag ${tag}: ${result.error?.message ?? result.stderr?.trim() ?? result.status}`,
    );
  }

  return result.status === 0;
}

function isAlreadyReleased(item) {
  return (
    tagExists(packageTag(item.manifest.name, item.manifest.version)) ||
    tagExists(`v${item.manifest.version}`)
  );
}

function load() {
  if (!Array.isArray(entries) || !entries.length || new Set(entries).size !== entries.length)
    throw new Error("Release package list must be nonempty and unique");
  const lock = Bun.JSONC.parse(readFileSync(join(root, "bun.lock"), "utf8"));

  const packages = entries.map((path) => {
    if (!/^packages\/[a-z0-9/-]+$/.test(path)) throw new Error(`Invalid release path: ${path}`);
    const manifest = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8"));

    if (manifest.private !== false)
      throw new Error(
        `${manifest.name} is private; public package naming and manifest setup are incomplete`,
      );

    if (!versionPattern.test(manifest.version))
      throw new Error(`${manifest.name} has invalid release version ${manifest.version}`);

    if (lock.workspaces?.[path]?.version !== manifest.version)
      throw new Error(
        `${manifest.name} lockfile version is stale; regenerate bun.lock after Changesets versioning`,
      );

    if (manifest.repository?.url !== "git+https://github.com/beachside-compute/beachside.git")
      throw new Error(
        `${manifest.name} needs the exact Beachside repository URL for npm provenance`,
      );

    if (manifest.license !== "Apache-2.0" || manifest.publishConfig?.access !== "public")
      throw new Error(`${manifest.name} needs its Apache-2.0 license and public publish config`);

    return { path, manifest };
  });

  const names = new Set(packages.map(({ manifest }) => manifest.name));

  if (names.size !== packages.length) throw new Error("Duplicate release package names");

  const workspaceNames = new Set(Object.values(lock.workspaces ?? {}).map(({ name }) => name));

  for (const { manifest } of packages) {
    for (const [name, range] of Object.entries({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    })) {
      const ours =
        name.startsWith("@beachside-internal/") ||
        name.startsWith("@beachside/") ||
        name === "beachside" ||
        name.startsWith("beachside-");

      if (!ours) continue;

      // Packages published from other repositories, such as @beachside/beachbar, must be locked.
      if (!workspaceNames.has(name) && !name.startsWith("@beachside-internal/")) {
        if (!lock.packages?.[name])
          throw new Error(`${manifest.name} depends on ${name}, which bun.lock does not resolve`);

        continue;
      }

      if (!names.has(name))
        throw new Error(`${manifest.name} depends on unpublished internal package ${name}`);

      if (range !== "workspace:*")
        throw new Error(`${manifest.name} must use workspace:* for ${name} in source`);
    }
  }

  const byName = new Map(packages.map((item) => [item.manifest.name, item]));
  const ordered = [];
  const active = new Set();
  const done = new Set();

  function visit(item) {
    const name = item.manifest.name;

    if (active.has(name)) throw new Error(`Cyclic release dependency at ${name}`);

    if (done.has(name)) return;
    active.add(name);

    for (const dependency of Object.keys({
      ...item.manifest.dependencies,
      ...item.manifest.optionalDependencies,
      ...item.manifest.peerDependencies,
    })) {
      const internal = byName.get(dependency);

      if (internal) visit(internal);
    }

    active.delete(name);
    done.add(name);
    ordered.push(item);
  }

  for (const item of packages) visit(item);

  return { ordered, byName, names };
}

function selectTargets(plan, real) {
  const tagsEnv = process.env.RELEASE_TAGS;
  const refEnv = process.env.RELEASE_REF;

  if (tagsEnv && refEnv) throw new Error("Set either RELEASE_TAGS or RELEASE_REF, not both");

  let requestedTags = null;

  if (tagsEnv) {
    let parsed;

    try {
      parsed = JSON.parse(tagsEnv);
    } catch (error) {
      throw new Error(`Invalid RELEASE_TAGS JSON: ${error.message}`);
    }

    if (!Array.isArray(parsed) || parsed.some((entry) => entry !== String(entry)))
      throw new Error("RELEASE_TAGS must be a JSON array of <name>@<version> strings");
    requestedTags = parsed;
  } else if (refEnv) {
    requestedTags = [refEnv];
  }

  let targets;

  if (requestedTags !== null) {
    const requestedNames = new Set();

    for (const raw of requestedTags) {
      const { name, version } = parsePackageTag(raw);
      const item = plan.byName.get(name);

      if (!item) throw new Error(`Release tag ${raw} does not match a public release package`);

      if (item.manifest.version !== version)
        throw new Error(
          `Release tag ${raw} does not match manifest version ${item.manifest.version}`,
        );

      if (requestedNames.has(name)) throw new Error(`Duplicate release target for ${name}`);
      requestedNames.add(name);
    }

    targets = plan.ordered.filter((item) => requestedNames.has(item.manifest.name));
  } else {
    if (real) throw new Error("Real release requires RELEASE_TAGS or RELEASE_REF");
    // As in release-npm.yml, the package owner reserves 0.0.0 for npm bootstrap.
    targets = plan.ordered.filter(
      (item) => item.manifest.version !== "0.0.0" && !isAlreadyReleased(item),
    );
  }

  if (real && targets.length === 0)
    throw new Error("Real release requires at least one package target");

  return targets;
}

function validateRefs(targets, real) {
  if (!real) return;
  const head = run("git", ["rev-parse", "HEAD"]);

  run("git", ["merge-base", "--is-ancestor", head, "origin/main"]);

  for (const item of targets) {
    const tag = packageTag(item.manifest.name, item.manifest.version);
    const tagged = run("git", ["rev-parse", `refs/tags/${tag}^{commit}`]);

    if (tagged !== head) throw new Error(`${tag} does not point to checked-out HEAD`);
  }
}

function validateNpmTag() {
  const request = process.env.NPM_TAG || "auto";

  if (!["auto", "latest", "next"].includes(request)) throw new Error(`Invalid npm tag: ${request}`);

  return request;
}

function releaseTag(version) {
  const request = validateNpmTag();
  const prerelease = version.includes("-");
  const tag = request === "auto" ? (prerelease ? "next" : "latest") : request;

  if (prerelease && tag === "latest") throw new Error("Prereleases cannot be published to latest");

  return { tag, prerelease };
}

function internalDependencies(plan, item) {
  const deps = [];
  const seen = new Set();

  function walk(current) {
    for (const name of Object.keys({
      ...current.manifest.dependencies,
      ...current.manifest.optionalDependencies,
      ...current.manifest.peerDependencies,
    })) {
      const dependency = plan.byName.get(name);

      if (!dependency || seen.has(name)) continue;
      seen.add(name);
      walk(dependency);
      deps.push(dependency);
    }
  }

  walk(item);

  return deps;
}

function packAll(plan, directory) {
  mkdirSync(directory, { recursive: true });
  const packed = [];

  for (const item of plan.ordered) {
    const before = new Set(readdirSync(directory));

    run("bun", ["pm", "pack", "--destination", directory], join(root, item.path));

    const added = readdirSync(directory).filter(
      (name) => name.endsWith(".tgz") && !before.has(name),
    );

    if (added.length !== 1) throw new Error(`Expected one tarball for ${item.manifest.name}`);
    const archive = join(directory, added[0]);
    const manifest = JSON.parse(run("tar", ["-xOzf", archive, "package/package.json"]));

    if (
      manifest.name !== item.manifest.name ||
      manifest.version !== item.manifest.version ||
      manifest.private === true
    )
      throw new Error(`Packed identity mismatch for ${item.manifest.name}`);

    for (const [name, range] of Object.entries({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    })) {
      if (String(range).startsWith("workspace:") || String(range).startsWith("file:"))
        throw new Error(`${manifest.name} leaked a workspace or local dependency: ${name}`);

      const dependency = plan.byName.get(name);

      if (dependency && !Bun.semver.satisfies(dependency.manifest.version, String(range)))
        throw new Error(
          `${manifest.name} packed incompatible range ${name}@${range} (expected ${dependency.manifest.version})`,
        );
    }

    const files = run("tar", ["-tzf", archive]).split("\n");

    if (!files.includes("package/LICENSE") || !files.includes("package/README.md"))
      throw new Error(`${manifest.name} tarball lacks its license or README`);

    if (files.some((name) => name.includes("/src/") || name.endsWith(".test.d.ts")))
      throw new Error(`${manifest.name} tarball contains source or test declarations`);
    const integrity = `sha512-${createHash("sha512").update(readFileSync(archive)).digest("base64")}`;

    packed.push({ ...item, archive, integrity });
    console.log(`${manifest.name}@${manifest.version} ${integrity}`);
  }

  return packed;
}

function registryIntegrity(name, version) {
  const result = spawnSync("npm", ["view", `${name}@${version}`, "dist.integrity", "--json"], {
    cwd: root,
    encoding: "utf8",
  });

  if (result.status === 0) return JSON.parse(result.stdout.trim());

  if (/E404/.test(result.stderr)) return null;
  throw new Error(`Cannot check registry state for ${name}@${version}: ${result.stderr}`);
}

function registryTags(name) {
  const result = spawnSync("npm", ["view", name, "dist-tags", "--json"], {
    cwd: root,
    encoding: "utf8",
  });

  if (result.status === 0) return JSON.parse(result.stdout.trim());

  if (/E404/.test(result.stderr)) return {};
  throw new Error(`Cannot check npm dist-tags for ${name}: ${result.stderr}`);
}

function runAsync(command, args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];

    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (status) =>
      resolveRun({
        status,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }),
    );
  });
}

async function registryIntegrityAsync(name, version) {
  const result = await runAsync("npm", ["view", `${name}@${version}`, "dist.integrity", "--json"]);

  if (result.status === 0) return JSON.parse(result.stdout.trim());

  if (/E404/.test(result.stderr)) return null;
  throw new Error(`Cannot check registry state for ${name}@${version}: ${result.stderr}`);
}

async function registryTagsAsync(name) {
  const result = await runAsync("npm", ["view", name, "dist-tags", "--json"]);

  if (result.status === 0) return JSON.parse(result.stdout.trim());

  if (/E404/.test(result.stderr)) return {};
  throw new Error(`Cannot check npm dist-tags for ${name}: ${result.stderr}`);
}

// npm reads lag publishes by minutes, so wait for the whole batch against one deadline.
async function verifyRegistry(items) {
  const pending = new Set(items);
  const deadline = Date.now() + 10 * 60 * 1000;

  while (true) {
    await Promise.all(
      [...pending].map(async (item) => {
        const [integrity, tags] = await Promise.all([
          registryIntegrityAsync(item.name, item.version),
          registryTagsAsync(item.name),
        ]);

        if (integrity === item.integrity && tags[item.npmTag] === item.version)
          pending.delete(item);
      }),
    );

    if (!pending.size) return;

    if (Date.now() >= deadline)
      throw new Error(
        `${[...pending].map((item) => `${item.name}@${item.version} (${item.npmTag})`).join(", ")} did not appear with the expected integrity and dist-tag`,
      );
    await new Promise((done) => setTimeout(done, 10000));
  }
}

function packageNotes(item) {
  const path = join(root, item.path, "CHANGELOG.md");

  if (!existsSync(path)) throw new Error(`Missing changelog for ${item.manifest.name}`);
  const lines = readFileSync(path, "utf8").split("\n");
  const start = lines.findIndex((line) => line === `## ${item.manifest.version}`);

  if (start < 0) throw new Error(`${item.manifest.name} changelog lacks ${item.manifest.version}`);
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));

  const body = lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join("\n")
    .trim();

  if (!body)
    throw new Error(`${item.manifest.name} changelog section ${item.manifest.version} is empty`);

  return `# ${item.manifest.name}@${item.manifest.version}\n\n${body}\n`;
}

const mode = process.argv[2] ?? "check";

if (!["check", "dry-run", "publish"].includes(mode))
  throw new Error(`Unknown release mode: ${mode}`);

const plan = load();

const real = mode === "publish";

const targets = selectTargets(plan, real);

validateNpmTag();

for (const item of targets) releaseTag(item.manifest.version);

validateRefs(targets, real);

if (mode === "check") {
  const summary = targets.length
    ? `${targets.length} pending release: ${targets.map((item) => packageTag(item.manifest.name, item.manifest.version)).join(", ")}`
    : "0 pending release";

  console.log(`Release manifests valid: ${plan.ordered.length} packages (${summary})`);
  process.exit(0);
}

if (real && (process.env.GITHUB_ACTIONS !== "true" || process.env.RELEASE_APPROVED !== "true"))
  throw new Error("Publication must run from the approved GitHub release job");

const directory =
  process.env.RELEASE_ARTIFACTS || join(tmpdir(), `beachside-release-${process.pid}`);

const packed = packAll(plan, directory);

const packedByName = new Map(packed.map((item) => [item.manifest.name, item]));

if (targets.length) mkdirSync(join(directory, "notes"), { recursive: true });

const releasePlans = targets.map((item) => {
  const packedItem = packedByName.get(item.manifest.name);
  const { tag: npmTag, prerelease } = releaseTag(item.manifest.version);
  const tag = packageTag(item.manifest.name, item.manifest.version);
  const notesText = packageNotes(item);
  const notesRel = `notes/${item.path.replace(/\//g, "-")}-${item.manifest.version}.md`;
  const notesPath = join(directory, notesRel);

  writeFileSync(notesPath, notesText);

  return {
    name: item.manifest.name,
    version: item.manifest.version,
    tag,
    npmTag,
    prerelease,
    archive: packedItem.archive,
    integrity: packedItem.integrity,
    notesRel,
    notesPath,
    notesText,
    notesHash: createHash("sha256").update(notesText).digest("hex"),
  };
});

const head = run("git", ["rev-parse", "HEAD"]);

const metadata = {
  commit: head,
  packages: packed.map((item) => ({
    name: item.manifest.name,
    version: item.manifest.version,
    archive: basename(item.archive),
    integrity: item.integrity,
  })),
  releases: releasePlans.map((entry) => ({
    name: entry.name,
    version: entry.version,
    tag: entry.tag,
    npmTag: entry.npmTag,
    prerelease: entry.prerelease,
    archive: basename(entry.archive),
    integrity: entry.integrity,
    notesFile: entry.notesRel,
    notesHash: entry.notesHash,
  })),
};

if (!real) {
  writeFileSync(join(directory, "release-metadata.json"), JSON.stringify(metadata, null, 2) + "\n");

  const summary = releasePlans.length
    ? `${releasePlans.length} packages to release: ${releasePlans.map((entry) => `${entry.tag} (${entry.npmTag})`).join(", ")}`
    : "0 packages pending release";

  console.log(`Dry run complete: ${packed.length} tarballs packed; ${summary}`);
  process.exit(0);
}

const qualified = process.env.RELEASE_QUALIFIED_ARTIFACTS;

if (!qualified) throw new Error("Missing qualified release artifact directory");

const expected = JSON.parse(readFileSync(join(qualified, "release-metadata.json"), "utf8"));

if (JSON.stringify(expected) !== JSON.stringify(metadata))
  throw new Error("Publish tarballs, notes, or commit differ from the qualified dry run");

const state = releasePlans.map((entry) => {
  const existingRelease = spawnSync(
    "gh",
    ["release", "view", entry.tag, "--json", "body,isDraft,isPrerelease"],
    {
      cwd: root,
      encoding: "utf8",
    },
  );

  const releaseExists = existingRelease.status === 0;

  if (releaseExists) {
    const release = JSON.parse(existingRelease.stdout);

    if (release.body?.trim?.() !== entry.notesText.trim())
      throw new Error(
        `GitHub release ${entry.tag} exists with different notes; inspect it manually`,
      );

    if (release.isDraft !== false || release.isPrerelease !== entry.prerelease)
      throw new Error(
        `GitHub release ${entry.tag} draft or prerelease state does not match the version`,
      );
  } else if (
    existingRelease.status !== 1 ||
    existingRelease.stderr?.trim() !== "release not found"
  ) {
    throw new Error(
      `Cannot inspect GitHub release state for ${entry.tag}: ${existingRelease.error?.message ?? existingRelease.stderr?.trim() ?? "unknown GitHub CLI failure"}`,
    );
  }

  return {
    entry,
    releaseExists,
    existing: registryIntegrity(entry.name, entry.version),
    tags: registryTags(entry.name),
  };
});

// Trusted publishing only works for packages that already exist on npm, so a package missing
// from the registry would fail mid-batch after earlier packages went live.
const missing = state.filter(({ tags }) => !Object.keys(tags).length);

if (missing.length)
  throw new Error(
    `${missing.map(({ entry }) => entry.name).join(", ")} not on npm yet; nothing was published. Run \`bun run release:bootstrap publish\` and \`bun run release:bootstrap trust <name>\` first (RELEASE.md, npm bootstrap)`,
  );

for (const { entry, existing } of state) {
  if (existing && existing !== entry.integrity)
    throw new Error(
      `${entry.name}@${entry.version} already exists with different bytes; publication stopped`,
    );
}

for (const { entry, tags } of state) {
  const current = tags[entry.npmTag];

  if (current && (!versionPattern.test(current) || Bun.semver.order(entry.version, current) < 0))
    throw new Error(
      `${entry.name} npm dist-tag ${entry.npmTag} is already at newer version ${current}; publication stopped`,
    );
}

for (const { entry, existing, tags } of state) {
  if (existing && tags[entry.npmTag] !== entry.version)
    throw new Error(
      `${entry.name}@${entry.version} exists, but npm dist-tag ${entry.npmTag} does not point to it`,
    );
}

const targetNames = new Set(releasePlans.map((entry) => entry.name));
const dependencyIntegrity = new Map();

for (const { entry } of state) {
  const item = plan.byName.get(entry.name);

  for (const dependency of internalDependencies(plan, item)) {
    if (targetNames.has(dependency.manifest.name)) continue;
    const key = packageTag(dependency.manifest.name, dependency.manifest.version);

    if (!dependencyIntegrity.has(key))
      dependencyIntegrity.set(
        key,
        registryIntegrity(dependency.manifest.name, dependency.manifest.version),
      );

    if (!dependencyIntegrity.get(key))
      throw new Error(
        `${entry.tag} depends on ${key}, which is not published on npm and is not in this release batch; publish ${key} first`,
      );
  }
}

for (const { entry, existing } of state) {
  if (!existing)
    run("npm", ["publish", entry.archive, "--tag", entry.npmTag, "--access", "public"]);
  else console.log(`${entry.name}@${entry.version} already published with matching integrity`);
}

await verifyRegistry(releasePlans);

for (const { entry, releaseExists } of state) {
  if (!releaseExists) {
    const args = [
      "release",
      "create",
      entry.tag,
      "--verify-tag",
      "--target",
      head,
      "--title",
      entry.tag,
      "--notes-file",
      entry.notesPath,
    ];

    if (entry.prerelease) args.push("--prerelease");
    run("gh", args);
  }
}

console.log(
  `Published ${releasePlans.map((entry) => `${entry.tag} (${entry.npmTag})`).join(", ")} with matching GitHub release notes`,
);
