import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export function parseChangesetPackages(content) {
  const normalized = content.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);

  if (!match) return [];

  const packages = [];

  for (const rawLine of match[1].split("\n")) {
    const line = rawLine.trim();

    if (!line || line.startsWith("#")) continue;

    const entry = line.match(/^(?:"([^"]+)"|'([^']+)'|([^:\s]+))\s*:\s*(patch|minor|major)\s*$/);

    if (!entry) continue;

    const name = entry[1] ?? entry[2] ?? entry[3];

    if (name) packages.push(name);
  }

  return packages;
}

function parseTagName(tag) {
  const at = tag.lastIndexOf("@");

  if (at <= 0) throw new Error(`Invalid package release tag: ${tag}`);

  return tag.slice(0, at);
}

function runGit(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });

  if (result.error || result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${result.status}): ${result.error?.message ?? result.stderr?.trim() ?? ""}`,
    );
  }

  return result.stdout.trim();
}

function resolveTagRef(root, name, version) {
  for (const tag of [`${name}@${version}`, `v${version}`]) {
    const ref = `refs/tags/${tag}`;

    const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], {
      cwd: root,
      encoding: "utf8",
    });

    if (result.error || (result.status !== 0 && result.status !== 1)) {
      throw new Error(
        `Cannot check git tag ${tag}: ${result.error?.message ?? result.stderr?.trim() ?? result.status}`,
      );
    }

    if (result.status === 0) return { tag, ref };
  }

  return null;
}

function loadReleasePackages(root) {
  const entries = JSON.parse(readFileSync(join(root, "scripts/release-packages.json"), "utf8"));
  const packages = [];
  const byName = new Map();

  for (const pkgPath of entries) {
    const manifest = JSON.parse(readFileSync(join(root, pkgPath, "package.json"), "utf8"));
    const item = { path: pkgPath, manifest };

    packages.push(item);
    byName.set(manifest.name, item);
  }

  return { packages, byName };
}

function internalDependencyNames(manifest, byName) {
  const seen = new Set();

  for (const section of [
    manifest.dependencies,
    manifest.optionalDependencies,
    manifest.peerDependencies,
  ]) {
    if (!section) continue;

    for (const depName of Object.keys(section)) {
      if (byName.has(depName)) seen.add(depName);
    }
  }

  return [...seen];
}

function readPendingChangesetPackages(root, byName) {
  const changesetDir = join(root, ".changeset");

  if (!existsSync(changesetDir)) return new Set();

  const names = new Set();

  for (const file of readdirSync(changesetDir)) {
    if (!file.endsWith(".md") || file === "README.md") continue;

    const content = readFileSync(join(changesetDir, file), "utf8");

    for (const name of parseChangesetPackages(content)) {
      if (byName.has(name)) names.add(name);
    }
  }

  // Changesets bumps internal dependents (updateInternalDependencies: "patch"), so expand
  // transitive dependents to match the batch `changeset version` will produce.
  const queue = [...names];

  while (queue.length > 0) {
    const current = queue.shift();

    for (const [candidateName, candidate] of byName) {
      if (names.has(candidateName)) continue;

      if (internalDependencyNames(candidate.manifest, byName).includes(current)) {
        names.add(candidateName);
        queue.push(candidateName);
      }
    }
  }

  return names;
}

function collectReleaseSet(root, packages, byName, releaseTagsEnv) {
  if (releaseTagsEnv !== undefined && releaseTagsEnv !== "") {
    let parsed;

    try {
      parsed = JSON.parse(releaseTagsEnv);
    } catch (error) {
      throw new Error(`Invalid RELEASE_TAGS JSON: ${error.message}`);
    }

    if (!Array.isArray(parsed) || parsed.some((entry) => entry !== String(entry))) {
      throw new Error("RELEASE_TAGS must be a JSON array of <name>@<version> strings");
    }

    const releasing = new Set();

    for (const raw of parsed) {
      const name = parseTagName(raw);

      if (!byName.has(name)) {
        throw new Error(`Release tag ${raw} does not match a public release package`);
      }

      releasing.add(name);
    }

    return releasing;
  }

  const releasing = readPendingChangesetPackages(root, byName);

  for (const item of packages) {
    if (!resolveTagRef(root, item.manifest.name, item.manifest.version)) {
      releasing.add(item.manifest.name);
    }
  }

  return releasing;
}

export function checkReleaseDependencies(root = defaultRoot, releaseTagsEnv = undefined) {
  const { packages, byName } = loadReleasePackages(root);
  const releasing = collectReleaseSet(root, packages, byName, releaseTagsEnv);
  const violations = [];

  if (releasing.size === 0) {
    return { releasing: [], violations };
  }

  const seenPairs = new Set();

  for (const pkgName of releasing) {
    const pkg = byName.get(pkgName);

    if (!pkg) continue;

    for (const depName of internalDependencyNames(pkg.manifest, byName)) {
      if (releasing.has(depName)) continue;

      const pairKey = `${pkgName}->${depName}`;

      if (seenPairs.has(pairKey)) continue;

      seenPairs.add(pairKey);

      const dep = byName.get(depName);
      const resolvedTag = resolveTagRef(root, dep.manifest.name, dep.manifest.version);

      if (!resolvedTag) {
        violations.push({
          pkgName,
          depName,
          depVersion: dep.manifest.version,
          depPath: dep.path,
          tag: `${dep.manifest.name}@${dep.manifest.version}`,
          commitCount: null,
          reason: "missing-tag",
        });
        continue;
      }

      const countOutput = runGit(root, [
        "rev-list",
        "--count",
        `${resolvedTag.ref}..HEAD`,
        "--",
        `${dep.path}/src`,
        `${dep.path}/package.json`,
        ":(exclude,glob)**/*.test.*",
        ":(exclude,glob)**/*.spec.*",
      ]);

      const commitCount = Number.parseInt(countOutput, 10);

      if (Number.isNaN(commitCount)) {
        throw new Error(`Unexpected git rev-list output for ${depName}: ${countOutput}`);
      }

      if (commitCount > 0) {
        violations.push({
          pkgName,
          depName,
          depVersion: dep.manifest.version,
          depPath: dep.path,
          tag: resolvedTag.tag,
          commitCount,
          reason: "unreleased-commits",
        });
      }
    }
  }

  return { releasing: [...releasing], violations };
}

export function formatViolations(violations) {
  const lines = ["Release dependency freshness check failed:"];

  for (const violation of violations) {
    if (violation.reason === "missing-tag") {
      lines.push(
        `  - ${violation.pkgName} depends on ${violation.depName}, whose current version (${violation.tag}) has no release tag and is not in this release batch.`,
        `    Add a changeset for ${violation.depName} (run \`bun run changeset\`) or release it together with ${violation.pkgName}.`,
      );
      continue;
    }

    lines.push(
      `  - ${violation.pkgName} depends on ${violation.depName}, which has ${violation.commitCount} unreleased commit(s) in ${violation.depPath}/src or ${violation.depPath}/package.json since ${violation.tag}.`,
      `    Add a changeset for ${violation.depName} (run \`bun run changeset\`) so it is released together with ${violation.pkgName}.`,
    );
  }

  return lines.join("\n");
}

function isMain() {
  return (
    Boolean(process.argv[1]) && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
  );
}

if (isMain()) {
  const { releasing, violations } = checkReleaseDependencies(defaultRoot, process.env.RELEASE_TAGS);

  if (violations.length > 0) {
    console.error(formatViolations(violations));
    process.exit(1);
  }

  if (releasing.length === 0) {
    console.log("Release dependency freshness check passed (no pending releases).");
  } else {
    console.log(
      `Release dependency freshness check passed for ${releasing.length} package(s): ${releasing.join(", ")}`,
    );
  }
}
