import { z } from "zod";
import { currentOrg, fetchMe, signedIn, signInHint, type Org } from "./cloud-auth";
import { callCloud } from "./cloud-http";
import type { Flags } from "./commands";
import { CliError, usage } from "./output";
import { renderRows } from "./profiles";
import type { Session } from "./session";

export const tokenActions = ["create", "ls", "revoke"] as const;

const roles = ["developer", "viewer", "inboxes:read", "inboxes:manage"] as const;
const lifetimes = ["30", "90", "365", "never"] as const;
const timeoutMs = 15_000;

const Summary = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  start: z.string(),
  createdBy: z.object({ id: z.string(), name: z.string() }),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
});

type Summary = z.infer<typeof Summary>;

const Secret = z.object({ secret: z.string().min(1) });
const Created = z.object({ token: Summary });
const Listed = z.object({ tokens: z.array(Summary) });

const ErrorBody = z.object({
  error: z.object({ code: z.string().optional(), message: z.string().optional() }),
});

type Target = { url: string; token: string; org: Org };

/** The signed-in person and their current org; org API tokens cannot manage tokens. */
async function target(session: Session): Promise<Target> {
  if (session.ctx.env.BEACHSIDE_TOKEN?.trim())
    throw new CliError(
      "UNAUTHENTICATED",
      "Org API tokens cannot manage API tokens; this needs your own sign-in",
      "unset BEACHSIDE_TOKEN and run `beachside login`",
    );

  const { url, token, config } = await signedIn(session);
  const org = currentOrg(await fetchMe(session, url, token), config.org);

  if (!org)
    throw new CliError(
      "UNAUTHENTICATED",
      "No active Beachside Cloud org",
      "pick one with `beachside org use <slug>`",
    );

  return { url, token, org };
}

function tokensPath(org: Org, rest = ""): string {
  return `/api/orgs/${encodeURIComponent(org.id)}/tokens${rest}`;
}

async function failure(
  response: Response,
  what: string,
  notFound = "check your orgs with `beachside org ls` and pick one with `beachside org use <slug>`",
): Promise<CliError> {
  const body = ErrorBody.safeParse(await response.json().catch(() => undefined));
  const message = body.success ? body.data.error.message : undefined;

  if (response.status === 401)
    return new CliError(
      "UNAUTHENTICATED",
      `${what}: your Beachside Cloud session has expired or was signed out`,
      signInHint,
    );

  if (response.status === 403)
    return new CliError(
      "FORBIDDEN",
      `${what}: ${message ?? "your role in this org does not allow this"}`,
      "owners and developers manage API tokens; switch orgs with `beachside org use <slug>`",
    );

  const code =
    response.status === 400
      ? "INVALID_ARGUMENT"
      : response.status === 404
        ? "NOT_FOUND"
        : response.status === 409
          ? "CONFLICT"
          : response.status === 429
            ? "RATE_LIMIT"
            : response.status >= 500
              ? "UNAVAILABLE"
              : "INTERNAL";

  return new CliError(
    code,
    `${what}: ${message ?? `Beachside Cloud answered ${response.status}`}`,
    code === "NOT_FOUND" ? notFound : undefined,
    undefined,
    undefined,
    undefined,
    code === "RATE_LIMIT" || code === "UNAVAILABLE",
  );
}

async function parse<T>(response: Response, schema: z.ZodType<T>, what: string): Promise<T> {
  const parsed = schema.safeParse(await response.json().catch(() => undefined));

  if (!parsed.success)
    throw new CliError("INTERNAL", `${what}: Beachside Cloud returned an unexpected answer`);

  return parsed.data;
}

function orgData(org: Org) {
  return { id: org.id, slug: org.slug, name: org.name };
}

function day(value: string | null, never: string): string {
  return value ? value.slice(0, 10) : never;
}

async function createToken(session: Session, flags: Flags, args: string[]): Promise<number> {
  if (args.length !== 1) throw usage("token create takes one name", "beachside token create ci");
  const name = args[0]!.trim();

  if (!name || name.length > 64) throw usage("A token name has 1 to 64 characters");
  const role = flags.string("role") ?? "developer";

  if (!z.enum(roles).safeParse(role).success) throw usage(`Choose --role from ${roles.join(", ")}`);
  const expires = flags.string("expires") ?? "90";

  if (!z.enum(lifetimes).safeParse(expires).success)
    throw usage(`--expires must be 30, 90, 365 or never, not ${expires}`);

  const { url, token, org } = await target(session);
  const what = `creating an API token in ${org.slug}`;
  let response: Response;

  try {
    response = await callCloud(session, url, tokensPath(org), {
      method: "POST",
      token,
      timeoutMs,
      body: { name, role, expiresInDays: expires === "never" ? null : Number(expires) },
    });
  } catch (cause) {
    if (cause instanceof CliError && cause.code === "UNAVAILABLE")
      throw new CliError(
        "OUTCOME_UNKNOWN",
        `${what}: no answer came back, so the token may exist without anyone holding it`,
        "check with `beachside token ls` and revoke it with `beachside token revoke <id>`",
      );
    throw cause;
  }

  const mayBeLive = new CliError(
    "OUTCOME_UNKNOWN",
    `${what}: no usable answer came back, so the token may exist without anyone holding it`,
    "check with `beachside token ls` and revoke it with `beachside token revoke <id>`",
  );

  if (response.status >= 500) throw mayBeLive;

  if (!response.ok) throw await failure(response, what);
  const body: unknown = await response.json().catch(() => undefined);
  const secret = Secret.safeParse(body);

  if (!secret.success) throw mayBeLive;
  // The secret is never shown again, so a summary this CLI cannot read does not cost it.
  const summary = Created.safeParse(body).data?.token;

  const about = summary
    ? `${summary.name} (${summary.role}) in ${org.slug}, token ${summary.id}, expires ${day(summary.expiresAt, "never")}`
    : `${name} in ${org.slug}`;

  // Shown once, on purpose: this is the command that hands a token out.
  session.ctx.out.success(
    { org: orgData(org), ...(summary ?? { name, role }), token: secret.data.secret },
    [
      `# ${about}. Shown once; it acts as you in this org.`,
      `export BEACHSIDE_TOKEN=${secret.data.secret}`,
    ].join("\n"),
  );

  return 0;
}

async function listTokens(session: Session, args: string[]): Promise<number> {
  if (args.length) throw usage("token ls takes no arguments");
  const { url, token, org } = await target(session);
  const what = `listing API tokens in ${org.slug}`;
  const response = await callCloud(session, url, tokensPath(org), { token, timeoutMs });

  if (!response.ok) throw await failure(response, what);
  const { tokens } = await parse(response, Listed, what);

  session.ctx.out.success(
    { org: orgData(org), tokens },
    tokens.length
      ? renderRows([
          ["ID", "NAME", "ROLE", "STARTS", "CREATED BY", "EXPIRES", "LAST USED"],
          ...tokens.map((row: Summary) => [
            row.id,
            row.name,
            row.role,
            `${row.start}…`,
            row.createdBy.name,
            day(row.expiresAt, "never"),
            day(row.lastUsedAt, "-"),
          ]),
        ])
      : `no API tokens in ${org.slug}; create one with \`beachside token create <name>\``,
  );

  return 0;
}

async function revokeToken(session: Session, args: string[]): Promise<number> {
  if (args.length !== 1) throw usage("token revoke takes one token id", "see `beachside token ls`");
  const id = args[0]!;
  const { url, token, org } = await target(session);
  const what = `revoking API token ${id} in ${org.slug}`;

  const response = await callCloud(session, url, tokensPath(org, `/${encodeURIComponent(id)}`), {
    method: "DELETE",
    token,
    timeoutMs,
  });

  if (!response.ok)
    throw await failure(response, what, "list the org's tokens with `beachside token ls`");

  session.ctx.out.success({ org: orgData(org), id, revoked: true }, `revoked ${id}`);

  return 0;
}

/** Org API tokens (`bst_…`) for the SDK and CI, made with your own sign-in in the current org. */
export async function tokenCommand(session: Session, flags: Flags): Promise<number> {
  const [action, ...args] = flags.positionals;

  if ((flags.string("role") || flags.string("expires")) && action !== "create")
    throw usage("--role and --expires only apply to `beachside token create`");

  switch (action) {
    case "create":
      return createToken(session, flags, args);
    case "ls":
      return listTokens(session, args);
    case "revoke":
      return revokeToken(session, args);
    default:
      throw usage(
        action ? `Unknown token command ${action}` : "token needs an action",
        `use one of: ${tokenActions.join(", ")}`,
      );
  }
}
