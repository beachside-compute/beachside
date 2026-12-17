import { createHash, createHmac, randomBytes } from "node:crypto";
import { identity, receiver, sentry, type Incident, type Mapping } from "./delivery";
import { inbox } from "./inbox";
import { z } from "zod";
import { openQueueDb, queue } from "./queue";
import { event, fixture } from "./upstreams.fixture";

export const destination = z.strictObject({
  inbox: z.uuid(),
  revision: z.int().positive(),
  url: z
    .string()
    .regex(
      /^https:\/\/beachside-3000\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.boxd\.sh(?::[1-9]\d{0,4})?\/events$/,
    )
    .refine((url) => URL.canParse(url)),
});

export type Destination = z.infer<typeof destination>;

export const source: Mapping = {
  installation: event.installation,
  project: event.project,
  repositoryId: event.repositoryId,
  environment: "production",
};

export const owner = { org: "harbor", role: "owner", session: true };
export const retention = 7 * 86_400_000;

export const initial: Destination = {
  inbox: "21fad11c-d311-4843-88a2-a50152ca29b1",
  revision: 1,
  url: "https://beachside-3000.old.boxd.sh/events",
};

export const replacement = {
  ...initial,
  revision: 2,
  url: "https://beachside-3000.new.boxd.sh:8080/events",
};

type Caller = typeof owner;

type Attempt = {
  seconds: number;
  revision: number;
  result: "unavailable" | "timeout" | "unconfirmed" | number;
};

export function subscription(target: Destination) {
  return (
    "sub_" +
    createHash("sha256")
      .update(JSON.stringify([target.inbox, target.revision, target.url]))
      .digest("hex")
      .slice(0, 48)
  );
}

export const receiptId = "01KBNMHA5D9260P9YV1NQAHRZC";

export function signed(target: Destination, key: Buffer, now: number, incident?: Incident) {
  const id = incident
    ? "msg_" + identity(incident)
    : "msg_verification_" + randomBytes(24).toString("base64url");

  const timestamp = Math.floor(now / 1000);
  const challenge = randomBytes(32).toString("base64url");

  const body = JSON.stringify(
    incident
      ? {
          eventId: receiptId,
          name: "sentry.issue",
          cursor: "opaque",
          timestamp: incident.observed,
          data: {
            installation: incident.installation,
            project: incident.project,
            repositoryId: incident.repositoryId,
            issue: incident.issue,
            kind: incident.kind,
            observed: incident.observed,
          },
        }
      : { type: "verification", challenge },
  );

  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");

  const request = new Request(target.url, {
    method: "POST",
    redirect: "error",
    headers: {
      "webhook-id": id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": `v1,${signature}`,
      "x-mcp-subscription-id": subscription(target),
    },
    body,
  });

  return { request, proof: JSON.stringify({ challenge }) };
}

export function upstream({ secret = "fixture-signature", regression = false } = {}) {
  const body = JSON.stringify({
    action: regression ? "unresolved" : "created",
    installation: { uuid: source.installation },
    data: {
      issue: {
        id: event.issue,
        project: { id: event.project },
        status: "unresolved",
        substatus: regression ? "regressed" : "new",
        issueCategory: "error",
        firstSeen: event.observed,
        lastSeen: event.observed,
        title: "private fixture details",
      },
    },
  });

  return new Request("https://intake.invalid/events", {
    method: "POST",
    headers: {
      "sentry-hook-signature": createHmac("sha256", secret).update(body).digest("hex"),
      "sentry-hook-resource": "issue",
    },
    body,
  });
}

// This fixture models one event and uses only in-process handlers. It never resolves or dials a host.
export function pilot() {
  const start = Date.parse("2026-12-08T12:20:00.123Z");
  let now = start;
  let paused = false;
  let removed = false;
  let sending = false;

  let record:
    | { event: Incident; attempts: Attempt[]; replays: number; accepted: boolean; expires: number }
    | undefined;

  let active: { target: Destination; key: Buffer; handle: ReturnType<typeof receiver> } | undefined;

  function authorize(caller: Caller, write = true) {
    if (removed || caller.org !== owner.org) throw new Error("not found");

    if (!caller.session || !(caller.role === "owner" || (!write && caller.role === "developer")))
      throw new Error("forbidden");
  }

  const capture = receiver(sentry(source, "fixture-signature"), (incident) => {
    if (removed) throw new Error("removed");

    if (record && identity(record.event) !== identity(incident))
      throw new Error("fixture capacity");
    record ??= {
      event: incident,
      attempts: [],
      replays: 0,
      accepted: false,
      expires: now + retention,
    };
  });

  async function connect(
    caller: Caller,
    proposed: Destination,
    key: Buffer,
    handle: ReturnType<typeof receiver>,
  ) {
    authorize(caller);
    const target = destination.parse(proposed);
    const valid = active ? replacement : initial;

    if (
      (active && !paused) ||
      target.url !== valid.url ||
      target.inbox !== valid.inbox ||
      target.revision !== (active?.target.revision ?? 0) + 1 ||
      active?.key.equals(key)
    )
      throw new Error("unapproved destination");
    const previous = active;
    const { request, proof } = signed(target, key, now);
    const result = await handle(request);

    if (result.status !== 200 || (await result.text()) !== proof)
      throw new Error("unverified destination");
    authorize(caller);

    if (active !== previous || (previous && !paused)) throw new Error("destination changed");
    active = { target, key, handle };
  }

  function inspect(caller: Caller) {
    authorize(caller, false);

    return {
      revision: active?.target.revision,
      paused,
      event: record && identity(record.event),
      delivery: !record
        ? "empty"
        : record.accepted
          ? "accepted"
          : record.attempts.length >= 6
            ? "exhausted"
            : "pending",
      attempts: record?.attempts.map((entry) => ({ ...entry })) ?? [],
      outcome: "unknown",
    };
  }

  async function send(fault?: "offline" | "drop", replay?: Caller) {
    if (replay) authorize(replay);

    if (paused || removed || sending || !active || !record) throw new Error("unavailable");

    if (replay) {
      if (record.replays >= 3) throw new Error("replay limit");
      record.replays++;
    } else if (record.accepted || record.attempts.length >= 6) throw new Error("stopped");

    const { target, key, handle } = active;
    const { request } = signed(target, key, now, record.event);
    const receipt = record;

    const attempt: Attempt = {
      seconds: Math.floor((now - start) / 1000),
      revision: target.revision,
      result: "unconfirmed",
    };

    receipt.attempts.push(attempt);
    sending = true;

    try {
      const status = fault === "offline" ? "unavailable" : (await handle(request)).status;

      if (target !== active?.target || record !== receipt) return;
      attempt.result = fault === "drop" ? "timeout" : status;

      if (attempt.result === 202) receipt.accepted = true;
    } finally {
      sending = false;
    }
  }

  return {
    now: () => now,
    ingest: (request: Request) =>
      removed ? Promise.resolve(new Response(null, { status: 404 })) : capture(request),
    inspect,
    connect,
    send: (fault?: "offline" | "drop") => send(fault),
    replay: (caller: Caller) => send(undefined, caller),
    pause(caller: Caller, value: boolean) {
      authorize(caller);
      paused = value;
    },
    advance(ms: number) {
      now += ms;

      if (record && now >= record.expires) record = undefined;
    },
    remove(caller: Caller) {
      authorize(caller);
      removed = true;
      active = undefined;
      record = undefined;
    },
  };
}

export function machine(target: Destination, now: () => number, key = randomBytes(32)) {
  const db = openQueueDb(":memory:");
  const work = queue(db, source);

  const handle = receiver(
    inbox(`whsec_${key.toString("base64")}`, { source, subscription: subscription(target) }, now),
    work.accept,
    work.record,
  );

  return { key, handle, work, db };
}

export async function recover() {
  const cloud = pilot();
  const old = machine(initial, cloud.now);
  const current = machine(replacement, cloud.now);
  const upstreams = fixture({ loseAck: true });

  try {
    await cloud.connect(owner, initial, old.key, old.handle);

    if ((await cloud.ingest(upstream())).status !== 202) throw new Error("Intake failed");
    await cloud.send("offline");
    cloud.pause(owner, true);
    cloud.advance(45_000);
    let listener = current.handle;
    await cloud.connect(owner, replacement, current.key, (request) => listener(request));
    cloud.pause(owner, false);
    await cloud.send("drop");
    await current.work.drain(upstreams.investigate, upstreams.lookup);
    const recoverySeconds = (cloud.now() - Date.parse(event.observed)) / 1000;
    cloud.advance(60_000);
    await cloud.send();
    await current.work.drain(upstreams.investigate, upstreams.lookup);
    const jobs = current.db.query("SELECT id, state, url FROM jobs").all();

    const fresh = machine(replacement, cloud.now, current.key);

    try {
      listener = fresh.handle;
      cloud.advance(15_000);
      await cloud.replay(owner);
      await fresh.work.drain(upstreams.investigate, upstreams.lookup);

      return {
        simulation: true,
        cloud: cloud.inspect(owner),
        jobs,
        recoverySeconds,
        afterDiskLoss: fresh.db.query("SELECT state, url FROM jobs").get(),
        oldJobs: old.db.query("SELECT id FROM jobs").all().length,
        modelCalls: upstreams.models(),
        draftWrites: upstreams.writes.filter((path) => path === "/pulls").length,
        readBack: await upstreams.read(),
      };
    } finally {
      fresh.db.close();
    }
  } finally {
    old.db.close();
    current.db.close();
  }
}

export async function diagnoseRegression() {
  const cloud = pilot();
  const app = machine(initial, cloud.now);
  const upstreams = fixture({ tests: ["passed"] });

  try {
    await cloud.connect(owner, initial, app.key, app.handle);
    await cloud.ingest(upstream({ regression: true }));
    await cloud.send();
    await app.work.drain(upstreams.investigate, upstreams.lookup);

    return {
      simulation: true,
      cloud: cloud.inspect(owner),
      job: app.db.query("SELECT id, state FROM jobs").get(),
      modelCalls: upstreams.models(),
      writes: upstreams.writes.length,
    };
  } finally {
    app.db.close();
  }
}

if (import.meta.main) {
  const run = process.argv[2] === "--regression" ? diagnoseRegression : recover;
  console.log(JSON.stringify(await run(), null, 2));
}
