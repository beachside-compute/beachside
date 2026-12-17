import { z } from "zod";

const destinationHost = z
  .string()
  .max(259)
  .refine((value) => {
    const uri = "https://" + value;

    return URL.canParse(uri) && new URL(uri).host === value && publicHost(new URL(uri).hostname);
  });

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

const fieldValue = z.enum(["integer", "number", "string", "boolean", "json"]);
const fieldType = z.union([fieldValue, z.templateLiteral([fieldValue, "?"])]);
export const defaultEventName = "webhook.received";

type Field = z.infer<typeof fieldType>;

export function valueType(type: Field) {
  return fieldValue.parse(type.endsWith("?") ? type.slice(0, -1) : type);
}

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
    fields: fields.optional(),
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

type Descriptor = { name: string; fields?: Record<string, Field> };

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

// URL normalizes integer and abbreviated IPv4, IPv6 compression and IDNs before these checks.
function publicHost(host: string): boolean {
  if (host.startsWith("[")) {
    const address = host.slice(1, -1);
    const [first, second = ""] = address.split(":");

    if (!first || !/^[23][0-9a-f]{3}$/.test(first)) {
      return false;
    }

    const prefix = Number.parseInt(second || "0", 16);

    if (first === "2001" && prefix < 0x2_00) {
      // Routable exceptions inside the IETF block are PCP, TURN, DNS-SD, AMT and AS112.
      return /^2001:(?:1::[123]$|3:|4:112:)/.test(address);
    }

    return (
      first !== "2002" &&
      !(first === "2001" && prefix === 0xd_b8) &&
      !(first === "3fff" && prefix < 0x10_00)
    );
  }

  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a = 0, b = 0, c = 0, d = 0] = host.split(".").map(Number);

    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 &&
        (b === 168 ||
          // Only the PCP and TURN anycast addresses are public in 192.0.0.0/24.
          (b === 0 && (c === 2 || (c === 0 && d !== 9 && d !== 10))) ||
          (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }

  return (
    publicName.test(host) &&
    !/(?:^|\.)(?:local|internal|localhost|home\.arpa|onion|invalid)$/.test(host) &&
    !/(?:^|\.)(?:beachsidecompute\.com|beachside\.run|beachside\.sh)$/.test(host)
  );
}

const callbackUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    if (!value.startsWith("https://") || /[\s#\\]/.test(value) || !URL.canParse(value)) {
      return false;
    }

    const url = new URL(value);

    return !url.username && !url.password && url.port !== "0" && publicHost(url.hostname);
  })
  .transform((value) => new URL(value).href);

const target = z.string().regex(/^sub_[a-f0-9]{48}$/);

export const change = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), source: inboxSource }),
  z.strictObject({ action: z.literal("update"), source: inboxSource }),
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
  eventName: eventName.optional(),
  eventAfter: num.optional(),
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
  data: z.unknown().optional(),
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

const impact = z.object({
  previous: eventName,
  name: eventName,
  retained: z.boolean(),
  newCredential: z.boolean(),
  newSender: z.boolean(),
  ending: z.array(target),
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
  impact: impact.optional(),
});

export const applied = z.object({
  orgId: z.string(),
  name: inboxName,
  inboxId: id,
  operationId: id,
  version: num,
  action: z.string(),
  target: target.optional(),
  impact: impact.optional(),
});

const creation = applied.extend({ action: z.literal("create") });

export const created = z.union([
  creation.extend({
    endpoint: z.url(),
    mcp: z.url(),
    eventName: eventName.optional(),
    subscription: z.object({ name: eventName, arguments: z.object({ inboxId: id }) }),
  }),
  // Older Cloud receipts omitted the entire connection. Never accept a partial one.
  creation.extend({
    endpoint: z.never().optional(),
    mcp: z.never().optional(),
    eventName: z.never().optional(),
    subscription: z.never().optional(),
  }),
]);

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
        data: z.unknown().nonoptional(),
      }),
    )
    .max(50),
  truncated: z.boolean(),
  hasMore: z.boolean(),
  lease: uuid.nullable(),
  expiresAt: num.nullable(),
});
