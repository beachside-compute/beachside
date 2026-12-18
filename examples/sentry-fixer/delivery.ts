import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const numeric = z.string().regex(/^[1-9]\d{0,19}$/);

export const mapping = z.object({
  installation: z.uuid(),
  project: numeric,
  repositoryId: numeric,
  environment: z.literal("production"),
});

export type Mapping = z.infer<typeof mapping>;

const timestamp = z.iso.datetime({ offset: true });

export const incident = mapping.extend({
  issue: numeric,
  kind: z.enum(["created", "regressed"]),
  observed: timestamp,
});

export type Incident = z.infer<typeof incident>;

const message = z.object({
  action: z.string(),
  installation: z.object({ uuid: z.uuid() }),
  data: z.object({
    issue: z.object({
      id: numeric,
      issueCategory: z.string(),
      project: z.object({ id: numeric }),
      status: z.string(),
      substatus: z.string().nullable().optional(),
      firstSeen: timestamp,
      lastSeen: timestamp,
    }),
  }),
});

export function identity(event: Incident) {
  const { installation, project, issue, kind, observed } = event;

  return createHash("sha256")
    .update([installation, project, issue, kind, kind === "regressed" ? observed : ""].join("/"))
    .digest("hex");
}

export const maxBytes = 256 * 1024;

export function sentry(source: Mapping, secret: string) {
  if (!secret.trim()) throw new Error("Missing Sentry client secret");

  return async (request: Request): Promise<Incident | Response> => {
    const { headers } = request;
    const supplied = headers.get("sentry-hook-signature");

    if (!supplied || !/^[a-f0-9]{64}$/.test(supplied)) return new Response(null, { status: 401 });

    const raw = await readBounded(request);

    if (raw instanceof Response) return raw;

    const expected = createHmac("sha256", secret).update(raw).digest();

    if (!timingSafeEqual(expected, Buffer.from(supplied, "hex")))
      return new Response(null, { status: 401 });

    if (headers.get("sentry-hook-resource") !== "issue") return new Response(null, { status: 204 });

    try {
      const payload = message.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
      );

      const { issue } = payload.data;
      const regression = payload.action === "unresolved" && issue.substatus === "regressed";

      if (
        payload.installation.uuid !== source.installation ||
        issue.project.id !== source.project ||
        issue.issueCategory !== "error" ||
        issue.status !== "unresolved" ||
        (payload.action !== "created" && !regression)
      )
        return new Response(null, { status: 204 });

      return incident.parse({
        ...source,
        issue: issue.id,
        kind: regression ? "regressed" : "created",
        observed: new Date(regression ? issue.lastSeen : issue.firstSeen).toISOString(),
      });
    } catch {
      return new Response(null, { status: 400 });
    }
  };
}

export type Receipt = Incident & { eventId?: string; messageId?: string };

export type Notice = {
  notice: "gap" | "terminated";
  messageId: string;
  subscription: string;
  code: number | null;
};

export type Verify = (request: Request) => Promise<Receipt | Notice | Response>;

export async function readBounded(request: Request) {
  const length = request.headers.get("content-length");

  if (length !== null && !/^\d+$/.test(length)) return new Response(null, { status: 400 });

  if (Number(length) > maxBytes) return new Response(null, { status: 413 });

  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  let raw = new Uint8Array();
  let size = 0;
  let expired = false;

  const timeout = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, 500);

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (expired) return new Response(null, { status: 408 });

      if (done) return raw.subarray(0, size);

      const needed = size + value.byteLength;

      if (needed > maxBytes) {
        void reader.cancel().catch(() => {});

        return new Response(null, { status: 413 });
      }

      if (needed > raw.length) {
        const next = new Uint8Array(Math.min(maxBytes, Math.max(needed, raw.length * 2)));
        next.set(raw);
        raw = next;
      }

      raw.set(value, size);
      size = needed;
    }
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
}

export function receiver(
  verify: Verify,
  accept: (event: Receipt) => void,
  record?: (notice: Notice) => void,
) {
  return async (request: Request) => {
    const path = new URL(request.url).pathname;

    if (path === "/health" && request.method === "GET") return new Response(null, { status: 204 });

    if (path !== "/events" || request.method !== "POST") return new Response(null, { status: 404 });

    try {
      const result = await verify(request);

      if (result instanceof Response) return result;

      if ("notice" in result) {
        if (!record) return new Response(null, { status: 503 });
        record(result);

        return new Response(null, { status: 204 });
      }

      accept(result);

      return new Response(null, { status: 202 });
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}
