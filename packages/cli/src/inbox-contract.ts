import { z } from "zod";

const destinationHost = z
  .string()
  .max(259)
  .regex(/^[a-zA-Z0-9_.-]{1,253}(?::[1-9][0-9]{0,4})?$/);

const attemptError = z.enum([
  "connection_refused",
  "timeout",
  "tls_error",
  "blocked",
  "unavailable",
  "http_4xx",
  "http_5xx",
]);

const deliveryError = z
  .string()
  .pipe(z.enum([...attemptError.options, "challenge_failed", "unknown"]).catch("unknown"));

export const uuid = z.uuid();
export const receiptId = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
export const readerKey = z.string().regex(/^bci_[A-Za-z0-9_-]{43}$/);

export const signingKey = z
  .string()
  .regex(/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/)
  .refine((value) => {
    const key = value.slice(6);
    const bytes = Buffer.from(key, "base64");

    return bytes.length >= 24 && bytes.length <= 64 && bytes.toString("base64") === key;
  });

const fieldType = z.enum(["integer", "number", "string", "boolean"]);

type Field = z.infer<typeof fieldType>;

const field = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name) && name !== "prototype");

const fields = z.record(field, fieldType).refine((map) => {
  const count = Object.keys(map).length;

  return count >= 1 && count <= 32;
});

export const inboxName = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const eventName = z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/);
const numericId = z.string().regex(/^[1-9]\d{0,19}$/);

const inboxSource = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("custom"),
    auth: z.enum(["hmac", "bearer"]),
    name: eventName,
    fields,
  }),
  z.object({
    kind: z.literal("github"),
    repositoryId: numericId,
    event: z.enum(["issues", "pull_request", "push"]),
  }),
  z.object({
    kind: z.literal("sentry"),
    installation: z.uuid(),
    project: numericId,
    repositoryId: numericId.optional(),
  }),
]);

type InboxSource = z.infer<typeof inboxSource>;

type Descriptor = { name: string; fields: Record<string, Field> };

export function eventType(source: InboxSource): Descriptor {
  switch (source.kind) {
    case "custom":
      return { name: source.name, fields: source.fields };
    case "github":
      return {
        name: "github." + source.event,
        fields:
          source.event === "push"
            ? { repositoryId: "string", ref: "string", before: "string", after: "string" }
            : { repositoryId: "string", action: "string", number: "integer" },
      };
    case "sentry": {
      const fields = {
        installation: "string",
        project: "string",
        issue: "string",
        kind: "string",
        observed: "string",
      } as const;

      return {
        name: "sentry.issue",
        fields: source.repositoryId ? { ...fields, repositoryId: "string" } : fields,
      };
    }
  }
}

const publicName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/;

const callbackUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    if (!value.startsWith("https://") || /[\s#\\]/.test(value) || !URL.canParse(value)) {
      return false;
    }

    const url = new URL(value);

    return (
      !url.username &&
      !url.password &&
      url.port !== "0" &&
      publicName.test(url.hostname) &&
      !/(?:^|\.)(?:local|internal|localhost|home\.arpa|onion|invalid)$/.test(url.hostname) &&
      !/(?:^|\.)(?:beachsidecompute\.com|beachside\.run|beachside\.sh)$/.test(url.hostname)
    );
  })
  .transform((value) => new URL(value).href);

const target = z.string().regex(/^sub_[a-f0-9]{48}$/);

export const change = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), source: inboxSource }),
  z.strictObject({ action: z.literal("pause") }),
  z.strictObject({ action: z.literal("resume") }),
  z.strictObject({ action: z.literal("rotate") }),
  z.strictObject({
    action: z.literal("grant"),
    label: inboxName,
    webhook: z.boolean().default(false),
  }),
  z.strictObject({ action: z.literal("revoke"), label: inboxName }),
  z.strictObject({ action: z.literal("connect"), label: inboxName, url: callbackUrl }),
  z.strictObject({ action: z.literal("disconnect"), target }),
  z.strictObject({
    action: z.literal("replay"),
    target,
    eventId: receiptId,
  }),
  z.strictObject({ action: z.literal("remove") }),
]);

export type Change = z.infer<typeof change>;

export function needsSecret(action: Change["action"]) {
  return action === "create" || action === "rotate" || action === "grant" || action === "connect";
}

const num = z.int().nonnegative();
const stamp = z.iso.datetime();
const millis = num.max(8_640_000_000_000_000);
const plan = z.enum(["free", "pro", "team"]);
const id = uuid;

const limits = z.object({
  slots: num,
  events: num,
  reserve: num,
  days: num,
  streams: num,
  callbacks: num,
  replays: num,
  retained: num,
  bytes: num,
});

const row = z.object({
  inboxId: id,
  name: inboxName,
  state: z.enum(["creating", "active", "removing"]),
  updatedAt: stamp,
});

const footprint = z.object({ retained: num, bytes: num, physicalBytes: num });

const storageReport = z.object({
  checkedAt: millis,
  active: num,
  totals: footprint.nullable(),
  samples: z
    .array(
      footprint.extend({
        inboxId: id,
        warning: z
          .object({ limit: z.enum(["events", "data", "disk"]), threshold: z.enum(["70%", "90%"]) })
          .nullable(),
      }),
    )
    .max(50),
});

export const list = z.object({
  storage: storageReport.optional(),
  orgId: z.string(),
  plan,
  limits,
  usage: z.object({
    period: num,
    resetAt: millis,
    events: num,
    reserve: num,
    spent: num,
    outstanding: num,
    remaining: num,
    warning: z.enum(["80%", "95%", "reserve", "capped"]).nullable(),
    overageCents: num,
    recent: num,
    spike: z.boolean(),
    projectedAt: millis.nullable(),
  }),
  inboxes: z.array(
    row.extend({ usage: z.object({ inboxId: id, accepted: num, updatedAt: stamp }).nullable() }),
  ),
});

const receipt = z.object({
  seq: z.int().positive(),
  eventId: receiptId,
  name: eventName,
  acceptedAt: millis,
  expiresAt: num,
  bytes: num,
});

const config = z.object({
  inboxId: id,
  orgId: z.string(),
  name: inboxName,
  operationId: id,
  version: num,
  state: z.enum(["paused", "running"]),
  kind: z.enum(["custom", "sentry", "github"]),
  source: inboxSource.optional(),
  endpoint: z.url().optional(),
  mcp: z.url(),
  readers: z.array(z.object({ label: inboxName, id, webhook: z.boolean() })).optional(),
  destinations: z
    .array(
      z.object({
        id: target,
        label: inboxName.nullable(),
        host: destinationHost,
        mode: z.enum(["mcp", "managed"]),
        expiresAt: num.nullable(),
        pending: num,
        gap: z.boolean(),
        status: z.object({
          active: z.boolean(),
          lastDeliveryAt: stamp.nullable(),
          lastError: deliveryError.nullable(),
          failedSince: stamp.optional(),
        }),
      }),
    )
    .optional(),
  stats: z.object({
    head: num,
    retained: num,
    bytes: num,
    period: num,
    accepted: num,
    credits: num,
    physicalBytes: num,
    pending: num.optional(),
  }),
  refusals: z
    .array(
      z
        .object({
          reason: z.enum(["events", "intake", "storage", "backlog"]),
          requests: z.int().positive(),
          firstAt: millis,
          lastAt: millis,
        })
        .refine((row) => row.firstAt <= row.lastAt),
    )
    .max(4)
    .optional(),
  events: z.array(receipt).max(25),
  nextBefore: num.optional(),
});

const interval = z.object({
  bucket: num,
  latest: num,
  accepted: num,
  accepted_bytes: num,
  duplicates: num,
  polled: num,
  streamed: num,
  claimed: num,
  callbacks: num,
  retries: num,
  failures: num,
  under_1s: num,
  under_5s: num,
  slower: num,
});

export const activity = z
  .object({
    orgId: z.string(),
    inboxId: id,
    name: inboxName,
    asOf: millis,
    days: z.union([z.literal(1), z.literal(7), z.literal(30)]),
    status: z.enum(["ready", "disabled", "unavailable"]),
    points: z.array(interval).max(31),
  })
  .refine(({ points, asOf, status, days }) => {
    if (status !== "ready") return points.length === 0;
    const current = Math.floor(asOf / 300_000) * 300;
    const width = days === 1 ? 3600 : 86_400;

    return points.every(
      (p, i) =>
        p.bucket % width === 0 &&
        p.bucket > (points[i - 1]?.bucket ?? -1) &&
        p.latest % 300 === 0 &&
        p.latest >= current - days * 86_400 &&
        p.latest < current &&
        p.latest >= p.bucket &&
        p.latest < p.bucket + width &&
        p.callbacks >= p.failures &&
        p.callbacks >= p.retries &&
        p.under_1s + p.under_5s + p.slower === p.callbacks,
    );
  });

export const detail = z.union([
  config,
  row.extend({ operationId: id, orgId: z.string(), state: z.enum(["creating", "removing"]) }),
]);

export const event = z.object({
  inboxId: id,
  orgId: z.string(),
  name: inboxName,
  event: receipt,
  attempts: z
    .array(
      z.object({
        id: z.int().positive(),
        target: z.string().regex(/^sub_[a-f0-9]{48}$/),
        messageId: z.string().regex(/^msg_[A-Za-z0-9_-]{16,90}$/),
        kind: z.enum(["event", "replay"]),
        startedAt: millis,
        finishedAt: num.nullable(),
        status: z.int().min(200).max(599).nullable(),
        error: attemptError.nullable(),
      }),
    )
    .max(25),
  nextAttemptBefore: z.int().positive().optional(),
  data: z.record(field, z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  deliveries: z.array(
    z.object({
      target: target,
      attempts: num,
      at: num.nullable(),
      state: z.enum(["pending", "delivered", "failed"]),
      error: deliveryError.nullable(),
    }),
  ),
  outcome: z.literal("unknown"),
});

export const preview = z.object({
  orgId: z.string(),
  actorId: z.string(),
  name: inboxName,
  inboxId: id.nullable(),
  version: num,
  plan: z.string().regex(/^[a-f0-9-]{36}\.\d{13}\.[A-Za-z0-9_-]{43}$/),
  input: change,
  operationId: id,
  expiresAt: num,
  planName: plan,
  limits,
  needsSecret: z.boolean(),
});

export const applied = z.object({
  orgId: z.string(),
  name: inboxName,
  inboxId: id,
  operationId: id,
  version: num,
  action: z.string(),
  target: target.optional(),
});

export type Inbox = z.infer<typeof config>;

export type Overview = z.infer<typeof list>;

export const claimResult = z.object({
  inboxId: uuid,
  events: z
    .array(
      z.object({
        eventId: receiptId,
        name: eventName,
        timestamp: z.iso.datetime({ offset: true }),
        data: z.record(field, z.union([z.string(), z.number(), z.boolean(), z.null()])),
      }),
    )
    .max(50),
  truncated: z.boolean(),
  hasMore: z.boolean(),
  lease: uuid.nullable(),
  expiresAt: num.nullable(),
});
