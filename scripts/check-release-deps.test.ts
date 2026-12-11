import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkReleaseDependencies,
  formatViolations,
  parseChangesetPackages,
} from "./check-release-deps.mjs";

let repoDir: string;

function git(args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
  });

  if (result.error || result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }

  return result.stdout.trim();
}

type TestManifest = {
  name: string;
  version: string;
  private: boolean;
  description?: string;
  dependencies?: Record<string, string>;
};

function writeJson(relPath: string, data: TestManifest | string[]): void {
  const fullPath = join(repoDir, relPath);

  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, `${JSON.stringify(data, null, 2)}\n`);
}

function writeText(relPath: string, content: string): void {
  const fullPath = join(repoDir, relPath);

  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, content);
}

function commitAll(message: string): void {
  git(["add", "."]);
  git(["commit", "-m", message]);
}

beforeEach(() => {
  repoDir = mkdtempSync(join(tmpdir(), "beachside-check-release-deps-"));
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.invalid"]);

  writeJson("scripts/release-packages.json", ["packages/adapter", "packages/sdk", "packages/cli"]);
  writeJson("packages/adapter/package.json", {
    name: "@beachside/adapter",
    version: "0.1.0",
    private: false,
  });
  writeText("packages/adapter/src/index.ts", "export const adapter = 1;\n");

  writeJson("packages/sdk/package.json", {
    name: "beachside",
    version: "0.1.0",
    private: false,
    dependencies: {
      "@beachside/adapter": "workspace:*",
    },
  });
  writeText("packages/sdk/src/index.ts", "export const sdk = 1;\n");

  writeJson("packages/cli/package.json", {
    name: "@beachside/cli",
    version: "0.1.0",
    private: false,
    dependencies: {
      "@beachside/adapter": "workspace:*",
      beachside: "workspace:*",
    },
  });
  writeText("packages/cli/src/index.ts", "export const cli = 1;\n");

  commitAll("baseline");
  git(["tag", "@beachside/adapter@0.1.0"]);
  git(["tag", "beachside@0.1.0"]);
  git(["tag", "@beachside/cli@0.1.0"]);
});

afterEach(() => {
  rmSync(repoDir, { recursive: true, force: true });
});

describe("parseChangesetPackages", () => {
  test("parses quoted and unquoted package entries and ignores none", () => {
    const content = `---
"@beachside/adapter": minor
'beachside': patch
@beachside/cli: major
"ignored-pkg": none
---

Summary.
`;

    expect(parseChangesetPackages(content)).toEqual([
      "@beachside/adapter",
      "beachside",
      "@beachside/cli",
    ]);
  });
});

describe("checkReleaseDependencies", () => {
  test("passes when no packages are pending release", () => {
    const result = checkReleaseDependencies(repoDir);

    expect(result.releasing).toEqual([]);
    expect(result.violations).toEqual([]);
  });

  test("passes when dependencies have no src or package.json commits since their last tag", () => {
    writeText("packages/sdk/README.md", "Docs only update.\n");
    writeText("packages/cli/src/index.ts", "export const cli = 2;\n");
    commitAll("docs in sdk and feature in cli");

    writeText(".changeset/cli-bump.md", '---\n"@beachside/cli": patch\n---\n\nCLI update.\n');

    const result = checkReleaseDependencies(repoDir);

    expect(result.releasing).toEqual(["@beachside/cli"]);
    expect(result.violations).toEqual([]);
  });

  test("ignores test-only commits under a dependency's src directory", () => {
    writeText("packages/sdk/src/foo.test.ts", "export {};\n");
    writeText("packages/sdk/src/nested/bar.spec.ts", "export {};\n");
    commitAll("test-only changes under sdk src");

    const result = checkReleaseDependencies(repoDir, JSON.stringify(["@beachside/cli@0.1.0"]));

    expect(result.violations).toEqual([]);
  });

  test("fails when releasing a package whose workspace dependency has unreleased src commits", () => {
    writeText("packages/sdk/src/index.ts", "export const sdk = 2;\n");
    commitAll("unreleased sdk change");

    const result = checkReleaseDependencies(repoDir, JSON.stringify(["@beachside/cli@0.1.0"]));

    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatchObject({
      pkgName: "@beachside/cli",
      depName: "beachside",
      depPath: "packages/sdk",
      tag: "beachside@0.1.0",
      commitCount: 1,
      reason: "unreleased-commits",
    });

    const formatted = formatViolations(result.violations);

    expect(formatted).toContain("@beachside/cli");
    expect(formatted).toContain("beachside");
    expect(formatted).toContain("bun run changeset");
  });

  test("fails when a dependency has unreleased package.json commits", () => {
    writeJson("packages/adapter/package.json", {
      name: "@beachside/adapter",
      version: "0.1.0",
      private: false,
      description: "updated manifest",
    });
    commitAll("adapter manifest change");

    writeText(".changeset/sdk-only.md", '---\n"beachside": patch\n---\n\nSDK update.\n');

    const result = checkReleaseDependencies(repoDir);

    expect(result.violations).toContainEqual(
      expect.objectContaining({
        pkgName: "beachside",
        depName: "@beachside/adapter",
        tag: "@beachside/adapter@0.1.0",
        commitCount: 1,
        reason: "unreleased-commits",
      }),
    );
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        pkgName: "@beachside/cli",
        depName: "@beachside/adapter",
        tag: "@beachside/adapter@0.1.0",
        commitCount: 1,
        reason: "unreleased-commits",
      }),
    );
  });

  test("passes when the modified dependency is released in the same batch", () => {
    writeText("packages/sdk/src/index.ts", "export const sdk = 2;\n");
    commitAll("unreleased sdk change");

    const result = checkReleaseDependencies(
      repoDir,
      JSON.stringify(["beachside@0.1.0", "@beachside/cli@0.1.0"]),
    );

    expect(result.violations).toEqual([]);
  });

  test("expands transitive dependents when reading pending changesets", () => {
    writeText("packages/sdk/src/index.ts", "export const sdk = 2;\n");
    commitAll("unreleased sdk change");

    writeText(
      ".changeset/adapter-bump.md",
      '---\n"@beachside/adapter": patch\n---\n\nAdapter update.\n',
    );

    const result = checkReleaseDependencies(repoDir);

    expect(result.releasing.sort()).toEqual(["@beachside/adapter", "@beachside/cli", "beachside"]);
    expect(result.violations).toEqual([]);
  });

  test("falls back to legacy v<version> tag when package-scoped tag does not exist", () => {
    git(["tag", "-d", "@beachside/adapter@0.1.0"]);
    git(["tag", "v0.1.0"]);
    writeText("packages/adapter/src/index.ts", "export const adapter = 2;\n");
    commitAll("unreleased adapter change after legacy tag");

    const result = checkReleaseDependencies(repoDir, JSON.stringify(["beachside@0.1.0"]));

    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatchObject({
      pkgName: "beachside",
      depName: "@beachside/adapter",
      tag: "v0.1.0",
      commitCount: 1,
    });
  });

  test("fails when a dependency has no release tag and is not in RELEASE_TAGS", () => {
    git(["tag", "-d", "beachside@0.1.0"]);

    const result = checkReleaseDependencies(repoDir, JSON.stringify(["@beachside/cli@0.1.0"]));

    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatchObject({
      pkgName: "@beachside/cli",
      depName: "beachside",
      reason: "missing-tag",
    });
  });
});
