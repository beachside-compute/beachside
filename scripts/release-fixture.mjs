import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

const temporary = mkdtempSync(join(tmpdir(), "beachside-release-fixture-"));

function run(command, args, cwd = temporary, env = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });

  if (result.error || result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed:\n${result.error ?? ""}${result.stdout}${result.stderr}`,
    );

  return result.stdout.trim();
}

function copyTree(source, destination) {
  cpSync(source, destination, {
    recursive: true,
    filter: (path) =>
      !path.split("/").includes("node_modules") && !path.split("/").includes(".git"),
  });
}

function changeset(name, bumps, summary) {
  const header = Object.entries(bumps)
    .map(([pkg, bump]) => `${JSON.stringify(pkg)}: ${bump}`)
    .join("\n");

  writeFileSync(join(temporary, ".changeset", `${name}.md`), `---\n${header}\n---\n\n${summary}\n`);
}

function readVersions(paths) {
  return Object.fromEntries(
    paths.map((path) => {
      const manifest = JSON.parse(readFileSync(join(temporary, path, "package.json"), "utf8"));

      return [manifest.name, manifest.version];
    }),
  );
}

function assertEqual(actual, expected, message) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);

  if (left !== right) throw new Error(`${message}\n  actual:   ${left}\n  expected: ${right}`);
}

try {
  for (const name of ["package.json", "bun.lock", "tsconfig.json", ".gitignore"]) {
    cpSync(join(root, name), join(temporary, name));
  }

  for (const name of ["packages", "scripts", ".changeset", "examples", "skills"]) {
    copyTree(join(root, name), join(temporary, name));
  }

  for (const app of readdirSync(join(root, "apps"))) {
    const manifest = join(root, "apps", app, "package.json");

    if (existsSync(manifest)) {
      mkdirSync(join(temporary, "apps", app), { recursive: true });
      cpSync(manifest, join(temporary, "apps", app, "package.json"));
    }
  }

  // Packed recovery qualification compiles the public documentation example.
  copyTree(join(root, "apps/docs/examples"), join(temporary, "apps/docs/examples"));

  for (const file of readdirSync(join(temporary, ".changeset"))) {
    if (file.endsWith(".md") && file !== "README.md") rmSync(join(temporary, ".changeset", file));
  }

  const paths = JSON.parse(readFileSync(join(temporary, "scripts/release-packages.json"), "utf8"));

  const workspacePaths = Object.keys(
    Bun.JSONC.parse(readFileSync(join(temporary, "bun.lock"), "utf8")).workspaces,
  );

  const privateBefore = new Map(
    workspacePaths
      .filter((path) => path && !paths.includes(path))
      .map((path) => [
        path,
        JSON.parse(readFileSync(join(temporary, path, "package.json"), "utf8")),
      ]),
  );

  for (const path of paths) {
    const file = join(temporary, path, "package.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));

    // Exercise both historical releases and a new independent package awaiting its first release.
    manifest.version = manifest.name === "@beachside/pi-otel" ? "0.0.0" : "0.1.0";
    manifest.private = false;
    manifest.repository = {
      type: "git",
      url: "git+https://github.com/beachside-compute/beachside.git",
    };
    writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
    writeFileSync(
      join(temporary, path, "CHANGELOG.md"),
      "# Changelog\n\n## 0.1.0\n\nFixture release.\n",
    );
  }

  const emptyStatus = join(temporary, "empty-changeset-status.json");

  writeFileSync(
    emptyStatus,
    JSON.stringify({ releases: [{ name: "private-fixture", type: "none" }] }),
  );

  const noChange = spawnSync("node", ["scripts/assert-pending-changesets.mjs", emptyStatus], {
    cwd: temporary,
    encoding: "utf8",
  });

  if (noChange.status === 0 || !noChange.stderr.includes("No publishable package releases"))
    throw new Error("Version preparation accepted a no-change/private-only status");

  run("bun", ["scripts/refresh-workspace-lock.mjs"]);

  if (!existsSync(join(temporary, "node_modules/.bin/changeset")))
    run("bun", ["add", "-d", "@changesets/cli@3.0.0", "@changesets/changelog-github@1.0.0"]);

  run("git", ["init", "-b", "main"]);
  run("git", ["config", "user.name", "Release Fixture"]);
  run("git", ["config", "user.email", "release-fixture@example.invalid"]);
  run("git", ["add", "."]);
  run("git", ["commit", "-m", "fixture baseline"]);
  // Simulate the historical lockstep tag before switching to independent per-package releases.
  run("git", ["tag", "v0.1.0"]);

  const baselineArtifacts = join(temporary, "baseline-artifacts");

  run("bun", ["scripts/release.mjs", "check"]);
  run("bun", ["scripts/release.mjs", "dry-run"], temporary, {
    RELEASE_ARTIFACTS: baselineArtifacts,
  });

  const baselineMeta = JSON.parse(
    readFileSync(join(baselineArtifacts, "release-metadata.json"), "utf8"),
  );

  assertEqual(
    baselineMeta.packages.length,
    paths.length,
    "Baseline dry-run should pack all workspace packages",
  );
  assertEqual(
    baselineMeta.releases,
    [],
    "Historical v0.1.0 lockstep tag should cover all baseline packages",
  );
  console.log("Historical v<version> cutover: baseline packages recognized as already released");

  const githubToken = process.env.GITHUB_TOKEN || run("gh", ["auth", "token"]);

  const registryFile = join(temporary, "fake-registry.json");

  const releaseFile = join(temporary, "fake-github-releases.json");

  const fakeBin = join(temporary, "fake-bin");

  mkdirSync(fakeBin);
  writeFileSync(
    join(fakeBin, "npm"),
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const state = JSON.parse(fs.readFileSync(process.env.FAKE_REGISTRY_STATE, "utf8"));
const metadata = JSON.parse(fs.readFileSync(path.join(process.env.RELEASE_QUALIFIED_ARTIFACTS, "release-metadata.json"), "utf8"));
const args = process.argv.slice(2);
if (args[0] === "view") {
  if (args[2] === "dist-tags") {
    if (!state.tags[args[1]]) { console.error("E404"); process.exit(1); }
    console.log(JSON.stringify(state.tags[args[1]]));
  } else {
    if (!state.packages[args[1]]) { console.error("E404"); process.exit(1); }
    console.log(JSON.stringify(state.packages[args[1]]));
  }
} else if (args[0] === "publish") {
  const item = metadata.releases.find(x => x.archive === path.basename(args[1]));
  if (!item) process.exit(2);
  const key = \`\${item.name}@\${item.version}\`;
  if (state.packages[key]) process.exit(2);
  const distTag = args[args.indexOf("--tag") + 1];
  state.packages[key] = item.integrity;
  state.tags[item.name] = { ...(state.tags[item.name] ?? {}), [distTag]: item.version };
  state.publishedOrder.push(key);
  fs.writeFileSync(process.env.FAKE_REGISTRY_STATE, JSON.stringify(state));
} else process.exit(3);
`,
  );
  writeFileSync(
    join(fakeBin, "gh"),
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] !== "release") process.exit(3);
const releases = fs.existsSync(process.env.FAKE_RELEASE_FILE)
  ? JSON.parse(fs.readFileSync(process.env.FAKE_RELEASE_FILE, "utf8"))
  : {};
if (args[1] === "view") {
  if (process.env.FAKE_GH_VIEW_ERROR === "true") { console.error("transport unavailable"); process.exit(1); }
  const entry = releases[args[2]];
  if (!entry) { console.error("release not found"); process.exit(1); }
  console.log(JSON.stringify(entry));
} else if (args[1] === "create") {
  const tag = args[2];
  const file = args[args.indexOf("--notes-file") + 1];
  const titleIndex = args.indexOf("--title");
  releases[tag] = {
    title: titleIndex >= 0 ? args[titleIndex + 1] : tag,
    body: fs.readFileSync(file, "utf8"),
    isDraft: false,
    isPrerelease: args.includes("--prerelease"),
  };
  fs.writeFileSync(process.env.FAKE_RELEASE_FILE, JSON.stringify(releases));
} else process.exit(3);
`,
  );
  chmodSync(join(fakeBin, "npm"), 0o755);
  chmodSync(join(fakeBin, "gh"), 0o755);

  const initialVersions = readVersions(paths);

  // 1. A CLI-only change leaves the other packages untouched.
  changeset("fixture-cli-only", { "@beachside/cli": "patch" }, "Verify a CLI-only release.");
  run("bunx", ["changeset", "version"], temporary, { GITHUB_TOKEN: githubToken });
  run("bun", ["scripts/refresh-workspace-lock.mjs"]);
  run("bun", ["install", "--frozen-lockfile"]);
  run("bun", ["scripts/release.mjs", "check"]);

  const afterCliVersions = readVersions(paths);

  assertEqual(
    afterCliVersions,
    { ...initialVersions, "@beachside/cli": "0.1.1" },
    "CLI-only changeset should bump only @beachside/cli",
  );

  for (const [path, oldManifest] of privateBefore) {
    const current = JSON.parse(readFileSync(join(temporary, path, "package.json"), "utf8"));

    if (current.private !== oldManifest.private || current.version !== oldManifest.version)
      throw new Error(`Private workspace was versioned: ${path}`);
  }

  const cliArtifacts = join(temporary, "cli-artifacts");

  // Instrumentation and CLI versions are compiled from manifests; rebuild before qualifying.
  run("bun", ["run", "build:packages"]);
  run("git", ["add", ".changeset", "packages", "package.json", "bun.lock"]);
  run("git", ["commit", "-m", "version cli fixture package"]);
  run("git", ["update-ref", "refs/remotes/origin/main", run("git", ["rev-parse", "HEAD"])]);
  run("bun", ["scripts/release.mjs", "dry-run"], temporary, { RELEASE_ARTIFACTS: cliArtifacts });

  const cliQualified = JSON.parse(
    readFileSync(join(cliArtifacts, "release-metadata.json"), "utf8"),
  );

  assertEqual(
    cliQualified.releases.map((entry) => entry.tag),
    ["@beachside/cli@0.1.1"],
    "CLI-only dry-run should target only @beachside/cli@0.1.1",
  );
  const cliNotes = readFileSync(join(cliArtifacts, cliQualified.releases[0].notesFile), "utf8");

  if (!cliNotes.includes("Verify a CLI-only release."))
    throw new Error("CLI per-package release notes missed its changelog summary");

  run("bun", ["scripts/check-installers.mjs"], temporary, { RELEASE_ARTIFACTS: cliArtifacts });
  run("bun", ["packages/sdk-qualification/package-smoke.mjs"]);

  // Tag and publish CLI-only release, then verify tag-triggered manual workflow_dispatch dry-run + rerun.
  run("git", ["tag", "@beachside/cli@0.1.1"]);
  writeFileSync(
    registryFile,
    JSON.stringify({
      // Prior v0.1.0 lockstep packages are already on npm; only @beachside/cli@0.1.1 is new.
      packages: Object.fromEntries(
        cliQualified.packages
          .filter((item) => item.name !== "@beachside/cli")
          .map((item) => [`${item.name}@${item.version}`, item.integrity]),
      ),
      tags: Object.fromEntries(
        cliQualified.packages.map((item) => [
          item.name,
          { latest: item.name === "@beachside/cli" ? "0.1.0" : item.version },
        ]),
      ),
      publishedOrder: [],
    }),
  );

  const cliPublishEnv = {
    PATH: `${fakeBin}:${process.env.PATH}`,
    RELEASE_ARTIFACTS: join(temporary, "cli-publish-artifacts"),
    RELEASE_QUALIFIED_ARTIFACTS: cliArtifacts,
    RELEASE_TAGS: JSON.stringify(["@beachside/cli@0.1.1"]),
    RELEASE_APPROVED: "true",
    GITHUB_ACTIONS: "true",
    FAKE_REGISTRY_STATE: registryFile,
    FAKE_RELEASE_FILE: releaseFile,
  };

  run("bun", ["scripts/release.mjs", "publish"], temporary, cliPublishEnv);
  const afterCliRegistry = JSON.parse(readFileSync(registryFile, "utf8"));
  const afterCliReleases = JSON.parse(readFileSync(releaseFile, "utf8"));

  assertEqual(
    afterCliRegistry.publishedOrder,
    ["@beachside/cli@0.1.1"],
    "CLI-only publish should publish only @beachside/cli@0.1.1",
  );
  assertEqual(
    Object.keys(afterCliReleases),
    ["@beachside/cli@0.1.1"],
    "CLI-only publish should create only the @beachside/cli@0.1.1 GitHub release",
  );

  // Tag-triggered manual workflow_dispatch (tag already exists -> explicit RELEASE_TAGS).
  const cliManualArtifacts = join(temporary, "cli-manual-artifacts");

  run("bun", ["scripts/release.mjs", "dry-run"], temporary, {
    RELEASE_ARTIFACTS: cliManualArtifacts,
    RELEASE_TAGS: JSON.stringify(["@beachside/cli@0.1.1"]),
  });
  rmSync(cliPublishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });
  run("bun", ["scripts/release.mjs", "publish"], temporary, {
    ...cliPublishEnv,
    RELEASE_QUALIFIED_ARTIFACTS: cliManualArtifacts,
  });
  console.log(
    "CLI-only independent release: single-package bump, mixed-version installers, tag, publish and tag-triggered rerun passed",
  );

  // 2. Provider-only change: bumps ONLY @beachside/daytona (devDependencies on daytona do not cascade).
  changeset(
    "fixture-daytona-only",
    { "@beachside/daytona": "minor" },
    "Verify a single-provider release.",
  );
  run("bunx", ["changeset", "version"], temporary, { GITHUB_TOKEN: githubToken });
  run("bun", ["scripts/refresh-workspace-lock.mjs"]);
  run("bun", ["install", "--frozen-lockfile"]);
  run("bun", ["scripts/release.mjs", "check"]);

  const afterDaytonaVersions = readVersions(paths);

  assertEqual(
    afterDaytonaVersions,
    { ...afterCliVersions, "@beachside/daytona": "0.2.0" },
    "Provider-only changeset should bump only @beachside/daytona",
  );

  const daytonaArtifacts = join(temporary, "daytona-artifacts");

  run("bun", ["scripts/release.mjs", "dry-run"], temporary, {
    RELEASE_ARTIFACTS: daytonaArtifacts,
  });

  const daytonaQualified = JSON.parse(
    readFileSync(join(daytonaArtifacts, "release-metadata.json"), "utf8"),
  );

  assertEqual(
    daytonaQualified.releases.map((entry) => entry.tag),
    ["@beachside/daytona@0.2.0"],
    "Provider-only dry-run should target only @beachside/daytona@0.2.0",
  );
  console.log("Provider-only independent release: only @beachside/daytona@0.2.0 targeted");

  // 3. @beachside/adapter bump cascades to all runtime dependents in topological order.
  changeset(
    "fixture-adapter-cascade",
    { "@beachside/adapter": "minor" },
    "Verify @beachside/adapter cascading release.",
  );
  run("bunx", ["changeset", "version"], temporary, { GITHUB_TOKEN: githubToken });
  run("bun", ["scripts/refresh-workspace-lock.mjs"]);
  run("bun", ["install", "--frozen-lockfile"]);
  run("bun", ["scripts/release.mjs", "check"]);

  const afterAdapterVersions = readVersions(paths);

  const expectedCascadeVersions = Object.fromEntries(
    Object.entries(afterDaytonaVersions).map(([name, version]) => {
      if (name === "@beachside/pi-otel") return [name, version];

      if (name === "@beachside/adapter") return [name, "0.2.0"];
      const [major, minor, patch] = version.split(".").map(Number);

      return [name, `${major}.${minor}.${patch + 1}`];
    }),
  );

  assertEqual(
    afterAdapterVersions,
    expectedCascadeVersions,
    "@beachside/adapter minor bump should cascade a patch bump to all runtime dependents",
  );

  run("bun", ["run", "build:packages"]);
  run("git", ["add", ".changeset", "packages", "package.json", "bun.lock"]);
  run("git", ["commit", "-m", "version adapter cascade fixture packages"]);
  run("git", ["update-ref", "refs/remotes/origin/main", run("git", ["rev-parse", "HEAD"])]);

  const cascadeArtifacts = join(temporary, "cascade-artifacts");

  run("bun", ["scripts/release.mjs", "dry-run"], temporary, {
    RELEASE_ARTIFACTS: cascadeArtifacts,
  });

  const qualified = JSON.parse(
    readFileSync(join(cascadeArtifacts, "release-metadata.json"), "utf8"),
  );

  assertEqual(
    qualified.releases.map((entry) => entry.name).sort(),
    Object.keys(afterAdapterVersions)
      .filter((name) => name !== "@beachside/pi-otel")
      .sort(),
    "Adapter releases should leave the independent Pi extension alone",
  );
  const releaseOrder = qualified.releases.map((entry) => entry.name);

  if (
    releaseOrder[0] !== "@beachside/adapter" ||
    releaseOrder.indexOf("beachside") > releaseOrder.indexOf("@beachside/cli")
  )
    throw new Error(`Invalid topological release order: ${releaseOrder.join(", ")}`);

  for (const entry of qualified.releases) run("git", ["tag", entry.tag]);

  const first = qualified.releases[0];
  const last = qualified.releases.at(-1);

  writeFileSync(
    registryFile,
    JSON.stringify({
      packages: { [first.tag]: first.integrity },
      tags: {
        // Bootstrap placeholders hold latest until the first real release.
        ...Object.fromEntries(qualified.releases.map((item) => [item.name, { latest: "0.0.0" }])),
        [first.name]: { latest: first.version },
      },
      publishedOrder: [],
    }),
  );

  const publishEnv = {
    PATH: `${fakeBin}:${process.env.PATH}`,
    RELEASE_ARTIFACTS: join(temporary, "publish-artifacts"),
    RELEASE_QUALIFIED_ARTIFACTS: cascadeArtifacts,
    RELEASE_TAGS: JSON.stringify(qualified.releases.map((entry) => entry.tag)),
    RELEASE_APPROVED: "true",
    GITHUB_ACTIONS: "true",
    FAKE_REGISTRY_STATE: registryFile,
    FAKE_RELEASE_FILE: releaseFile,
  };

  const unpublishedRegistry = readFileSync(registryFile, "utf8");
  const fixtureNotes = readFileSync(join(cascadeArtifacts, first.notesFile), "utf8");
  const releasesBefore = readFileSync(releaseFile, "utf8");

  for (const wrongState of [
    { body: fixtureNotes, isDraft: true, isPrerelease: false },
    { body: fixtureNotes, isDraft: false, isPrerelease: true },
  ]) {
    writeFileSync(
      releaseFile,
      JSON.stringify({ ...JSON.parse(releasesBefore), [first.tag]: wrongState }),
    );
    rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });

    const rejected = spawnSync("bun", ["scripts/release.mjs", "publish"], {
      cwd: temporary,
      env: { ...process.env, ...publishEnv },
      encoding: "utf8",
    });

    if (
      rejected.status === 0 ||
      !rejected.stderr.includes("draft or prerelease state does not match") ||
      readFileSync(registryFile, "utf8") !== unpublishedRegistry
    )
      throw new Error(`Invalid GitHub release state allowed npm publication: ${rejected.stderr}`);
  }

  writeFileSync(releaseFile, releasesBefore);
  rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });

  const ghFailure = spawnSync("bun", ["scripts/release.mjs", "publish"], {
    cwd: temporary,
    env: { ...process.env, ...publishEnv, FAKE_GH_VIEW_ERROR: "true" },
    encoding: "utf8",
  });

  if (
    ghFailure.status === 0 ||
    !ghFailure.stderr.includes(
      `Cannot inspect GitHub release state for ${first.tag}: transport unavailable`,
    ) ||
    readFileSync(registryFile, "utf8") !== unpublishedRegistry
  )
    throw new Error("GitHub inspection failure allowed npm publication");

  const bootstrapped = JSON.parse(unpublishedRegistry);

  delete bootstrapped.tags[last.name];
  writeFileSync(registryFile, JSON.stringify(bootstrapped));
  rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });

  const unbootstrapped = spawnSync("bun", ["scripts/release.mjs", "publish"], {
    cwd: temporary,
    env: { ...process.env, ...publishEnv },
    encoding: "utf8",
  });

  if (
    unbootstrapped.status === 0 ||
    !unbootstrapped.stderr.includes(`${last.name} not on npm yet; nothing was published`) ||
    readFileSync(registryFile, "utf8") !== JSON.stringify(bootstrapped)
  )
    throw new Error(`Package missing from npm allowed a partial publish: ${unbootstrapped.stderr}`);

  writeFileSync(registryFile, unpublishedRegistry);

  // Manual single-package resume of @beachside/cli must fail if beachside@0.1.1 is not on npm yet.
  const cliCascadeOnlyArtifacts = join(temporary, "cli-cascade-only-artifacts");
  const cliCascadeTag = qualified.releases.find((entry) => entry.name === "@beachside/cli").tag;

  run("bun", ["scripts/release.mjs", "dry-run"], temporary, {
    RELEASE_ARTIFACTS: cliCascadeOnlyArtifacts,
    RELEASE_TAGS: JSON.stringify([cliCascadeTag]),
  });
  rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });

  const missingDep = spawnSync("bun", ["scripts/release.mjs", "publish"], {
    cwd: temporary,
    env: {
      ...process.env,
      ...publishEnv,
      RELEASE_QUALIFIED_ARTIFACTS: cliCascadeOnlyArtifacts,
      RELEASE_TAGS: JSON.stringify([cliCascadeTag]),
    },
    encoding: "utf8",
  });

  if (
    missingDep.status === 0 ||
    !missingDep.stderr.includes("depends on beachside@0.1.1, which is not published on npm") ||
    readFileSync(registryFile, "utf8") !== unpublishedRegistry
  )
    throw new Error(
      `Single-package resume published with unpublished internal dependency: ${missingDep.stderr}`,
    );

  rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });
  run("bun", ["scripts/release.mjs", "publish"], temporary, publishEnv);
  const published = JSON.parse(readFileSync(registryFile, "utf8"));
  const publishedReleases = JSON.parse(readFileSync(releaseFile, "utf8"));

  assertEqual(
    published.publishedOrder,
    qualified.releases.slice(1).map((entry) => entry.tag),
    "Partial publish should skip already-published first package and publish remaining in topological order",
  );

  for (const entry of qualified.releases) {
    if (!publishedReleases[entry.tag])
      throw new Error(`Missing GitHub release for ${entry.tag} after cascade publish`);
  }

  rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });
  run("bun", ["scripts/release.mjs", "publish"], temporary, publishEnv);

  for (const wrongState of [
    { ...publishedReleases[first.tag], isDraft: true },
    { ...publishedReleases[first.tag], isPrerelease: true },
  ]) {
    writeFileSync(releaseFile, JSON.stringify({ ...publishedReleases, [first.tag]: wrongState }));
    rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });

    const badRelease = spawnSync("bun", ["scripts/release.mjs", "publish"], {
      cwd: temporary,
      env: { ...process.env, ...publishEnv },
      encoding: "utf8",
    });

    if (
      badRelease.status === 0 ||
      !badRelease.stderr.includes("draft or prerelease state does not match")
    )
      throw new Error("Existing GitHub release with wrong draft or prerelease state was accepted");
  }

  writeFileSync(releaseFile, JSON.stringify(publishedReleases));
  console.log(
    "Mock GitHub releases: per-package releases created, exact rerun accepted; draft and wrong prerelease state rejected",
  );

  const metadataPath = join(cascadeArtifacts, "release-metadata.json");
  const originalMetadata = readFileSync(metadataPath, "utf8");

  const changedMetadata = {
    ...qualified,
    releases: qualified.releases.map((entry, index) =>
      index === 0 ? { ...entry, notesHash: "wrong-notes-fixture" } : entry,
    ),
  };

  writeFileSync(metadataPath, JSON.stringify(changedMetadata));
  rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });

  const wrongArtifact = spawnSync("bun", ["scripts/release.mjs", "publish"], {
    cwd: temporary,
    env: { ...process.env, ...publishEnv },
    encoding: "utf8",
  });

  if (
    wrongArtifact.status === 0 ||
    !wrongArtifact.stderr.includes("differ from the qualified dry run")
  )
    throw new Error("Mismatched qualified release metadata was not rejected");

  writeFileSync(metadataPath, originalMetadata);

  const conflicting = {
    ...published,
    packages: { ...published.packages, [first.tag]: "sha512-conflicting-fixture" },
  };

  writeFileSync(registryFile, JSON.stringify(conflicting));
  rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });

  const blocked = spawnSync("bun", ["scripts/release.mjs", "publish"], {
    cwd: temporary,
    env: { ...process.env, ...publishEnv },
    encoding: "utf8",
  });

  if (blocked.status === 0 || !blocked.stderr.includes("already exists with different bytes"))
    throw new Error("Conflicting existing registry version was not rejected");

  const wrongTag = {
    ...published,
    tags: { ...published.tags, [first.name]: { latest: "0.1.0" } },
  };

  writeFileSync(registryFile, JSON.stringify(wrongTag));
  rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });

  const tagBlocked = spawnSync("bun", ["scripts/release.mjs", "publish"], {
    cwd: temporary,
    env: { ...process.env, ...publishEnv },
    encoding: "utf8",
  });

  if (tagBlocked.status === 0 || !tagBlocked.stderr.includes("dist-tag"))
    throw new Error("Existing registry version with wrong dist-tag was not rejected");

  const newerTag = {
    packages: {},
    tags: Object.fromEntries(qualified.releases.map((item) => [item.name, { latest: "9.9.9" }])),
    publishedOrder: [],
  };

  writeFileSync(registryFile, JSON.stringify(newerTag));
  rmSync(publishEnv.RELEASE_ARTIFACTS, { recursive: true, force: true });

  const backward = spawnSync("bun", ["scripts/release.mjs", "publish"], {
    cwd: temporary,
    env: { ...process.env, ...publishEnv },
    encoding: "utf8",
  });

  if (
    backward.status === 0 ||
    !backward.stderr.includes("already at newer version") ||
    Object.keys(JSON.parse(readFileSync(registryFile, "utf8")).packages).length !== 0
  )
    throw new Error("Older valid release moved a newer npm dist-tag backward");

  writeFileSync(registryFile, JSON.stringify(published));
  console.log(
    "Mock registry: partial cascade publish completed in topological order, exact rerun skipped, conflicting bytes/tags and backward tag movement rejected",
  );

  // 4. External lock integrity drift check.
  const lockPath = join(temporary, "bun.lock");
  const beforeMutation = readFileSync(lockPath, "utf8");
  const beforePath = join(temporary, "bun-before-negative.lock");

  writeFileSync(beforePath, beforeMutation);
  const mutated = Bun.JSONC.parse(beforeMutation);

  const entry = Object.entries(mutated.packages).find(
    ([, value]) =>
      Array.isArray(value) &&
      !String(value[0]).includes("@workspace:") &&
      String(value[3]).startsWith("sha512-"),
  );

  if (!entry) throw new Error("No external lock integrity entry to mutate");

  entry[1][3] = "sha512-deliberately-invalid-fixture";
  writeFileSync(lockPath, JSON.stringify(mutated, null, 2));

  const rejected = spawnSync(
    "bun",
    ["scripts/refresh-workspace-lock.mjs", "--verify-external", beforePath, lockPath],
    {
      cwd: temporary,
      encoding: "utf8",
    },
  );

  if (
    rejected.status === 0 ||
    !rejected.stderr.includes("external package resolutions or integrity")
  )
    throw new Error("External lock drift was not rejected");

  writeFileSync(lockPath, beforeMutation);
  console.log("Changed external lock integrity was rejected before version commit");

  // 5. Independent prerelease.
  run("bunx", ["changeset", "pre", "enter", "next"]);
  changeset("fixture-next", { beachside: "patch" }, "Verify an independent prerelease fixture.");
  run("bunx", ["changeset", "version"], temporary, { GITHUB_TOKEN: githubToken });
  run("bun", ["scripts/refresh-workspace-lock.mjs"]);
  run("bun", ["install", "--frozen-lockfile"]);
  run("bun", ["run", "build:packages"]);

  const afterNextVersions = readVersions(paths);

  assertEqual(
    afterNextVersions,
    {
      ...afterAdapterVersions,
      beachside: "0.1.2-next.0",
      "@beachside/cli": "0.1.3-next.0",
    },
    "Prerelease beachside bump should bump only beachside and @beachside/cli",
  );

  const nextArtifacts = join(temporary, "next-artifacts");

  const nextOutput = run("bun", ["scripts/release.mjs", "dry-run"], temporary, {
    RELEASE_ARTIFACTS: nextArtifacts,
  });

  const nextMeta = JSON.parse(readFileSync(join(nextArtifacts, "release-metadata.json"), "utf8"));

  assertEqual(
    nextMeta.releases.map((item) => ({
      tag: item.tag,
      npmTag: item.npmTag,
      prerelease: item.prerelease,
    })),
    [
      { tag: "beachside@0.1.2-next.0", npmTag: "next", prerelease: true },
      { tag: "@beachside/cli@0.1.3-next.0", npmTag: "next", prerelease: true },
    ],
    "Prerelease dry-run should target only the two prerelease packages on next",
  );

  if (!nextOutput.includes("beachside@0.1.2-next.0 (next)"))
    throw new Error("Prerelease did not select next");

  const latest = spawnSync("bun", ["scripts/release.mjs", "check"], {
    cwd: temporary,
    env: { ...process.env, NPM_TAG: "latest" },
    encoding: "utf8",
  });

  if (latest.status === 0 || !latest.stderr.includes("Prereleases cannot be published to latest"))
    throw new Error("Prerelease promotion to latest was not rejected");

  // Once tagged, a clean dry-run with NPM_TAG=latest ignores already-released prerelease packages.
  for (const item of nextMeta.releases) run("git", ["tag", item.tag]);
  run("bun", ["scripts/release.mjs", "dry-run"], temporary, {
    RELEASE_ARTIFACTS: join(temporary, "next-tagged-artifacts"),
    NPM_TAG: "latest",
  });

  run("bun", ["scripts/check-installers.mjs"], temporary, { RELEASE_ARTIFACTS: nextArtifacts });
  run("bun", ["packages/sdk-qualification/package-smoke.mjs"]);
  console.log(
    "Independent prerelease fixture: next tag, latest rejection, mixed prerelease/stable installers and packed consumers passed",
  );
} finally {
  if (process.env.KEEP_RELEASE_FIXTURE === "true") console.log(`Fixture retained at ${temporary}`);
  else rmSync(temporary, { recursive: true, force: true });
}
