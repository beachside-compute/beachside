import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkPrChangesets, formatMissingChangesets } from "./check-pr-changeset.mjs";

let repoDir: string;
let baseSha: string;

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
  repoDir = mkdtempSync(join(tmpdir(), "beachside-check-pr-changeset-"));
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@example.invalid"]);

  writeJson("scripts/release-packages.json", ["packages/adapter", "packages/sdk"]);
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
  });
  writeText("packages/sdk/src/index.ts", "export const sdk = 1;\n");
  writeText(".changeset/README.md", "# Changesets\n");
  writeText(".changeset/old.md", '---\n"beachside": patch\n---\n\nOld changeset.\n');

  commitAll("baseline");
  baseSha = git(["rev-parse", "HEAD"]);
  git(["checkout", "-b", "feat/test"]);
});

afterEach(() => {
  rmSync(repoDir, { recursive: true, force: true });
});

describe("checkPrChangesets", () => {
  test("passes when no public package src or package.json files changed", () => {
    writeText("README.md", "# Updated\n");
    writeText("packages/sdk/test/example.test.ts", "export {};\n");
    commitAll("docs and tests only");

    const result = checkPrChangesets(repoDir, baseSha);

    expect(result.affected).toEqual([]);
    expect(result.missing).toEqual([]);
  });

  test("ignores test-only files under a package's src directory", () => {
    writeText("packages/sdk/src/foo.test.ts", "export {};\n");
    writeText("packages/sdk/src/nested/bar.spec.ts", "export {};\n");
    commitAll("test-only files under sdk src");

    const result = checkPrChangesets(repoDir, baseSha);

    expect(result.affected).toEqual([]);
    expect(result.missing).toEqual([]);
  });

  test("fails when a public package src file changed without a changeset", () => {
    writeText("packages/sdk/src/index.ts", "export const sdk = 2;\n");
    commitAll("sdk change");

    const result = checkPrChangesets(repoDir, baseSha);

    expect(result.affected).toEqual(["beachside"]);
    expect(result.missing).toEqual(["beachside"]);

    const formatted = formatMissingChangesets(result.missing);

    expect(formatted).toContain("beachside");
    expect(formatted).toContain("bun run changeset");
    expect(formatted).toContain("no-changeset");
  });

  test("fails when only some affected packages are covered by changesets", () => {
    writeJson("packages/adapter/package.json", {
      name: "@beachside/adapter",
      version: "0.1.0",
      private: false,
      description: "updated",
    });
    writeText("packages/sdk/src/index.ts", "export const sdk = 2;\n");
    writeText(".changeset/sdk-only.md", '---\n"beachside": patch\n---\n\nSDK change.\n');
    commitAll("adapter and sdk change with partial changeset");

    const result = checkPrChangesets(repoDir, baseSha);

    expect(result.affected.sort()).toEqual(["@beachside/adapter", "beachside"]);
    expect(result.missing).toEqual(["@beachside/adapter"]);
  });

  test("passes when PR changesets cover all affected packages", () => {
    writeText("packages/adapter/src/index.ts", "export const adapter = 2;\n");
    writeText("packages/sdk/src/index.ts", "export const sdk = 2;\n");
    writeText(
      ".changeset/both.md",
      '---\n"@beachside/adapter": minor\nbeachside: patch\n---\n\nBoth changed.\n',
    );
    commitAll("both changed with changeset");

    const result = checkPrChangesets(repoDir, baseSha);

    expect(result.affected.sort()).toEqual(["@beachside/adapter", "beachside"]);
    expect(result.missing).toEqual([]);
  });

  test("ignores .changeset/README.md and deleted changeset files", () => {
    writeText(".changeset/README.md", '---\n"beachside": patch\n---\n');
    rmSync(join(repoDir, ".changeset/old.md"));
    writeText("packages/sdk/src/index.ts", "export const sdk = 2;\n");
    commitAll("sdk change with README edit and deleted old changeset");

    const result = checkPrChangesets(repoDir, baseSha);

    expect(result.missing).toEqual(["beachside"]);
  });
});
