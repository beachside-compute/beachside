import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queue } from "./queue";

const source = {
  installation: "48deda3f-f57a-452b-a313-620cd02e50a4",
  project: "1123",
  repositoryId: "314",
  environment: "production" as const,
};

const env = {
  SENTRY_ORG: "acme",
  SENTRY_INSTALLATION: source.installation,
  SENTRY_PROJECT_ID: source.project,
  SENTRY_CLIENT_SECRET: "fixture-key",
  SENTRY_READ_TOKEN: "fixture-read",
  GITHUB_REPOSITORY: "acme/web",
  GITHUB_REPOSITORY_ID: source.repositoryId,
  GITHUB_LOGIN: "custodian",
  GITHUB_TOKEN: "fixture-repo",
  OPENROUTER_API_KEY: "fixture-model",
  OPENROUTER_MODEL: "fixture/model",
};

test("validate settings without printing inputs, starting a listener or writing state", () => {
  const cwd = mkdtempSync(join(tmpdir(), "fixer-cli-"));

  const run = (flag: string, values: Record<string, string>) =>
    Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "main.ts"), flag], {
      cwd,
      env: values,
    });

  try {
    const bad = run("--check", { ...env, SENTRY_PROJECT_ID: "sensitive-value" });
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("SENTRY_PROJECT_ID");
    expect(bad.stderr.toString()).not.toContain("sensitive-value");
    const empty = run("--check", { ...env, SENTRY_CLIENT_SECRET: "" });
    expect(empty.exitCode).toBe(1);
    expect(empty.stderr.toString()).toContain("SENTRY_CLIENT_SECRET");
    expect(empty.stderr.toString()).not.toContain(env.GITHUB_TOKEN);
    expect(run("--check", env).exitCode).toBe(0);
    const missing = run("--status", {});
    expect(missing.exitCode).toBe(74);
    expect(missing.stderr.toString()).toContain("jobs.sqlite");
    expect(missing.stderr.toString()).not.toContain(cwd);
    expect(readdirSync(cwd)).toEqual([]);

    const db = new Database(join(cwd, "jobs.sqlite"));
    queue(db, source).accept({
      ...source,
      issue: "413",
      observed: "2026-12-08T12:20:00.123Z",
      kind: "created",
    });
    db.close();
    const status = run("--status", {});
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout.toString())).toEqual([
      {
        id: expect.any(String),
        issue: "413",
        state: "queued",
        url: null,
        updated: expect.any(Number),
      },
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
