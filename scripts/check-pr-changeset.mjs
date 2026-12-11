import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseChangesetPackages } from "./check-release-deps.mjs";

const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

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

  return result.stdout;
}

function loadReleasePackages(root) {
  const entries = JSON.parse(readFileSync(join(root, "scripts/release-packages.json"), "utf8"));
  const packages = [];

  for (const pkgPath of entries) {
    const manifest = JSON.parse(readFileSync(join(root, pkgPath, "package.json"), "utf8"));

    packages.push({ path: pkgPath, name: manifest.name });
  }

  return packages;
}

export function checkPrChangesets(root = defaultRoot, baseRef = process.env.BASE || "origin/main") {
  const diffOutput = runGit(root, ["diff", "--no-renames", "--name-only", `${baseRef}...HEAD`]);

  const changedFiles = diffOutput
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const packages = loadReleasePackages(root);
  const affected = new Set();

  const isTestFile = (file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);

  for (const file of changedFiles) {
    for (const pkg of packages) {
      if (
        (file.startsWith(`${pkg.path}/src/`) && !isTestFile(file)) ||
        file === `${pkg.path}/package.json`
      ) {
        affected.add(pkg.name);
      }
    }
  }

  if (affected.size === 0) {
    return { affected: [], covered: [], missing: [] };
  }

  const covered = new Set();

  for (const file of changedFiles) {
    if (!/^\.changeset\/[^/]+\.md$/.test(file) || file === ".changeset/README.md") continue;

    const fullPath = join(root, file);

    if (!existsSync(fullPath)) continue;

    const content = readFileSync(fullPath, "utf8");

    for (const pkgName of parseChangesetPackages(content)) {
      covered.add(pkgName);
    }
  }

  const missing = [];

  for (const pkgName of affected) {
    if (!covered.has(pkgName)) missing.push(pkgName);
  }

  return {
    affected: [...affected],
    covered: [...covered],
    missing,
  };
}

export function formatMissingChangesets(missing) {
  const lines = ["Missing changeset coverage for affected public package(s):"];

  for (const pkgName of missing) {
    lines.push(`  - ${pkgName}`);
  }

  lines.push(
    "",
    "Run `bun run changeset` to add a `.changeset/*.md` file covering every affected package,",
    "or add the `no-changeset` label to this PR if the changes are internal-only.",
  );

  return lines.join("\n");
}

function isMain() {
  return (
    Boolean(process.argv[1]) && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
  );
}

if (isMain()) {
  const baseRef = process.env.BASE || "origin/main";
  const result = checkPrChangesets(defaultRoot, baseRef);

  if (result.missing.length > 0) {
    console.error(formatMissingChangesets(result.missing));
    process.exit(1);
  }

  if (result.affected.length === 0) {
    console.log("PR changeset check passed (no public package source or manifest changes).");
  } else {
    console.log(
      `PR changeset check passed for ${result.affected.length} package(s): ${result.affected.join(", ")}`,
    );
  }
}
