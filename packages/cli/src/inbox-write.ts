import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { parseBody } from "./cloud-http";
import {
  applied,
  created,
  needsSecret,
  eventType,
  valueType,
  preview,
  readerKey,
  receiptId,
  signingKey,
  uuid,
} from "./inbox-contract";
import type { Inbox } from "./inbox-contract";
import type { Command } from "./inbox-flags";
import {
  conflict,
  inspect,
  malformed,
  read,
  refresh,
  secretInput,
  submit,
  unknown,
  validConnection,
} from "./inbox-http";
import type { Effect, Operator } from "./inbox-http";
import { grantLocalReader } from "./inbox-reader";
import { usage } from "./output";

type Write = Extract<Command, { action: "write" }>;

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function snapshot(item?: Inbox) {
  if (!item) return null;

  return {
    inboxId: item.inboxId,
    version: item.version,
    state: item.state,
    source: item.source,
    eventName: item.eventName,
    eventAfter: item.eventAfter,
    endpoint: item.endpoint,
    readers: item.readers,
    destinations: item.destinations?.map(({ id, label, host, mode }) => ({
      id,
      label,
      host,
      mode,
    })),
  };
}

function approval(auth: Operator, cmd: Write, plan: string, item?: Inbox) {
  const review = [auth.url, auth.actorId, auth.orgId, cmd.name, cmd.input, snapshot(item), plan];

  return plan + "." + hash(JSON.stringify(review));
}

function testData(item?: Inbox) {
  if (item?.source?.kind !== "custom")
    throw conflict("Use the provider's test delivery for a GitHub or Sentry inbox");

  if (!item.source.fields) return { message: "Test event", data: { items: [1, null] } };

  const values = {
    json: { items: [1, null] },
    string: "test",
    boolean: true,
    number: 1.25,
    integer: 1,
  };

  return Object.fromEntries(
    Object.entries(item.source.fields).map(([key, type]) => [key, values[valueType(type)]]),
  );
}

function checkTarget(input: Write["input"], item?: Inbox) {
  if (input.action === "create") return;

  if (!item) throw conflict("The inbox is still being created or removed");

  if (input.action === "test") {
    testData(item);

    return;
  }

  if (input.action === "grant" && item.readers?.some((r) => r.label === input.label))
    throw conflict("That reader label is already in use");

  if (input.action === "revoke" && !item.readers?.some((r) => r.label === input.label))
    throw conflict("Unknown reader");

  if ("target" in input && !item.destinations?.some((d) => d.id === input.target))
    throw conflict("Unknown destination");
}

function purpose(input: Write["input"], item?: Inbox) {
  switch (input.action) {
    case "create":
      return "Intake starts immediately. Verified destinations start receiving events unless paused.";
    case "update":
      return "Replace the source configuration. The inbox URL, history, grants and direct receivers stay in place.";
    case "test":
      return "Send a real sample to connected readers. This uses one monthly credit.";
    case "rotate":
      return "Replace the source key immediately. Update the sender.";
    case "grant":
      return input.webhook
        ? "Allow reading events and registering callbacks."
        : "Allow reading retained events.";
    case "revoke":
      return "Close this reader's streams and callbacks and invalidate its token.";
    case "connect":
      return item?.destinations?.some((d) => d.label === input.label)
        ? "Verify and replace the existing receiver. It can see duplicate deliveries."
        : "Verify the destination and start tracking new events.";
    case "disconnect":
      return "Discard pending deliveries for this destination.";
    case "pause":
      return "Hold managed callbacks. Intake, retention and MCP readers continue.";
    case "resume":
      return "Resume all managed callbacks, including queued work.";
    case "replay":
      return "Send this event again with its original ID and consume one replay.";
    case "remove":
      return "Close intake and permanently delete tokens, retained events and destinations. Cleanup releases the slot.";
  }
}

function describeChange(input: Write["input"], item?: Inbox) {
  if (input.action === "connect")
    return {
      action: input.action,
      label: input.label,
      host: new URL(input.url).host,
      urlSHA256: hash(input.url),
    };

  if (input.action === "test") return { action: input.action, data: testData(item) };

  return input;
}

function keyHint(input: Write["input"]) {
  if (input.action === "grant")
    return "Grant generates a reader token in the OS keychain. To supply your own, use --secret-stdin or --secret-env.";

  if (input.action === "connect") return "Supply the receiver’s whsec_ signing key on stdin.";

  return "Supply the source credential on stdin.";
}

function credentialChange(input: Write["input"], item?: Inbox) {
  if (input.action !== "update") return input.action === "test" || needsSecret(input.action);
  const before = item?.source;
  const next = input.source;

  if (!before) throw malformed();

  return (
    before.kind !== next.kind ||
    (before.kind === "custom" && next.kind === "custom" && before.auth !== next.auth)
  );
}

function describeImpact(
  result: NonNullable<z.infer<typeof applied>["impact"]>,
  phase: "preview" | "applied",
) {
  const { previous, name, retained, ending } = result;

  if (retained) return "MCP subscriptions continue on " + name + ".";

  const previewing = phase === "preview";

  const lines = [
    `MCP event ${previous} ${previewing ? "will retire" : "retired"}. Rediscover ${name} and resubscribe.`,
  ];

  if (ending.length) {
    const noun = ending.length === 1 ? "subscription" : "subscriptions";
    lines.push(
      `${ending.length} MCP Webhook ${noun} ${previewing ? "will end" : "ended"}.`,
      ...(previewing ? [] : ending),
    );
  }

  return lines.join("\n");
}

async function review(auth: Operator, cmd: Write, item?: Inbox) {
  const { name, input } = cmd;
  const { action } = input;

  const result =
    action === "test" ? undefined : await read(auth, "/" + name, preview, { input, dryRun: true });

  if (
    result &&
    (result.orgId !== auth.orgId ||
      result.actorId !== auth.actorId ||
      result.name !== name ||
      result.inboxId !== (item?.inboxId ?? null) ||
      result.version !== (item?.version ?? 0) ||
      !result.plan.startsWith(result.operationId + "." + result.expiresAt + ".") ||
      result.expiresAt <= Date.now() ||
      result.needsSecret !== credentialChange(input, item) ||
      (action === "update" &&
        (!item?.source ||
          !result.impact ||
          result.impact.previous !== (item.eventName ?? eventType(item.source).name) ||
          result.impact.newCredential !== result.needsSecret)) ||
      !isDeepStrictEqual(result.input, input))
  )
    throw malformed();
  const expiresAt = result?.expiresAt ?? Date.now() + 600_000;
  const operationId = result?.operationId ?? randomUUID();

  const plan =
    result?.plan ?? [operationId, expiresAt, randomBytes(32).toString("base64url")].join(".");

  const planId = approval(auth, cmd, plan, item);
  const requiresKey = result?.needsSecret ?? true;
  const note = purpose(input, item);

  const settings = describeChange(input, item);
  const { org, orgId } = auth;

  const info = {
    org,
    orgId,
    name,
    action,
    operationId,
    expiresAt,
    planId,
    needsSecret: requiresKey && action !== "grant",
    readerStorage: action === "grant" ? "keychain" : undefined,
    planName: result?.planName,
    limits: result?.limits,
    settings,
    impact: result?.impact,
    current: snapshot(item),
    note,
  };

  const lines = [
    action +
      " " +
      org +
      "/" +
      name +
      (item ? " · " + item.inboxId + " · version " + item.version + " · " + item.state : ""),
    JSON.stringify(settings),
    note,
  ];

  if (result?.impact) lines.push(describeImpact(result.impact, "preview"));

  for (const d of item?.destinations ?? []) {
    const ending = result?.impact?.ending.includes(d.id);
    lines.push([d.id, d.label ?? "MCP", d.host].join("  ") + (ending ? "  (ends)" : ""));
  }

  if (requiresKey) lines.push(keyHint(input));
  lines.push(
    "To apply this exact preview, replace --dry-run before " +
      new Date(expiresAt).toISOString() +
      " with --apply " +
      planId +
      (requiresKey && action !== "grant" ? " --secret-stdin" : ""),
  );
  auth.session.ctx.out.success(info, lines.join("\n"));

  return 0;
}

async function sendSample(auth: Operator, item: Inbox, secret: string, operationId: string) {
  if (!item.endpoint || item.source?.kind !== "custom") throw malformed();
  const body = testData(item);
  const headers: NonNullable<Effect["headers"]> = { "idempotency-key": operationId };

  if (item.source.auth === "hmac") {
    const time = String(Math.floor(Date.now() / 1000));
    headers["x-beachside-timestamp"] = time;
    headers["x-beachside-signature"] =
      "sha256=" +
      createHmac("sha256", secret)
        .update(time + "." + operationId + "." + JSON.stringify(body))
        .digest("hex");
  } else headers.authorization = "Bearer " + secret;

  const effect: Effect = {
    url: auth.url,
    path: new URL(item.endpoint).pathname,
    body,
    headers,
    action: "test",
    reference: item.name + " · " + operationId,
    hint: "Check history before sending another test event.",
  };

  const response = await submit(auth.session, effect);

  const ack = await parseBody(
    response,
    z.object({ eventId: receiptId, duplicate: z.boolean(), expiresAt: z.int().positive() }),
  );

  if (response.status !== 202 || !ack.success) throw unknown(effect);
  auth.session.ctx.out.success(
    { org: auth.org, name: item.name, inboxId: item.inboxId, ...ack.data },
    "Stored event " + ack.data.eventId + (ack.data.duplicate ? " (duplicate)" : ""),
  );

  return 0;
}

export async function write(auth: Operator, cmd: Write) {
  const { input, name, apply } = cmd;
  const { action } = input;
  const state = action === "create" ? undefined : await inspect(auth, name);
  const item = state && "version" in state ? state : undefined;
  checkTarget(input, item);

  if (cmd.dryRun) return review(auth, cmd, item);
  const plan = apply?.slice(0, apply.lastIndexOf("."));
  const [op, deadline] = plan?.split(".") ?? [];

  if (
    plan &&
    (!uuid.safeParse(op).success ||
      Number(deadline) <= Date.now() ||
      approval(auth, cmd, plan, item) !== apply)
  )
    throw conflict("The plan expired or the origin, caller, inbox, receiver or settings changed");

  if (action === "update" && credentialChange(input, item) && !cmd.secret)
    throw usage(
      "Use --secret-env NAME or --secret-stdin when changing the provider or authentication method.",
    );

  if (action === "grant" && !cmd.secret && item) {
    return grantLocalReader(auth, item.inboxId, (token, ref) =>
      applyChange(auth, cmd, item, plan, token, ref),
    );
  }

  const secret = cmd.secret ? await secretInput(auth.session, cmd.secretEnv) : undefined;

  if (secret === auth.token)
    throw usage("Use an inbox credential separate from your Cloud API key");

  if (action === "grant" && !readerKey.safeParse(secret).success)
    throw usage(
      "Omit the credential to generate a reader or supply bci_ followed by 32 random bytes encoded as unpadded base64url",
    );

  if (action === "connect" && !signingKey.safeParse(secret).success)
    throw usage("Use a Standard Webhooks key with whsec_ and 24–64 base64-encoded random bytes");

  return applyChange(auth, cmd, item, plan, secret);
}

async function applyChange(
  auth: Operator,
  cmd: Write,
  item: Inbox | undefined,
  plan: string | undefined,
  secret?: string,
  readerRef?: string,
) {
  const { input, name } = cmd;
  const { action } = input;
  const [op, deadline] = plan?.split(".") ?? [];

  if (plan && Number(deadline) <= Date.now())
    throw conflict("The plan expired while waiting for the credential");

  if (action === "test") {
    if (!item || !secret) throw malformed();

    return sendSample(auth, item, secret, op ?? randomUUID());
  }

  const reference = auth.org + "/" + name + (op ? " · " + op : "");

  const effect: Effect = {
    url: auth.url,
    path: auth.root + "/" + name,
    token: auth.token,
    body: {
      input,
      plan,
      secret,
      expected: item ? { inboxId: item.inboxId, version: item.version } : undefined,
      confirm: action === "remove" && !plan ? name : undefined,
    },
    action,
    reference,
    hint:
      "Use beachside inbox inspect " +
      name +
      " --json to reconcile the operation before retrying. " +
      (readerRef ? "The reader credential is saved at " + readerRef : refresh),
  };

  const response = await submit(auth.session, effect);

  const ack = await parseBody<z.infer<typeof created> | z.infer<typeof applied>>(
    response,
    action === "create" ? created : applied,
  );

  if (
    response.status !== (action === "create" ? 201 : 200) ||
    !ack.success ||
    ack.data.action !== action ||
    ack.data.name !== name ||
    ack.data.orgId !== auth.orgId ||
    (op && ack.data.operationId !== op) ||
    (item && ack.data.inboxId !== item.inboxId) ||
    ack.data.version !== (item?.version ?? 0) + 1 ||
    (action === "update" &&
      (!ack.data.impact ||
        !item?.source ||
        ack.data.impact.newCredential !== credentialChange(input, item) ||
        ack.data.impact.previous !== (item.eventName ?? eventType(item.source).name))) ||
    (action === "create" &&
      "subscription" in ack.data &&
      ack.data.subscription &&
      (!validConnection(auth.url, ack.data) ||
        ack.data.subscription.arguments.inboxId !== ack.data.inboxId ||
        ack.data.subscription.name !== (ack.data.eventName ?? eventType(input.source).name))) ||
    (action === "connect" && !ack.data.target)
  )
    throw unknown(effect);

  const connection =
    "subscription" in ack.data && ack.data.subscription
      ? [
          "Intake " + ack.data.endpoint,
          "MCP " + ack.data.mcp,
          ack.data.subscription.name + " " + JSON.stringify(ack.data.subscription.arguments),
        ]
      : [];

  auth.session.ctx.out.success(
    { org: auth.org, ...ack.data, readerRef },
    "Confirmed " +
      action +
      " for " +
      reference +
      (ack.data.target ? " · " + ack.data.target : "") +
      (ack.data.impact ? "\n" + describeImpact(ack.data.impact, "applied") : "") +
      (connection.length ? "\n" + connection.join("\n") : "") +
      (readerRef ? "\nBEACHSIDE_INBOX_TOKEN=" + readerRef : ""),
  );

  return 0;
}
