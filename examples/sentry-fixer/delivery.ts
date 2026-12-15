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

  return (headers: Headers, raw: Uint8Array): Incident | Response => {
    const supplied = headers.get("sentry-hook-signature");

    if (!supplied || !/^[a-f0-9]{64}$/.test(supplied)) return new Response(null, { status: 401 });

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

export type Verify = ReturnType<typeof sentry>;

async function readBounded(request: Request) {
  const length = request.headers.get("content-length");

  if (length && (!/^\d+$/.test(length) || Number(length) > maxBytes)) return null;

  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const raw = new Uint8Array(maxBytes);
  let size = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) return raw.subarray(0, size);

      if (size + value.byteLength > maxBytes) {
        await reader.cancel();

        return null;
      }

      raw.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

export function receiver(verify: Verify, accept: (event: Incident) => void) {
  return async (request: Request) => {
    const path = new URL(request.url).pathname;

    if (path === "/health" && request.method === "GET") return new Response(null, { status: 204 });

    if (path !== "/events" || request.method !== "POST") return new Response(null, { status: 404 });

    try {
      const raw = await readBounded(request);

      if (!raw) return new Response(null, { status: 413 });

      const result = verify(request.headers, raw);

      if (result instanceof Response) return result;

      accept(result);

      return new Response(null, { status: 202 });
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}
