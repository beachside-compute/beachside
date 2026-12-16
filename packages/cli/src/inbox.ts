import { createHash } from "node:crypto";
import { z } from "zod";
import { fetchMe, signedIn, signInHint } from "./cloud-auth";
import { callCloud, parseBody, transientCloudError } from "./cloud-http";
import type { Flags } from "./commands";
import { CliError, usage } from "./output";
import type { Session } from "./session";

const actionSchema = z.enum([
  "inspect",
  "create",
  "redirect",
  "pause",
  "resume",
  "replay",
  "remove",
]);

const alias = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const number = z.int().nonnegative();
const numeric = z.string().regex(/^[1-9]\d{0,19}$/);

const preview = z
  .string()
  .regex(/^https:\/\/beachside-3000\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.boxd\.sh\/events$/);

const attempt = z.object({
  revision: number,
  startedAt: number,
  duration: number.nullable(),
  manual: z.union([z.literal(0), z.literal(1)]),
  http: z.int().min(100).max(599).nullable(),
  error: z
    .enum(["unavailable", "timeout", "unverified", "configuration", "authority", "paused"])
    .nullable(),
});

const receipt = z.object({
  id: hex,
  issue: numeric,
  kind: z.enum(["created", "regressed"]),
  observed: z.iso.datetime(),
  acceptedAt: number,
  expiresAt: number,
  delivery: z.enum(["pending", "sending", "blocked", "exhausted", "accepted"]),
  due: number.nullable(),
  replays: number.max(3),
  attempts: z.array(attempt),
  outcome: z.literal("unknown"),
});

const inbox = z.object({
  orgId: z.string(),
  inbox: z.uuid(),
  installation: z.uuid(),
  project: numeric,
  repositoryId: numeric,
  revision: number,
  version: number,
  destination: alias.nullable(),
  state: z.enum(["unconfigured", "paused", "running", "removed"]),
  total: number,
  before: hex.nullish(),
  nextBefore: hex.nullish(),
  targets: z
    .array(z.object({ name: alias, targetId: hex, revision: number, url: preview }))
    .max(8)
    .optional(),
  endpoint: z.string().optional(),
  events: z.array(receipt).max(25),
});

const inspect = "run `beachside inbox inspect sentry --json` to check the current state";
const conflict = (message: string) => new CliError("CONFLICT", message, inspect);

function parse(flags: Flags) {
  const [verb, kind, ...rest] = flags.positionals;
  const action = actionSchema.safeParse(verb);
  const event = flags.string("event");
  const before = flags.string("before");
  const destination = flags.string("destination");
  const revision = flags.string("if-revision");
  const apply = flags.string("apply");

  if (!action.success || kind !== "sentry" || rest.length)
    throw usage("Use `beachside inbox <action> sentry`");

  if (verb === "inspect" && (revision !== undefined || apply !== undefined))
    throw usage("Inspection takes only an optional --event or --before");

  if (
    before !== undefined &&
    (verb !== "inspect" || event !== undefined || !hex.safeParse(before).success)
  )
    throw usage("Use --before with an inspection cursor and without --event");

  if (
    (verb === "redirect") !== (destination !== undefined) ||
    (destination !== undefined && !alias.safeParse(destination).success)
  )
    throw usage("Only redirect takes --destination <configured name>");

  if (
    (verb === "replay" && event === undefined) ||
    (event !== undefined &&
      (!["inspect", "replay"].includes(action.data) || !hex.safeParse(event).success))
  )
    throw usage("Replay needs --event <receipt ID>. Inspect also accepts this flag.");

  if (
    revision !== undefined &&
    (!/^(0|[1-9]\d*)$/.test(revision) || !Number.isSafeInteger(Number(revision)))
  )
    throw usage("Use --if-revision with a non-negative integer");

  if (apply !== undefined && !hex.safeParse(apply).success)
    throw usage("Use the plan ID printed by the preview with --apply");

  return { action: action.data, event, before, destination, revision, apply };
}

function failure(status: number) {
  if (status === 401) return new CliError("UNAUTHENTICATED", "Sign in again", signInHint);

  if (status === 403) return new CliError("FORBIDDEN", "The selected org denied inbox access");

  if (status === 404)
    return new CliError("NOT_FOUND", "The pilot inbox or receipt is unavailable in this org");

  if (status === 409 || status === 412)
    return conflict("The inbox changed or cannot accept this operation");

  if (status === 422)
    return new CliError("SETUP_FAILED", "The receiver did not prove control", inspect);

  return (
    transientCloudError(status) ??
    new CliError("UNAVAILABLE", `Cloud could not verify the inbox (HTTP ${status})`)
  );
}

export async function inboxCommand(session: Session, flags: Flags): Promise<number> {
  const { action, event, before, destination, revision, apply } = parse(flags);

  if (session.ctx.env.BEACHSIDE_TOKEN?.trim() || session.ctx.env.GITHUB_ACTIONS === "true")
    throw new CliError(
      "FORBIDDEN",
      "Inbox commands require an operator's personal Cloud session",
      "run on the operator machine without BEACHSIDE_TOKEN",
    );
  const { url, token, config } = await signedIn(session);

  if (/^(bst|bsw|bsi)_/.test(token))
    throw new CliError("FORBIDDEN", "Machine tokens cannot manage inboxes");
  const me = await fetchMe(session, url, token);
  const org = me.orgs.find((item) => item.id === config.org);

  if (!org) throw new CliError("NOT_FOUND", "Choose a current org with `beachside org use <slug>`");

  if (org.role !== "owner" && !(action === "inspect" && org.role === "developer"))
    throw new CliError("FORBIDDEN", "Owners manage inboxes. Developers can inspect.");
  const path = `/api/orgs/${encodeURIComponent(org.id)}/inboxes/sentry`;
  const auth = { token, timeoutMs: 15_000 };
  const query = event ? `?event=${event}` : before ? `?before=${before}` : "";
  const res = await callCloud(session, url, path + query, auth);

  if (res.status !== 200) throw failure(res.status);
  const parsed = await parseBody(res, inbox);

  if (
    !parsed.success &&
    parsed.error.issues.some((issue) => issue.path[0] === "targets" && issue.path.at(-1) === "url")
  )
    throw new CliError(
      "UNAVAILABLE",
      "The pilot only supports approved HTTPS boxd previews on port 3000 at /events",
    );

  if (
    !parsed.success ||
    parsed.data.orgId !== org.id ||
    (parsed.data.before ?? undefined) !== before ||
    (before && parsed.data.events.some((item) => item.id === before)) ||
    (parsed.data.nextBefore &&
      (event || parsed.data.nextBefore !== parsed.data.events.at(-1)?.id)) ||
    (event && (parsed.data.events.length !== 1 || parsed.data.events[0]?.id !== event))
  )
    throw new CliError("UNAVAILABLE", "Cloud did not confirm this org and inbox receipt");
  const view = parsed.data;

  if (view.endpoint !== undefined) {
    const prefix = `${url}/api/hooks/sentry/`;

    if (
      !view.endpoint.startsWith(prefix) ||
      !z.uuid().safeParse(view.endpoint.slice(prefix.length)).success
    )
      throw new CliError("UNAVAILABLE", "Cloud returned an unexpected source URL");
  }

  const activeTarget = view.targets?.find(
    (item) => item.name === view.destination && item.revision === view.revision,
  );

  const receiver = view.destination
    ? [`Destination ${view.destination}${activeTarget ? " at " + activeTarget.url : ""}`]
    : [];

  if (action === "inspect") {
    const lines = [
      `${org.slug} / Sentry   ${view.state}   revision ${view.revision}   ${view.total} retained`,
      ...receiver,
      ...view.events.map(
        (e) =>
          `${e.id}   issue ${e.issue}   ${e.delivery}   attempts ${e.attempts.length}   outcome ${e.outcome}`,
      ),
    ];

    if (view.nextBefore)
      lines.push(`Older receipts: beachside inbox inspect sentry --before ${view.nextBefore}`);

    if (view.endpoint) lines.push(view.endpoint);
    session.ctx.out.success({ org: org.slug, ...view }, lines.join("\n"));

    return 0;
  }

  if (revision !== undefined && Number(revision) !== view.revision)
    throw conflict("The destination revision changed");

  if (
    (action === "create" && view.state !== "unconfigured") ||
    (action === "remove" && !["running", "paused"].includes(view.state)) ||
    (["pause", "replay"].includes(action) && view.state !== "running") ||
    (["resume", "redirect"].includes(action) && view.state !== "paused")
  )
    throw conflict(`Cannot ${action} a ${view.state} inbox`);

  const target = view.targets?.find(
    (item) => item.name === destination && item.revision === view.revision + 1,
  );

  if (action === "redirect" && !target) throw conflict("No approved next revision has this name");

  if (action === "resume" && !activeTarget)
    throw conflict(
      "The current receiver is unavailable. Check its approval and revision before resuming",
    );
  const item = view.events[0];

  if (
    action === "replay" &&
    (!item || !["accepted", "exhausted", "blocked"].includes(item.delivery) || item.replays >= 3)
  )
    throw conflict("This receipt is already pending or its replay budget is spent");

  const command = {
    action,
    inbox: view.inbox,
    ...(action !== "create" && { version: view.version, ifRevision: view.revision }),
    ...(target && { destination: target.name, targetId: target.targetId }),
    ...(event && { event }),
  };

  const plan = {
    org: org.slug,
    orgId: org.id,
    action,
    inbox: view.inbox,
    state: view.state,
    version: view.version,
    revision: view.revision,
    installation: view.installation,
    project: view.project,
    repositoryId: view.repositoryId,
    destination: view.destination,
    activeTarget,
    target,
    event,
  };

  const planId = createHash("sha256")
    .update(JSON.stringify({ actor: me.user.id, url, plan }))
    .digest("hex");

  if (apply === undefined) {
    const lines = [
      `${action} Sentry inbox ${view.inbox} in ${org.slug} (revision ${view.revision})`,
      `Sentry project ${view.project} / GitHub repository ${view.repositoryId}`,
      ...receiver,
      ...(target ? [`Prove ${target.name} at ${target.url} and remain paused`] : []),
      ...(event ? [`Replay ${event} with its original identity`] : []),
      ...(action === "remove"
        ? ["Removal erases retained receipts and attempts and disables this route."]
        : []),
      `Repeat with --apply ${planId} to confirm.`,
    ];

    session.ctx.out.success({ ...plan, planId }, lines.join("\n"));

    return 0;
  }

  if (apply !== planId) throw conflict("The approved plan no longer matches");

  const unknown = () =>
    new CliError("OUTCOME_UNKNOWN", `Could not confirm ${action} for inbox ${view.inbox}`, inspect);

  const result = await callCloud(session, url, path, {
    ...auth,
    method: "POST",
    body: command,
  }).catch(() => {
    throw unknown();
  });

  if (result.status >= 400 && result.status < 500 && result.status !== 408)
    throw failure(result.status);

  const ack = await parseBody(
    result,
    z.object({
      orgId: z.literal(org.id),
      inbox: z.literal(view.inbox),
      action: z.literal(action),
      operationId: z.string().regex(/^[a-z0-9]{32}$/),
    }),
  );

  if (result.status !== (action === "create" ? 201 : 200) || !ack.success) throw unknown();
  session.ctx.out.success(
    { org: org.slug, ...ack.data },
    `Cloud recorded ${action} for ${org.slug} (operation ${ack.data.operationId})`,
  );

  return 0;
}
