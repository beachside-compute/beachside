import { z } from "zod";

const safeText = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[a-zA-Z0-9_.-]+$/);

export const uuid = z.uuidv4();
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
      !url.port &&
      publicName.test(url.hostname) &&
      !/(?:^|\.)(?:local|internal|localhost|home\.arpa|onion|invalid)$/.test(url.hostname)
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

export const list = z.object({
  orgId: z.string(),
  plan,
  limits,
  usage: z.object({
    period: num,
    resetAt: num,
    events: num,
    reserve: num,
    spent: num,
    outstanding: num,
    remaining: num,
    warning: z.enum(["80%", "95%", "reserve", "capped"]).nullable(),
    overageCents: num,
    recent: num,
    spike: z.boolean(),
    projectedAt: num.nullable(),
  }),
  inboxes: z.array(
    row.extend({ usage: z.object({ inboxId: id, accepted: num, updatedAt: stamp }).nullable() }),
  ),
});

const receipt = z.object({
  seq: z.int().positive(),
  eventId: receiptId,
  name: eventName,
  acceptedAt: num,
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
  readers: z.array(z.object({ label: z.string(), id, webhook: z.boolean() })).optional(),
  callbacksEnabled: z.boolean(),
  destinations: z
    .array(
      z.object({
        id: target,
        label: inboxName.nullable(),
        host: safeText,
        mode: z.enum(["mcp", "managed"]),
        expiresAt: num.nullable(),
        pending: num,
        gap: z.boolean(),
        status: z.object({
          active: z.boolean(),
          lastDeliveryAt: stamp.nullable(),
          lastError: safeText.nullable(),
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
  }),
  events: z.array(receipt).max(25),
  nextBefore: num.optional(),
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
        startedAt: num,
        finishedAt: num.nullable(),
        status: z.int().min(200).max(599).nullable(),
        error: z
          .enum([
            "connection_refused",
            "timeout",
            "tls_error",
            "blocked",
            "unavailable",
            "http_4xx",
            "http_5xx",
          ])
          .nullable(),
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
      error: safeText.nullable(),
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
