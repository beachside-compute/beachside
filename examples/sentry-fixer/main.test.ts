import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { expect, test } from "bun:test";
import { copyFileSync, symlinkSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openQueueDb, queue, type Investigation, type Lookup } from "./queue";
import { sentry } from "./delivery";
import { listen } from "./main";
import { inbox } from "./inbox";
import { initial, receiptId, signed, subscription } from "./recovery.fixture";
import { event, fixture } from "./upstreams.fixture";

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
    const usage = run("--invalid", env);
    expect(usage.exitCode).toBe(1);
    expect(usage.stderr.toString()).toContain("--check");
    const bad = run("--check", { ...env, SENTRY_PROJECT_ID: "sensitive-value" });
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("SENTRY_PROJECT_ID");
    expect(bad.stderr.toString()).not.toContain("sensitive-value");
    const empty = run("--check", { ...env, SENTRY_CLIENT_SECRET: "" });
    expect(empty.exitCode).toBe(1);
    expect(empty.stderr.toString()).toContain("SENTRY_CLIENT_SECRET");
    expect(empty.stderr.toString()).not.toContain(env.GITHUB_TOKEN);
    expect(run("--check", env).exitCode).toBe(0);
    const key = "whsec_" + Buffer.alloc(32, 5).toString("base64");
    const verify = { BEACHSIDE_VERIFY_ONLY: "1", BEACHSIDE_WEBHOOK_SECRET: key };
    expect(run("--check", verify).exitCode).toBe(0);

    const both = {
      ...env,
      BEACHSIDE_WEBHOOK_SECRET: key,
      BEACHSIDE_SUBSCRIPTION_ID: "sub_" + "f".repeat(48),
    };

    expect(run("--check", both).exitCode).toBe(1);
    const { SENTRY_CLIENT_SECRET: _direct, ...managed } = both;
    expect(run("--check", managed).exitCode).toBe(0);
    const { BEACHSIDE_SUBSCRIPTION_ID: _subscription, ...unbound } = managed;
    const unpinned = run("--check", unbound);
    expect(unpinned.exitCode).toBe(1);
    expect(unpinned.stderr.toString()).not.toContain(key);
    expect(run("--check", { ...verify, BEACHSIDE_WEBHOOK_SECRET: key.slice(0, 30) }).exitCode).toBe(
      1,
    );
    const missing = run("--status", {});
    expect(missing.exitCode).toBe(74);
    expect(missing.stderr.toString()).toContain("jobs.sqlite");
    expect(missing.stderr.toString()).not.toContain(cwd);
    expect(readdirSync(cwd)).toEqual([]);

    const db = openQueueDb(join(cwd, "jobs.sqlite"));
    queue(db, source).accept({
      ...source,
      issue: "413",
      observed: "2026-12-08T12:20:00.123Z",
      kind: "created",
    });

    const notice = {
      notice: "gap" as const,
      code: null,
      messageId: "msg_" + "f".repeat(48),
      subscription: "sub_" + "2".repeat(48),
    };

    queue(db, source).record(notice);
    db.close();
    expect(JSON.parse(run("--notices", {}).stdout.toString())).toEqual([
      {
        kind: "gap",
        message: notice.messageId,
        code: null,
        subscription: notice.subscription,
        updated: expect.any(Number),
      },
    ]);
    const prior = new Database(join(cwd, "jobs.sqlite"));
    prior.exec("DROP TABLE delivery_notices");
    prior.close();
    const legacy = run("--notices", {});
    expect(legacy.exitCode).toBe(0);
    expect(JSON.parse(legacy.stdout.toString())).toEqual([]);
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

test("listen recovers interruptions, authenticates, and shuts down after the accepted job", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "fixer-web-"));
  const dbPath = join(cwd, "jobs.sqlite");
  const seed = openQueueDb(dbPath);
  const observed = "2026-12-08T12:20:00.123Z";
  queue(seed, source).accept({ ...source, issue: "412", observed, kind: "created" });
  seed.exec("UPDATE jobs SET state='investigating'");
  seed.close();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();

  const investigate: Investigation = async () => {
    started.resolve();
    await finish.promise;

    return { state: "needs-review" };
  };

  const lookup: Lookup = async () => ({ state: "unknown" });
  const worker = { investigate, lookup };
  const verify = sentry(source, env.SENTRY_CLIENT_SECRET);
  const hostname = "127.0.0.1";
  const app = listen(source, verify, worker, { hostname, port: 0, dbPath });
  const url = `http://${hostname}:${app.port}`;

  try {
    expect(() =>
      listen(source, verify, worker, { hostname, port: app.port, dbPath: ":memory:" }),
    ).toThrow(expect.objectContaining({ code: "EADDRINUSE" }));
    expect((await fetch(url + "/health")).status).toBe(204);
    expect((await fetch(url + "/events", { method: "POST" })).status).toBe(401);

    const body = JSON.stringify({
      action: "created",
      installation: { uuid: source.installation },
      data: {
        issue: {
          id: "413",
          project: { id: source.project },
          issueCategory: "error",
          status: "unresolved",
          firstSeen: observed,
          lastSeen: observed,
        },
      },
    });

    const headers = {
      "sentry-hook-resource": "issue",
      "sentry-hook-signature": createHmac("sha256", env.SENTRY_CLIENT_SECRET)
        .update(body)
        .digest("hex"),
    };

    expect((await fetch(url + "/events", { method: "POST", headers, body })).status).toBe(202);
    await started.promise;
    const done = app.stop();
    expect(app.stop()).toBe(done);
    finish.resolve();
    await done;
    const db = new Database(dbPath, { readonly: true });

    try {
      expect(db.query("SELECT state FROM jobs ORDER BY rowid").all()).toEqual([
        { state: "interrupted" },
        { state: "needs-review" },
      ]);
    } finally {
      db.close();
    }
  } finally {
    finish.resolve();
    await app.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "the launcher reports contention without starting a second worker",
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "fixer-lock-"));

    try {
      copyFileSync(join(import.meta.dir, "start.sh"), join(cwd, "start.sh"));
      symlinkSync(join(import.meta.dir, "main.ts"), join(cwd, "main.ts"));
      symlinkSync(process.execPath, join(cwd, "bun"));

      const attempt = Bun.spawnSync(["/usr/bin/flock", "-n", ".listener.lock", "sh", "start.sh"], {
        cwd,
        env: { ...env, PATH: "/usr/bin:/bin" },
      });

      expect(attempt.exitCode).toBe(1);
      expect(attempt.stderr.toString()).toContain("Another listener holds .listener.lock");
      expect(attempt.stderr.toString()).not.toContain(env.SENTRY_CLIENT_SECRET);
      expect(readdirSync(cwd)).not.toContain("jobs.sqlite");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("the HTTP receiver deduplicates a retry across restart and reads back a draft after disk loss", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "fixer-inbox-"));
  const worker = fixture({ loseAck: true });
  const key = Buffer.alloc(32, 3);

  const verify = inbox("whsec_" + key.toString("base64"), {
    source,
    subscription: subscription(initial),
  });

  const hostname = "127.0.0.1";

  async function deliver(file: string) {
    const dbPath = join(cwd, file);
    const app = listen(source, verify, worker, { hostname, port: 0, dbPath });

    try {
      const { request } = signed(initial, key, Date.now(), event);

      const reply = await fetch(`http://${hostname}:${app.port}/events`, {
        method: "POST",
        headers: request.headers,
        body: await request.arrayBuffer(),
      });

      expect(reply.status).toBe(202);
    } finally {
      await app.stop();
    }

    const db = new Database(dbPath, { readonly: true });

    try {
      return db.query("SELECT state,json_extract(payload,'$.eventId') eventId FROM jobs").all();
    } finally {
      db.close();
    }
  }

  try {
    const expected = [{ state: "verified", eventId: receiptId }];
    expect(await deliver("first.sqlite")).toEqual(expected);
    expect(await deliver("first.sqlite")).toEqual(expected);
    expect(await deliver("empty.sqlite")).toEqual([{ state: "existing", eventId: receiptId }]);
    expect(worker.models()).toBe(1);
    expect(worker.writes.filter((path) => path === "/pulls")).toHaveLength(1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
