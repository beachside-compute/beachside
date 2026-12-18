import { z } from "zod";
import { fetchMe, signedIn, signInHint } from "./cloud-auth";
import { callCloud, cloudUrl, parseBody, transientCloudError } from "./cloud-http";
import type { Change } from "./inbox-contract";
import { detail, eventType, uuid } from "./inbox-contract";
import { CliError, registerSecret } from "./output";
import type { Session } from "./session";

export const refresh = "Inspect the current inbox settings before trying again.";
export const conflict = (message: string) => new CliError("CONFLICT", message, refresh);

export const malformed = () =>
  new CliError("UNAVAILABLE", "Cloud did not confirm the requested organization, inbox or receipt");

function failure(status: number, { token, reader }: Pick<Effect, "token" | "reader">) {
  if (status === 401 && token?.startsWith("bst_"))
    return new CliError("UNAUTHENTICATED", "Check BEACHSIDE_TOKEN for expiry or revocation");

  if (status === 401)
    return reader
      ? new CliError("UNAUTHENTICATED", "Check the inbox reader token and UUID")
      : new CliError("UNAUTHENTICATED", "Sign in again", signInHint);

  if (status === 403)
    return new CliError("FORBIDDEN", "The selected organization denied inbox access");

  if (status === 404)
    return new CliError("NOT_FOUND", "The inbox, receipt or service is unavailable");

  if (status === 409 || status === 412)
    return reader
      ? new CliError(
          "CONFLICT",
          "The lease is busy, stale or needs a gap acknowledgement",
          "Check the lease and reconcile missing history before accepting a gap.",
        )
      : conflict("The inbox changed or cannot accept this operation");

  if (status === 422)
    return new CliError("SETUP_FAILED", "The receiver did not prove control", refresh);

  if (status === 400)
    return new CliError("USAGE", "Cloud rejected the inbox settings or credential");

  return (
    transientCloudError(status) ??
    new CliError("UNAVAILABLE", "Cloud rejected the request (HTTP " + status + ")")
  );
}

export async function operator(session: Session, read: boolean) {
  const key = session.ctx.env.BEACHSIDE_TOKEN?.trim();

  if (key) {
    registerSecret(key);

    if (!key.startsWith("bst_"))
      throw new CliError("FORBIDDEN", "Use an inbox-scoped organization key");
    const url = cloudUrl(session.ctx.env);
    const res = await callCloud(session, url, "/api/token", { token: key, timeoutMs: 15_000 });

    if (res.status !== 200) throw failure(res.status, { token: key });

    const access = await parseBody(
      res,
      z.object({
        role: z.string(),
        id: z.string().min(1).optional(),
        org: z.object({ id: z.string().min(1), slug: z.string().regex(/^[a-z0-9-]+$/) }),
      }),
    );

    if (!access.success) throw malformed();
    const { role, id, org } = access.data;
    const owner = role === "inboxes:manage";

    if (!owner && !(read && role === "inboxes:read"))
      throw new CliError(
        "FORBIDDEN",
        "Use an inboxes:manage key for changes or inboxes:read for metadata",
      );

    if (!id) throw malformed();
    const root = "/api/orgs/" + encodeURIComponent(org.id) + "/inboxes";

    return {
      session,
      url,
      token: key,
      root,
      owner,
      orgId: org.id,
      org: org.slug,
      actorId: "key:" + id,
    };
  }

  const { url, config, token } = await signedIn(session);

  if (/^(bst|bsw|bsi|bci)_/.test(token))
    throw new CliError(
      "FORBIDDEN",
      "Set BEACHSIDE_TOKEN to an inbox-scoped key or use your Cloud session",
    );
  const me = await fetchMe(session, url, token);
  const org = me.orgs.find((item) => item.id === config.org);

  if (!org)
    throw new CliError("NOT_FOUND", "Choose a current organization with beachside org use <slug>");
  const owner = org.role === "owner";

  if (!owner && !(read && org.role === "developer"))
    throw new CliError("FORBIDDEN", "Owners manage inboxes. Developers can inspect metadata.");

  if (!/^[a-z0-9-]+$/.test(org.slug) || !org.id || !me.user.id) throw malformed();
  const root = "/api/orgs/" + encodeURIComponent(org.id) + "/inboxes";

  return { session, url, token, root, owner, orgId: org.id, org: org.slug, actorId: me.user.id };
}

export type Operator = Awaited<ReturnType<typeof operator>>;

export async function read<T>(
  auth: Operator,
  path: string,
  schema: z.ZodType<T>,
  body?: { input: Change; dryRun: true },
) {
  const res = await callCloud(auth.session, auth.url, auth.root + path, {
    token: auth.token,
    timeoutMs: 15_000,
    method: body ? "POST" : "GET",
    body,
  });

  if (res.status !== 200) throw failure(res.status, auth);
  const checked = await parseBody(res, schema);

  if (!checked.success) throw malformed();

  return checked.data;
}

export function validConnection(
  url: string,
  view: { inboxId: string; endpoint?: string; mcp: string },
) {
  const prefix = url + "/api/hooks/inboxes/";

  return (
    view.mcp === url + "/api/inboxes/" + view.inboxId + "/mcp" &&
    (view.endpoint === undefined ||
      (view.endpoint.startsWith(prefix) &&
        uuid.safeParse(view.endpoint.slice(prefix.length)).success))
  );
}

export async function inspect(auth: Operator, name: string, before?: number) {
  const view = await read(auth, "/" + name + (before ? "?before=" + before : ""), detail);

  if (view.name !== name || view.orgId !== auth.orgId) throw malformed();

  if (!("version" in view)) return view;
  const { endpoint, source, readers, destinations, events } = view;

  if (
    !validConnection(auth.url, view) ||
    (auth.owner
      ? !(endpoint && source && readers && destinations)
      : [endpoint, source, readers, destinations].some((v) => v !== undefined)) ||
    (source && view.kind !== source.kind) ||
    (view.eventAfter ?? 0) > view.stats.head ||
    (view.nextBefore !== undefined &&
      (events.length !== 25 || view.nextBefore !== events.at(-1)?.seq)) ||
    new Set(events.map((item) => item.eventId)).size !== events.length ||
    events.some(
      (row, i) =>
        row.seq > view.stats.head ||
        row.seq >= (events[i - 1]?.seq ?? before ?? Number.MAX_SAFE_INTEGER) ||
        (source &&
          row.seq > (view.eventAfter ?? 0) &&
          row.name !== (view.eventName ?? eventType(source).name)),
    ) ||
    (readers &&
      (new Set(readers.map((r) => r.label)).size !== readers.length ||
        new Set(readers.map((r) => r.id)).size !== readers.length)) ||
    (destinations && new Set(destinations.map((d) => d.id)).size !== destinations.length)
  )
    throw malformed();

  return view;
}

export type Effect = {
  path: string;
  url: string;
  token?: string;
  headers?: Record<string, string>;
  body: unknown;
  reader?: boolean;
  action: string;
  reference: string;
  hint: string;
};

export function unknown(effect: Effect) {
  return new CliError(
    "OUTCOME_UNKNOWN",
    "Could not confirm inbox " + effect.action + " (" + effect.reference + ")",
    effect.hint,
  );
}

export async function submit(session: Session, effect: Effect) {
  if (session.ctx.signal.aborted) throw new CliError("INTERRUPTED", "Interrupted");

  const response = await callCloud(session, effect.url, effect.path, {
    method: "POST",
    token: effect.token,
    headers: effect.headers,
    body: effect.body,
    timeoutMs: 20_000,
  }).catch(() => {
    throw unknown(effect);
  });

  if (response.status >= 400 && response.status < 500 && response.status !== 408) {
    if (effect.action === "test" && response.status === 401)
      throw new CliError("UNAUTHENTICATED", "Check the source credential and clock");
    throw failure(response.status, effect);
  }

  if (!response.ok) throw unknown(effect);

  return response;
}

export async function secretInput(session: Session, variable?: string) {
  if (variable) {
    const value = session.ctx.env[variable];

    if (!value || !/^[!-~]{16,512}$/.test(value))
      throw new CliError("USAGE", "Provide a credential in the selected environment variable");
    registerSecret(value);

    return value;
  }

  if (session.ctx.stdinTerminal)
    throw new CliError(
      "USAGE",
      "Pipe the credential from a secret store. Interactive input could echo it.",
    );
  const chunks: Buffer[] = [];
  let n = 0;

  for await (const chunk of session.ctx.stdin()) {
    n += chunk.byteLength;

    if (n > 514) throw new CliError("USAGE", "Provide one credential on stdin");
    chunks.push(Buffer.from(chunk));
  }

  const value = Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/, "");

  if (!/^[!-~]{16,512}$/.test(value))
    throw new CliError(
      "USAGE",
      "Pipe one credential of 16–512 visible ASCII characters without spaces",
    );
  registerSecret(value);

  return value;
}
