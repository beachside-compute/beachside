import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { incident, readBounded, type Mapping, type Verify } from "./delivery";

export const subscriptionId = z.string().regex(/^sub_[a-f0-9]{48}$/);

export const webhookKey = z
  .string()
  .regex(/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/)
  .refine((value) => {
    const bytes = Buffer.from(value.slice(6), "base64");

    return bytes.length >= 24 && bytes.length <= 64 && bytes.toString("base64") === value.slice(6);
  });

const signature = /^v1,[A-Za-z0-9+/]{43}=(?: v1,[A-Za-z0-9+/]{43}=)?$/;
const cursor = z.string().min(1).max(1024);

const envelope = z.union([
  z.object({
    type: z.literal("verification"),
    challenge: z.string().min(1).max(1024),
  }),
  z.object({ type: z.literal("gap"), cursor }),
  z.object({
    type: z.literal("terminated"),
    error: z.object({ code: z.int(), message: z.string() }),
  }),
  z.strictObject({
    name: z.literal("sentry.issue"),
    eventId: z.ulid(),
    timestamp: z.iso.datetime(),
    data: incident.omit({ environment: true }).strict(),
    cursor,
  }),
]);

type Binding = { source: Mapping; subscription: string };

export function inbox(secret: string, binding?: Binding, now: () => number = Date.now): Verify {
  const key = Buffer.from(webhookKey.parse(secret).slice(6), "base64");
  const expected = binding && subscriptionId.parse(binding.subscription);

  return async (request) => {
    const { headers } = request;
    const id = headers.get("webhook-id");
    const timestamp = headers.get("webhook-timestamp");
    const supplied = headers.get("webhook-signature");
    const route = subscriptionId.safeParse(headers.get("x-mcp-subscription-id"));
    const reject = () => new Response(null, { status: 401 });

    if (
      !route.success ||
      (expected && route.data !== expected) ||
      !id ||
      !/^msg_[A-Za-z0-9_-]{16,90}$/.test(id) ||
      !timestamp ||
      !/^\d{10,12}$/.test(timestamp) ||
      Math.abs(Math.floor(now() / 1000) - Number(timestamp)) > 300 ||
      !supplied ||
      !signature.test(supplied)
    )
      return reject();

    const raw = await readBounded(request);

    if (raw instanceof Response) return raw;

    const digest = createHmac("sha256", key)
      .update(`${id}.${timestamp}.`)
      .update(raw)
      .digest("base64");

    const mac = Buffer.from(`v1,${digest}`);
    const matches = supplied.split(" ").map((part) => timingSafeEqual(Buffer.from(part), mac));

    if (!matches.includes(true)) return reject();

    try {
      const message = envelope.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
      );

      if ("type" in message && message.type === "verification") {
        return Response.json(
          { challenge: message.challenge },
          { headers: { "cache-control": "no-store" } },
        );
      }

      if (!binding) return new Response(null, { status: 503 });

      if ("type" in message)
        return {
          notice: message.type,
          messageId: id,
          subscription: route.data,
          code: message.type === "terminated" ? message.error.code : null,
        };

      const { data, timestamp: observed, eventId } = message;
      const { source } = binding;

      if (
        data.installation !== source.installation ||
        data.project !== source.project ||
        data.repositoryId !== source.repositoryId ||
        data.observed !== observed ||
        new Date(observed).toISOString() !== observed
      )
        return reject();

      return { ...data, environment: source.environment, eventId, messageId: id };
    } catch {
      return new Response(null, { status: 400 });
    }
  };
}
