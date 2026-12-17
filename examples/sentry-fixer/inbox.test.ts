import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { identity, receiver } from "./delivery";
import { inbox } from "./inbox";
import {
  destination,
  initial,
  subscription,
  receiptId,
  diagnoseRegression,
  machine,
  owner,
  pilot,
  recover,
  replacement,
  retention,
  signed,
  upstream,
} from "./recovery.fixture";
import { event, fixture } from "./upstreams.fixture";

test("the same investigator survives an outage, two lost acknowledgements and disk loss", async () => {
  const result = await recover();
  const url = "https://github.com/acme/web/pull/81";
  expect(result.cloud).toMatchObject({
    event: identity(event),
    delivery: "accepted",
    outcome: "unknown",
    revision: 2,
    attempts: [
      { seconds: 0, revision: 1, result: "unavailable" },
      { seconds: 45, revision: 2, result: "timeout" },
      { seconds: 105, revision: 2, result: 202 },
      { seconds: 120, revision: 2, result: 202 },
    ],
  });
  expect(result.jobs).toEqual([{ id: identity(event), state: "verified", url }]);
  expect(result.oldJobs).toBe(0);
  expect(result.modelCalls).toBe(1);
  expect(result.draftWrites).toBe(1);
  expect(result.afterDiskLoss).toEqual({ state: "existing", url });
  expect(result.readBack).toEqual({ state: "existing", url });
  expect(result.recoverySeconds).toBe(45);
});

test("verify signatures and routing before deduplicating by incident across replay IDs", async () => {
  const now = Date.parse(event.observed);
  const app = machine(replacement, () => now);
  const { key, handle, db } = app;

  try {
    const make = () => signed(replacement, key, now, event).request;
    const changedBody = make();
    const changedId = make();
    changedId.headers.set("webhook-id", "msg_" + "f".repeat(64));
    const changedTime = make();
    changedTime.headers.set("webhook-timestamp", String(Math.floor(now / 1000) + 1));

    function resign(body: string, id: string) {
      const request = make();
      const timestamp = request.headers.get("webhook-timestamp");

      const signature = createHmac("sha256", key)
        .update(`${id}.${timestamp}.${body}`)
        .digest("base64");

      request.headers.set("webhook-id", id);
      request.headers.set("webhook-signature", `v1,${signature}`);

      return new Request(request, { method: "POST", body });
    }

    const id = "msg_" + identity(event);
    expect((await handle(resign("{", id))).status).toBe(400);
    const badContract = (await make().text()).replace("sentry.issue", "other.event");
    expect((await handle(resign(badContract, id))).status).toBe(400);

    const nonUTC = signed(replacement, key, now, {
      ...event,
      observed: event.observed.replace("Z", "+00:00"),
    });

    expect((await handle(nonUTC.request)).status).toBe(400);
    const malformedReceipt = (await make().text()).replace(receiptId, "invalid");
    expect((await handle(resign(malformedReceipt, id))).status).toBe(400);
    const nonce = "new-format.123";

    const handshake = resign(
      JSON.stringify({ type: "verification", challenge: nonce, ttl: 10 }),
      "msg_verification_" + "h".repeat(24),
    );

    expect(await (await handle(handshake)).json()).toEqual({ challenge: nonce });
    const missing = make();
    missing.headers.delete("x-mcp-subscription-id");

    for (const request of [
      upstream(),
      changedId,
      changedTime,
      missing,
      new Request(changedBody, { method: "POST", body: (await changedBody.clone().text()) + " " }),
      signed(replacement, key, now - 301_000, event).request,
      signed(replacement, key, now + 301_000, event).request,
      signed(replacement, Buffer.alloc(32), now, event).request,
      signed(initial, key, now, event).request,
      signed({ ...replacement, revision: 1 }, key, now, event).request,
      signed({ ...replacement, inbox: crypto.randomUUID() }, key, now, event).request,
      signed(replacement, key, now, { ...event, repositoryId: "99" }).request,
      signed(replacement, key, now, { ...event, project: "111" }).request,
    ])
      expect((await handle(request)).status).toBe(401);

    const challenge = signed(replacement, key, now);
    const reply = await handle(challenge.request);
    expect(reply.status).toBe(200);
    expect(await reply.text()).toBe(challenge.proof);
    expect(db.query("SELECT id FROM jobs").all()).toEqual([]);
    const wire = await make().text();
    const envelope = z.looseObject({ data: z.looseObject({}) }).parse(JSON.parse(wire));

    const invalidData = JSON.stringify({
      ...envelope,
      data: { ...envelope.data, newMetadata: true },
    });

    expect((await handle(resign(invalidData, id))).status).toBe(400);
    const fresh = resign(JSON.stringify({ ...envelope, newMetadata: true }), id);
    const rotated = "v1," + Buffer.alloc(32).toString("base64");
    fresh.headers.set("webhook-signature", rotated + " " + fresh.headers.get("webhook-signature"));
    expect((await handle(fresh)).status).toBe(202);
    expect(db.query("SELECT json_type(payload, '$.newMetadata') AS extra FROM jobs").get()).toEqual(
      { extra: null },
    );
    const replay = resign(wire, "msg_" + "f".repeat(48));
    expect((await handle(replay)).status).toBe(202);
    expect(
      db
        .query(
          "SELECT json_extract(payload,'$.eventId') AS eventId, json_extract(payload,'$.messageId') AS messageId FROM jobs",
        )
        .all(),
    ).toEqual([{ eventId: receiptId, messageId: id }]);
    expect(db.query("SELECT id FROM jobs").all()).toEqual([{ id: identity(event) }]);
  } finally {
    db.close();
  }
});

test("verification needs no work credentials and gap or termination notices never enqueue work", async () => {
  const now = Date.parse(event.observed);
  const { key, handle, db } = machine(initial, () => now);
  const verify = inbox("whsec_" + key.toString("base64"), undefined, () => now);

  const bootstrap = receiver(verify, () => {
    throw new Error("no queue");
  });

  try {
    const check = signed(initial, key, now);
    const proof = await bootstrap(check.request);
    expect(proof.status).toBe(200);
    expect(proof.headers.get("cache-control")).toBe("no-store");
    expect(await proof.text()).toBe(check.proof);
    expect((await bootstrap(signed(initial, key, now, event).request)).status).toBe(503);
    expect((await bootstrap(signed(initial, Buffer.alloc(32), now).request)).status).toBe(401);

    let persisted: Request | undefined;

    for (const message of [
      { type: "gap", cursor: "private-position" },
      {
        type: "terminated",
        error: { code: -32001, message: "private reason", data: { detail: "internal" } },
        extra: true,
      },
    ]) {
      const request = signed(initial, key, now).request;
      const id = "msg_" + message.type + "_" + "a".repeat(32);
      const body = JSON.stringify(message);

      const mac = createHmac("sha256", key)
        .update(`${id}.${Math.floor(now / 1000)}.${body}`)
        .digest("base64");

      request.headers.set("webhook-id", id);
      request.headers.set("webhook-signature", "v1," + mac);
      const notice = new Request(request, { method: "POST", body });
      persisted = notice.clone();
      expect((await handle(notice.clone())).status).toBe(204);
      expect((await handle(notice)).status).toBe(204);
    }

    expect(
      db.query("SELECT kind,subscription,code FROM delivery_notices ORDER BY kind").all(),
    ).toEqual([
      { kind: "gap", subscription: subscription(initial), code: null },
      { kind: "terminated", subscription: subscription(initial), code: -32001 },
    ]);
    expect(db.query("SELECT id FROM jobs").all()).toEqual([]);
    expect(JSON.stringify(db.query("SELECT * FROM delivery_notices").all())).not.toContain(
      "private reason",
    );
    db.exec("DROP TABLE delivery_notices");

    if (!persisted) throw new Error("missing notice");
    expect((await handle(persisted)).status).toBe(503);
  } finally {
    db.close();
  }
});

test("refuse unsafe addresses, unproven routes, reused keys, unauthorized changes and replay", async () => {
  const cloud = pilot();
  const first = machine(initial, cloud.now);
  const next = machine(replacement, cloud.now);

  try {
    for (const url of [
      "http://beachside-3000.new.boxd.sh/events",
      "https://127.0.0.1/events",
      "https://[::1]/events",
      "https://user@beachside-3000.new.boxd.sh/events",
      "https://beachside-3000.new.boxd.sh.attacker.invalid/events",
      "https://beachside-3000.new.boxd.sh:0/events",
      "https://beachside-3000.new.boxd.sh:65536/events",
      replacement.url + "?x=1",
      replacement.url + "#x",
      replacement.url + "/../events",
    ])
      expect(destination.safeParse({ ...replacement, url }).success).toBe(false);

    const foreign = { ...owner, org: "other" };
    const developer = { ...owner, role: "developer" };
    const token = { ...owner, session: false };
    expect(() => cloud.inspect(foreign)).toThrow("not found");
    expect(() => cloud.inspect({ ...owner, role: "viewer" })).toThrow("forbidden");
    await expect(cloud.connect(owner, initial, next.key, first.handle)).rejects.toThrow(
      "unverified",
    );
    await expect(
      cloud.connect(owner, initial, first.key, async () => Response.redirect(replacement.url)),
    ).rejects.toThrow("unverified");
    await cloud.connect(owner, initial, first.key, first.handle);
    expect((await cloud.ingest(upstream({ secret: "wrong" }))).status).toBe(401);
    expect(cloud.inspect(developer).delivery).toBe("empty");
    cloud.pause(owner, true);
    expect((await cloud.ingest(upstream())).status).toBe(202);
    expect((await cloud.ingest(upstream())).status).toBe(202);
    expect(cloud.inspect(developer).delivery).toBe("pending");
    await expect(cloud.send()).rejects.toThrow("unavailable");

    for (const caller of [foreign, token, developer]) {
      await expect(cloud.connect(caller, replacement, next.key, next.handle)).rejects.toThrow();
      await expect(cloud.replay(caller)).rejects.toThrow(
        caller === foreign ? "not found" : "forbidden",
      );
      expect(() => cloud.remove(caller)).toThrow();
    }

    await expect(cloud.connect(owner, replacement, first.key, next.handle)).rejects.toThrow(
      "unapproved",
    );
    await expect(
      cloud.connect(owner, { ...replacement, url: initial.url }, next.key, next.handle),
    ).rejects.toThrow("unapproved");
    expect(cloud.inspect(owner).revision).toBe(1);
    expect(cloud.inspect(owner).attempts).toEqual([]);
  } finally {
    first.db.close();
    next.db.close();
  }
});

test("a late response from a revoked destination cannot acknowledge the new route", async () => {
  const cloud = pilot();
  const old = machine(initial, cloud.now);
  const next = machine(replacement, cloud.now);
  const gate = Promise.withResolvers<void>();
  let wait = false;

  try {
    await cloud.connect(owner, initial, old.key, async (request) => {
      const response = await old.handle(request);

      if (wait) await gate.promise;

      return response;
    });
    await cloud.ingest(upstream());
    wait = true;
    const pending = cloud.send();
    await expect(cloud.replay(owner)).rejects.toThrow("unavailable");
    cloud.pause(owner, true);
    await cloud.connect(owner, replacement, next.key, next.handle);
    cloud.pause(owner, false);
    gate.resolve();
    await pending;
    expect(cloud.inspect(owner)).toMatchObject({
      delivery: "pending",
      attempts: [{ revision: 1, result: "unconfirmed" }],
    });
    await cloud.send();
    expect(cloud.inspect(owner).delivery).toBe("accepted");
  } finally {
    old.db.close();
    next.db.close();
  }
});

test("an accepted regression whose baseline passes needs investigation, not delivery replay", async () => {
  const result = await diagnoseRegression();
  const id = identity({ ...event, kind: "regressed" });
  expect(id).not.toBe(identity(event));
  expect(result.cloud).toMatchObject({
    event: id,
    delivery: "accepted",
    outcome: "unknown",
    attempts: [{ result: 202 }],
  });
  expect(result.job).toEqual({ id, state: "not-reproduced" });
  expect(result.modelCalls).toBe(1);
  expect(result.writes).toBe(0);
});

test("separate failed investigation from exhausted transport and expire even paused receipts", async () => {
  const cloud = pilot();
  const app = machine(initial, cloud.now);

  try {
    await cloud.connect(owner, initial, app.key, app.handle);
    await cloud.ingest(upstream());

    for (let i = 0; i < 6; i++) await cloud.send("offline");
    expect(cloud.inspect(owner).delivery).toBe("exhausted");
    await expect(cloud.send()).rejects.toThrow("stopped");
    await cloud.replay(owner);

    const investigation = fixture({ tests: ["passed"] });
    await app.work.drain(investigation.investigate, investigation.lookup);
    expect(cloud.inspect(owner)).toMatchObject({ delivery: "accepted", outcome: "unknown" });
    expect(app.db.query("SELECT state FROM jobs").get()).toEqual({ state: "not-reproduced" });
    expect(investigation.writes).toEqual([]);
    await cloud.replay(owner);
    await cloud.replay(owner);
    await expect(cloud.replay(owner)).rejects.toThrow("replay limit");

    const serialized = JSON.stringify([
      cloud.inspect(owner),
      app.db.query("SELECT * FROM jobs").all(),
    ]);

    for (const value of [
      "private fixture details",
      "fixture-signature",
      initial.url,
      app.key.toString("base64"),
    ])
      expect(serialized).not.toContain(value);

    cloud.pause(owner, true);
    cloud.advance(retention);
    expect(cloud.inspect(owner)).toMatchObject({ delivery: "empty", attempts: [] });
    await cloud.ingest(upstream());
    cloud.remove(owner);
    expect(() => cloud.inspect(owner)).toThrow("not found");
    expect((await cloud.ingest(upstream())).status).toBe(404);
    await expect(cloud.replay(owner)).rejects.toThrow("not found");
    expect(app.db.query("SELECT state FROM jobs").get()).toEqual({ state: "not-reproduced" });
  } finally {
    app.db.close();
  }
});
