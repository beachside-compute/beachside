import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { identity, incident, readBounded, type Mapping, type Verify } from "./delivery";

export const destination = z.strictObject({
  inbox: z.uuid(),
  revision: z.int().positive(),
  url: z
    .string()
    .regex(/^https:\/\/beachside-3000\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.boxd\.sh\/events$/),
});

export type Destination = z.infer<typeof destination>;

const envelope = z.discriminatedUnion("type", [
  destination.extend({ type: z.literal("challenge") }),
  destination.extend({ type: z.literal("sentry.issue"), incident: incident.strict() }),
]);

const signature = /^v1,[A-Za-z0-9+/]{43}=$/;

export function inbox(
  source: Mapping,
  target: Destination,
  secret: string,
  now: () => number = Date.now,
): Verify {
  const expected = destination.parse(target);

  if (!/^whsec_[A-Za-z0-9+/]{43}=$/.test(secret)) throw new Error("Invalid inbox key");
  const key = Buffer.from(secret.slice(6), "base64");

  if (key.toString("base64") !== secret.slice(6)) throw new Error("Invalid inbox key");

  return async (request) => {
    const { headers } = request;
    const id = headers.get("webhook-id");
    const timestamp = headers.get("webhook-timestamp");
    const supplied = headers.get("webhook-signature");
    const reject = () => new Response(null, { status: 401 });

    if (
      !id ||
      !/^[a-f0-9]{64}$/.test(id) ||
      !timestamp ||
      !/^\d{10}$/.test(timestamp) ||
      Math.abs(Math.floor(now() / 1000) - Number(timestamp)) > 300 ||
      !supplied ||
      !signature.test(supplied)
    )
      return reject();

    const raw = await readBounded(request);

    if (raw instanceof Response) return raw;

    const content = `${id}.${timestamp}.`;
    const digest = createHmac("sha256", key).update(content).update(raw).digest("base64");

    if (!timingSafeEqual(Buffer.from(supplied), Buffer.from(`v1,${digest}`))) return reject();

    try {
      const message = envelope.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
      );

      if (
        message.inbox !== expected.inbox ||
        message.revision !== expected.revision ||
        message.url !== expected.url
      )
        return reject();

      if (message.type === "challenge") {
        const proof = createHmac("sha256", key)
          .update("inbox.challenge.v1\0")
          .update(content)
          .update(raw)
          .digest("base64");

        return new Response(proof, { headers: { "cache-control": "no-store" } });
      }

      const event = message.incident;

      if (
        id !== identity(event) ||
        event.installation !== source.installation ||
        event.project !== source.project ||
        event.repositoryId !== source.repositoryId ||
        event.environment !== source.environment ||
        new Date(event.observed).toISOString() !== event.observed
      )
        return reject();

      return event;
    } catch {
      return new Response(null, { status: 400 });
    }
  };
}
