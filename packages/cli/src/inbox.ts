import { z } from "zod";
import { parseBody, cloudUrl } from "./cloud-http";
import type { Flags } from "./commands";
import {
  activity,
  claimResult,
  event,
  eventType,
  list,
  readerKey,
  valueType,
} from "./inbox-contract";
import type { Inbox, Overview } from "./inbox-contract";
import { parseInbox } from "./inbox-flags";
import type { Command } from "./inbox-flags";
import { inspect, malformed, operator, read, submit, unknown } from "./inbox-http";
import type { Effect, Operator } from "./inbox-http";
import { write } from "./inbox-write";
import { CliError, registerSecret, usage } from "./output";
import type { Session } from "./session";

type Storage = NonNullable<Overview["storage"]>;

function storageLine({ retained, bytes, physicalBytes }: NonNullable<Storage["totals"]>) {
  return `${retained} retained · ${bytes} bytes of event data · ${physicalBytes} bytes on disk`;
}

function validateStorage(result: Overview, requested: boolean) {
  const { storage, inboxes } = result;

  if (!requested) {
    if (storage) throw malformed();

    return;
  }

  if (!storage)
    throw new CliError("UNAVAILABLE", "This Cloud deployment did not return inbox storage");

  const active = new Set(
    inboxes.filter((item) => item.state === "active").map((item) => item.inboxId),
  );

  if (storage.active !== active.size) throw malformed();

  let retained = 0,
    bytes = 0,
    physicalBytes = 0;

  for (const sample of storage.samples) {
    if (!active.delete(sample.inboxId)) throw malformed();
    retained += sample.retained;
    bytes += sample.bytes;
    physicalBytes += sample.physicalBytes;
  }

  const { totals } = storage;

  if (active.size) {
    if (totals !== null) throw malformed();
  } else if (
    !totals ||
    totals.retained !== retained ||
    totals.bytes !== bytes ||
    totals.physicalBytes !== physicalBytes
  )
    throw malformed();
}

async function overview(auth: Operator, requested: boolean) {
  const result = await read(auth, requested ? "?storage=1" : "", list);
  const { usage: pool, limits, inboxes } = result;

  if (
    result.orgId !== auth.orgId ||
    pool.events !== limits.events ||
    pool.reserve !== limits.reserve ||
    inboxes.some((row) => row.usage && row.usage.inboxId !== row.inboxId) ||
    new Set(inboxes.map((row) => row.inboxId)).size !== inboxes.length ||
    new Set(inboxes.map((row) => row.name)).size !== inboxes.length
  )
    throw malformed();

  validateStorage(result, requested);

  const lines = [
    auth.org + " · " + result.plan + " · " + inboxes.length + "/" + limits.slots + " inboxes",
    pool.spent +
      " confirmed / " +
      pool.events +
      " included · " +
      pool.reserve +
      " reserve · " +
      pool.outstanding +
      " reserved · " +
      pool.remaining +
      " unallocated",
    "Overage cap $" +
      (pool.overageCents / 100).toFixed(2) +
      " · resets " +
      new Date(pool.resetAt).toISOString(),
  ];

  if (pool.warning) lines.push("Monthly usage warning · " + pool.warning);

  if (pool.spike) lines.push("Spike · " + pool.recent + " confirmed in the last 30 minutes");

  if (pool.projectedAt)
    lines.push(
      "Projected exhaustion including reserve · " + new Date(pool.projectedAt).toISOString(),
    );

  const { storage } = result;

  if (storage) {
    lines.push(
      "Storage checked " +
        new Date(storage.checkedAt).toISOString() +
        " · " +
        storage.samples.length +
        "/" +
        storage.active +
        " active inboxes reported",
    );
    lines.push(
      storage.totals ? storageLine(storage.totals) : "Partial storage report · total unavailable",
    );
  }

  for (const row of inboxes) {
    const sample = storage?.samples.find((item) => item.inboxId === row.inboxId);
    const warning = sample?.warning;

    const detail = sample
      ? " · " +
        storageLine(sample) +
        (warning ? " · " + warning.limit + " at or above " + warning.threshold : "")
      : storage && row.state === "active"
        ? " · storage unavailable"
        : "";

    lines.push(
      row.name +
        "  " +
        row.state +
        "  " +
        row.inboxId +
        "  " +
        (row.usage?.accepted ?? "awaiting usage report") +
        detail,
    );
  }

  auth.session.ctx.out.success({ org: auth.org, ...result }, lines.join("\n"));

  return 0;
}

function description(view: Inbox) {
  const { stats, source, mcp, inboxId } = view;

  const lines = [
    view.kind +
      " · " +
      inboxId +
      " · version " +
      view.version +
      " · managed delivery " +
      view.state,
    stats.accepted +
      " accepted this month · " +
      stats.retained +
      " retained · " +
      stats.bytes +
      " bytes of event data · " +
      stats.physicalBytes +
      " bytes on disk",
  ];

  if (stats.pending !== undefined) lines.push("Queued deliveries · " + stats.pending);

  if (view.refusals?.length) {
    lines.push(
      "Intake rejections including retries · five-minute groups active in the last 24 hours",
    );

    for (const refusal of view.refusals)
      lines.push(
        [
          refusal.reason,
          refusal.requests,
          new Date(refusal.firstAt).toISOString(),
          "to",
          new Date(refusal.lastAt).toISOString(),
        ].join("  "),
      );
    lines.push(
      "Compare sender logs with stored receipts. Resend missing events with their original IDs.",
    );
  }

  if (view.endpoint) lines.push("Intake " + view.endpoint);

  if (source)
    lines.push(
      "MCP " + mcp,
      (view.eventName ?? eventType(source).name) + " " + JSON.stringify({ inboxId }),
    );

  for (const reader of view.readers ?? [])
    lines.push("Reader " + reader.label + " · Poll, Push" + (reader.webhook ? ", Webhook" : ""));

  for (const d of view.destinations ?? [])
    lines.push(
      [
        d.id,
        d.label ?? "MCP",
        d.host,
        d.status.active ? "active" : "inactive",
        d.pending + " pending",
        d.status.lastError ?? "",
        d.gap ? "gap" : "",
      ]
        .filter(Boolean)
        .join("  "),
    );

  for (const e of view.events)
    lines.push([e.eventId, e.name, new Date(e.acceptedAt).toISOString()].join("  "));

  if (view.nextBefore)
    lines.push(
      "Older receipts · beachside inbox inspect " + view.name + " --before " + view.nextBefore,
    );

  return lines.join("\n");
}

async function report(auth: Operator, cmd: Extract<Command, { action: "activity" }>) {
  const { name, days } = cmd;
  const view = await inspect(auth, name);

  if (!("version" in view)) throw new CliError("NOT_FOUND", "Activity requires an active inbox");
  const result = await read(auth, "/" + name + "/metrics?days=" + days, activity);

  if (
    result.name !== name ||
    result.orgId !== auth.orgId ||
    result.inboxId !== view.inboxId ||
    result.days !== days
  )
    throw malformed();
  const { status, points } = result;
  const last = points.at(-1);
  const heading = auth.org + "/" + name + " · " + (days === 1 ? "24 hours" : days + " days");
  const total = (key: keyof (typeof points)[number]) => points.reduce((sum, p) => sum + p[key], 0);
  const lines = [heading];

  if (status === "disabled")
    lines.push("Activity reporting is disabled. Check inspect for receipts.");
  else if (status === "unavailable")
    lines.push("Activity reporting is unavailable. Check inspect for receipts.");
  else if (!last) lines.push("No completed activity windows in this period.");
  else {
    lines.push(
      total("accepted") + " accepted · " + total("duplicates") + " duplicates excluded",
      "Reader events including repeats · " +
        total("polled") +
        " Poll · " +
        total("streamed") +
        " Push · " +
        total("claimed") +
        " claimed",
      "Webhook attempts · " +
        total("callbacks") +
        " results · retries " +
        total("retries") +
        " · failed " +
        total("failures"),
      "Latest window ended " + new Date((last.latest + 300) * 1000).toISOString(),
    );

    if (result.asOf - (last.latest + 300) * 1000 > 900_000)
      lines.push("The inbox may be quiet or reporting may be delayed.");
  }

  auth.session.ctx.out.success({ org: auth.org, ...result }, lines.join("\n"));

  return 0;
}

async function show(auth: Operator, cmd: Extract<Command, { action: "inspect" }>) {
  if (cmd.data && !auth.owner)
    throw new CliError(
      "FORBIDDEN",
      "Use an inboxes:manage key or owner access to inspect retained data",
    );
  const { name, before } = cmd;
  const view = await inspect(auth, name, before);
  const heading = auth.org + "/" + name + "  ";

  if (!cmd.event) {
    const subscription =
      "source" in view && view.source
        ? {
            name: view.eventName ?? eventType(view.source).name,
            arguments: { inboxId: view.inboxId },
          }
        : undefined;

    auth.session.ctx.out.success(
      { org: auth.org, ...view, subscription },
      heading + ("version" in view ? description(view) : view.state),
    );

    return 0;
  }

  if (!("version" in view)) throw new CliError("NOT_FOUND", "Receipt history is unavailable");

  const { data, ...info } = await read(
    auth,
    "/" +
      name +
      "?event=" +
      cmd.event +
      (cmd.attemptBefore ? "&attemptBefore=" + cmd.attemptBefore : ""),
    event,
  );

  if (
    info.inboxId !== view.inboxId ||
    info.orgId !== auth.orgId ||
    info.name !== name ||
    info.event.eventId !== cmd.event ||
    info.attempts.some(
      (row, i) =>
        row.id >= (info.attempts[i - 1]?.id ?? cmd.attemptBefore ?? Number.MAX_SAFE_INTEGER),
    ) ||
    (info.nextAttemptBefore !== undefined &&
      (info.attempts.length !== 25 || info.attempts.at(-1)?.id !== info.nextAttemptBefore)) ||
    (view.source &&
      info.event.seq > (view.eventAfter ?? 0) &&
      info.event.name !== (view.eventName ?? eventType(view.source).name)) ||
    (!auth.owner && data !== undefined) ||
    (cmd.data && data === undefined)
  )
    throw malformed();

  const fields =
    view.source && info.event.seq > (view.eventAfter ?? 0)
      ? eventType(view.source).fields
      : undefined;

  if (cmd.data && fields) {
    const validators = {
      integer: z.int(),
      number: z.number(),
      boolean: z.boolean(),
      string: z.string(),
      json: z.unknown().nonoptional(),
    };

    const schema = z.strictObject(
      Object.fromEntries(
        Object.entries(fields).map(([name, type]) => {
          const validator = validators[valueType(type)];

          return [name, type.endsWith("?") ? validator.optional() : validator];
        }),
      ),
    );

    if (!schema.safeParse(data).success) throw malformed();
  }

  const lines = [
    heading +
      info.event.eventId +
      " · " +
      info.event.name +
      " · application outcome " +
      info.outcome,
    ...info.attempts.map((a) =>
      [
        new Date(a.startedAt).toISOString(),
        a.kind,
        a.target,
        a.messageId,
        a.status ? "HTTP " + a.status : (a.error ?? "unconfirmed"),
      ].join("  "),
    ),
    ...info.deliveries.map(
      (d) =>
        d.target +
        "  " +
        d.state +
        "  " +
        d.attempts +
        " attempts" +
        (d.error ? "  " + d.error : ""),
    ),
  ];

  if (info.nextAttemptBefore)
    lines.push(
      "Older attempts · beachside inbox inspect " +
        name +
        " --event " +
        cmd.event +
        " --attempt-before " +
        info.nextAttemptBefore,
    );
  auth.session.ctx.out.success(
    { org: auth.org, ...info, ...(cmd.data && { data }) },
    lines.join("\n"),
  );

  return 0;
}

async function reader(session: Session, cmd: Extract<Command, { inboxId: string }>) {
  const token = readerKey.safeParse(session.ctx.env.BEACHSIDE_INBOX_TOKEN);

  if (!token.success)
    throw new CliError(
      "UNAUTHENTICATED",
      "Set BEACHSIDE_INBOX_TOKEN to a reader credential from a secret store",
    );
  registerSecret(token.data);
  const { action, inboxId, lease, acceptGap, maxEvents } = cmd;

  const effect: Effect = {
    action,
    url: cloudUrl(session.ctx.env),
    token: token.data,
    reader: true,
    path: "/api/inboxes/" + inboxId + "/" + action,
    body: action === "claim" ? { maxEvents } : { lease, acceptGap },
    reference: inboxId + (lease ? " · " + lease : ""),
    hint:
      action === "claim"
        ? "Wait for the 60-second lease to expire. Deduplicate by event ID."
        : "Reconcile the batch. The most recent acknowledgement may be repeated with the same lease.",
  };

  const response = await submit(session, effect);

  if (action === "ack") {
    if (
      response.status !== 204 ||
      response.headers.get("inbox-id") !== inboxId ||
      response.headers.get("inbox-lease") !== lease
    )
      throw unknown(effect);
    session.ctx.out.success({ inboxId, lease, acknowledged: true }, "Acknowledged " + lease);

    return 0;
  }

  const batch = await parseBody(response, claimResult);

  if (response.status !== 200 || !batch.success || batch.data.inboxId !== inboxId)
    throw unknown(effect);
  const result = batch.data;
  const { events, truncated } = result;

  if (
    events.length > (maxEvents ?? 50) ||
    new Set(events.map((e) => e.eventId)).size !== events.length ||
    (truncated && events.length > 0) ||
    Boolean(result.lease) !== Boolean(events.length || truncated) ||
    Boolean(result.lease) !== Boolean(result.expiresAt)
  )
    throw unknown(effect);

  const lines = [
    truncated
      ? "History gap. Reconcile with the source before acknowledging."
      : events.length + " events",
    ...events.map((e) => [e.eventId, e.name, e.timestamp].join("  ")),
  ];

  if (result.lease) lines.push("Lease " + result.lease + " · process durably before acknowledging");
  session.ctx.out.success(result, lines.join("\n"));

  return 0;
}

export async function inboxCommand(session: Session, flags: Flags): Promise<number> {
  const cmd = parseInbox(flags, session.ctx.env, session.ctx.flags.json);

  if (session.ctx.flags.offline) throw usage("Cloud inboxes require a connection");

  if ("inboxId" in cmd) return reader(session, cmd);
  const auth = await operator(session, cmd.action !== "write");

  if (cmd.action === "list") return overview(auth, cmd.storage);

  if (cmd.action === "inspect") return show(auth, cmd);

  if (cmd.action === "activity") return report(auth, cmd);

  return write(auth, cmd);
}
