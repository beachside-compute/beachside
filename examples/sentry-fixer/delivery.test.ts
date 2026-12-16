import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identity, maxBytes, receiver, sentry, type Incident } from "./delivery";
import { AccessDenied, openQueueDb, queue, type Investigation, type Lookup } from "./queue";

const source = {
  installation: "48deda3f-f57a-452b-a313-620cd02e50a4",
  project: "1123",
  repositoryId: "314",
  environment: "production" as const,
};

const secret = "fixture-value";
const privateDetail = "private customer detail";
const firstSeen = "2026-12-08T12:20:00.123000+00:00";
const lastSeen = "2026-12-14T14:21:00.999000+00:00";

const issue = {
  title: privateDetail,
  id: "413",
  project: { id: source.project },
  firstSeen,
  lastSeen,
  status: "unresolved",
  substatus: "new",
  issueCategory: "error",
};

const payload = {
  installation: { uuid: source.installation },
  data: { issue },
  action: "created",
};

const verify = sentry(source, secret);

function send(body = JSON.stringify(payload), key = secret, resource = "issue") {
  return new Request("https://receiver.invalid/events", {
    method: "POST",
    body,
    headers: {
      "sentry-hook-signature": createHmac("sha256", key).update(body).digest("hex"),
      "sentry-hook-resource": resource,
    },
  });
}

const lookup: Lookup = async () => ({ state: "unknown" });
const noWrite: Investigation = async () => ({ state: "needs-review" });

test("check the raw body before parsing and return success only after a durable insert", async () => {
  const jobs: Incident[] = [];
  const handle = receiver(verify, (job) => jobs.push(job));
  const invalid = send("broken", "different");

  expect((await handle(invalid)).status).toBe(401);
  expect((await handle(send("broken"))).status).toBe(400);
  const tampered = new Request(send(), { method: "POST", body: JSON.stringify(payload, null, 2) });
  expect((await handle(tampered)).status).toBe(401);
  expect((await handle(send("x".repeat(maxBytes + 1)))).status).toBe(413);
  const oversized = send();
  oversized.headers.set("content-length", String(maxBytes + 1));
  expect((await handle(oversized)).status).toBe(413);
  expect(oversized.bodyUsed).toBe(false);

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(maxBytes));
      controller.enqueue(new Uint8Array(1));
    },
  });

  expect(
    (
      await handle(
        new Request("https://receiver.invalid/events", {
          method: "POST",
          headers: send().headers,
          body: stream,
        }),
      )
    ).status,
  ).toBe(413);
  expect(jobs).toEqual([]);

  const fail = receiver(verify, () => {
    throw new Error(privateDetail);
  });

  const unavailable = await fail(send());
  expect(unavailable.status).toBe(503);
  expect(await unavailable.text()).toBe("");
  expect((await handle(send(JSON.stringify(payload, null, 2)))).status).toBe(202);
  expect(jobs).toEqual([
    { ...source, kind: "created", issue: "413", observed: "2026-12-08T12:20:00.123Z" },
  ]);
  expect(JSON.stringify(jobs)).not.toContain(privateDetail);
});

test("check routes and headers before reading and cancel a stalled request", async () => {
  const accept = receiver(verify, () => {
    throw new Error("Unexpected delivery");
  });

  const url = "https://receiver.invalid/events";
  expect((await accept(new Request("https://receiver.invalid/health"))).status).toBe(204);
  expect((await accept(new Request(url))).status).toBe(404);
  expect((await accept(new Request(url + "/other", { method: "POST" }))).status).toBe(404);

  for (const signature of [null, "bad"]) {
    const req = send();
    req.headers.delete("sentry-hook-signature");

    if (signature) req.headers.set("sentry-hook-signature", signature);
    expect((await accept(req)).status).toBe(401);
    expect(req.bodyUsed).toBe(false);
  }

  const badLength = send();
  badLength.headers.set("content-length", "1x");
  expect((await accept(badLength)).status).toBe(400);
  expect(badLength.bodyUsed).toBe(false);
  let cancelled = false;

  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4));
    },
    cancel() {
      cancelled = true;
    },
  });

  expect(
    (await accept(new Request(url, { method: "POST", headers: send().headers, body }))).status,
  ).toBe(408);
  expect(cancelled).toBe(true);
});

test("only route errors from the configured installation and project, with a distinct regression identity", async () => {
  const db = openQueueDb(":memory:");
  const work = queue(db, source);
  const handle = receiver(verify, work.accept);

  for (const ignored of [
    { ...payload, action: "assigned" },
    { ...payload, action: "resolved" },
    { ...payload, action: "archived" },
    { ...payload, action: "unresolved", data: { issue: { ...issue, substatus: "escalating" } } },
    { ...payload, installation: { uuid: crypto.randomUUID() } },
    { ...payload, data: { issue: { ...issue, project: { id: "99" } } } },
    { ...payload, data: { issue: { ...issue, issueCategory: "outage" } } },
  ])
    expect((await handle(send(JSON.stringify(ignored)))).status).toBe(204);
  expect((await handle(send(undefined, secret, "comment"))).status).toBe(204);

  const regression = JSON.stringify({
    ...payload,
    action: "unresolved",
    data: { issue: { ...issue, substatus: "regressed" } },
  });

  for (const body of [
    JSON.stringify(payload),
    regression,
    regression,
    JSON.stringify(payload),
    regression.replace(lastSeen, "2026-12-15T12:34:56Z"),
  ])
    expect((await handle(send(body))).status).toBe(202);

  const calls: Incident[] = [];
  await work.drain(async (event) => {
    calls.push(event);

    return { state: "needs-review" };
  }, lookup);
  expect(calls.map((item) => item.kind)).toEqual(["created", "regressed", "regressed"]);
  expect(new Set(calls.map(identity)).size).toBe(3);
  db.close();
});

test("restart after acknowledgement and process overlapping arrivals one at a time", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "fixer-"));
  const path = join(tmp, "jobs.sqlite");
  const db = openQueueDb(path);

  try {
    expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 250 });
    expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    const accept = receiver(verify, queue(db, source).accept);
    expect((await accept(send())).status).toBe(202);
    db.close();
    const restarted = openQueueDb(path);

    try {
      const work = queue(restarted, source);
      const gate = Promise.withResolvers<void>();
      const calls: string[] = [];

      const first = work.drain(async (event) => {
        calls.push(event.issue);
        await gate.promise;

        if (calls.length === 1) throw new AccessDenied();

        return { state: "not-reproduced" };
      }, lookup);

      await receiver(
        verify,
        work.accept,
      )(send(JSON.stringify({ ...payload, data: { issue: { ...issue, id: "555" } } })));
      await work.drain(noWrite, lookup);
      expect(calls).toEqual(["413"]);
      gate.resolve();
      await first;
      expect(calls).toEqual(["413", "555"]);
      expect(restarted.query("SELECT state FROM jobs ORDER BY rowid").all()).toEqual([
        { state: "access-denied" },
        { state: "not-reproduced" },
      ]);
      expect(JSON.stringify(restarted.query("SELECT * FROM jobs").all())).not.toContain(
        privateDetail,
      );
    } finally {
      restarted.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("recover real checkpoints by reading GitHub only after publication began", async () => {
  const db = openQueueDb(":memory:");
  const work = queue(db, source);
  const accept = receiver(verify, work.accept);
  await accept(send());
  const snapshots: Buffer[] = [];
  let attempts = 0;

  await work.drain(async (_, beforePublish) => {
    snapshots.push(db.serialize());
    beforePublish();
    attempts++;
    queue(db, source);
    snapshots.push(db.serialize());
    beforePublish();
    attempts++;
    throw new Error("Unexpected repeated attempt");
  }, lookup);
  await accept(send());
  await work.drain(noWrite, lookup);
  expect(attempts).toBe(1);
  expect(db.query("SELECT state FROM jobs").get()).toEqual({ state: "unknown" });
  db.close();

  let reads = 0;

  for (const [index, snapshot] of snapshots.entries()) {
    const copy = Database.deserialize(snapshot);
    const restarted = queue(copy, source);
    copy.exec("UPDATE jobs SET updated = 0");
    restarted.recoverAfterRestart();
    expect(copy.query("SELECT state FROM jobs WHERE updated > 0").get()).toEqual({
      state: index === 0 ? "interrupted" : "checking",
    });
    await restarted.drain(noWrite, async () => {
      reads++;

      return { state: "unknown" };
    });
    expect(copy.query("SELECT state FROM jobs").get()).toEqual({
      state: index === 0 ? "interrupted" : "unknown",
    });
    copy.close();
  }

  expect(reads).toBe(1);
});
