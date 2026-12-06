import { z } from "zod";
import {
  configuredCloudBroker,
  githubOidcError,
  readToken,
  signInHint,
  type CloudOrgRequest,
} from "./cloud-auth";
import { callCloud } from "./cloud-http";
import { CliError, registerSecret } from "./output";
import type { Session } from "./session";

/**
 * Beachside Cloud's org boards: hosted beachbar boards under `/api/orgs/:org/boards`, used by
 * `beachside board` and `create --board` while the CLI is signed in. Nothing is saved to disk;
 * every board token comes from the cloud API for the signed-in person or org token.
 */

const timeoutMs = 15_000;

const Board = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
  archivedAt: z.number().nullable(),
});

const Counts = z.object({ messages: z.number(), reads: z.number(), guardChecks: z.number() });

const Plan = z
  .object({
    messages: z.number().nullable(),
    reads: z.number().nullable(),
    guardChecks: z.number().nullable(),
    boards: z.number().nullable(),
    retentionDays: z.number().nullable(),
  })
  .nullable();

const Usage = z
  .object({ totals: Counts, period: z.object({ startsAt: z.number(), endsAt: z.number() }) })
  .nullable();

const Overview = z.object({
  orgId: z.string(),
  tier: z.string().nullable(),
  plan: Plan,
  usage: Usage,
  boards: z.array(Board.extend({ messages: z.number(), reads: z.number() })),
  url: z.string(),
});

export type CloudBoardsOverview = z.infer<typeof Overview>;

const UsageSummary = Overview.pick({ orgId: true, tier: true, plan: true, usage: true });

export type CloudBoardsUsage = z.infer<typeof UsageSummary>;

const Detail = z.object({
  orgId: z.string(),
  board: Board,
  me: z.object({ name: z.string(), role: z.string() }),
  people: z.array(z.object({ name: z.string(), displayName: z.string() })),
  url: z.string(),
});

export type CloudBoardDetail = z.infer<typeof Detail>;

const Token = z.object({
  id: z.string(),
  agent: z.string(),
  role: z.string(),
  createdAt: z.number(),
  expiresAt: z.number().nullable(),
  revokedAt: z.number().nullable(),
  sandboxId: z.string().nullable().optional(),
});

export type CloudBoardToken = z.infer<typeof Token>;

const Minted = Token.extend({ token: z.string().min(1), url: z.string().nullable() });

export type CloudMintedBoardToken = z.infer<typeof Minted> & { url: string };

const ErrorBody = z.object({
  error: z.object({ code: z.string().optional(), message: z.string().optional() }),
});

/** Beachside Cloud's answer to a board call that failed, with the reason it gave. */
export class CloudBoardError extends CliError {
  constructor(
    code: string,
    message: string,
    readonly reason: string | undefined,
    hint?: string,
    retryable = false,
  ) {
    super(code, message, hint, undefined, "rejected", undefined, retryable);
  }
}

const statusCodes = new Map([
  [400, "INVALID_ARGUMENT"],
  [403, "FORBIDDEN"],
  [404, "NOT_FOUND"],
  [409, "CONFLICT"],
  [429, "RATE_LIMIT"],
]);

/** A failed answer as a Beachside error; `what` says what was being done. */
export async function cloudBoardFailure(response: Response, what: string): Promise<CliError> {
  const body = ErrorBody.safeParse(await response.json().catch(() => undefined));
  const reason = body.success ? body.data.error.code : undefined;
  const message = body.success ? body.data.error.message : undefined;

  if (response.status === 401)
    return new CloudBoardError(
      "UNAUTHENTICATED",
      `${what}: your Beachside Cloud session has expired or was signed out`,
      reason,
      "run `beachside login`",
    );

  const code =
    statusCodes.get(response.status) ?? (response.status >= 500 ? "UNAVAILABLE" : "INTERNAL");

  const hint =
    reason === "board_not_found"
      ? "list your org's boards with `beachside board ls`"
      : reason === "token_not_found"
        ? "list the board's tokens with `beachside board token ls --board <name>`"
        : code === "FORBIDDEN"
          ? "check your role in the org, or switch orgs with `beachside org use <slug>`"
          : undefined;

  return new CloudBoardError(
    code,
    `${what}: ${message ?? `Beachside Cloud answered ${response.status}`}`,
    reason,
    hint,
    code === "RATE_LIMIT" || code === "UNAVAILABLE",
  );
}

type Init = { method?: string; body?: unknown; detached?: boolean };

function boardsPath(auth: CloudBoardAuth, rest = ""): string {
  return `/api/orgs/${encodeURIComponent(auth.orgId)}/boards${rest}`;
}

function boardPath(auth: CloudBoardAuth, board: string, rest = ""): string {
  return boardsPath(auth, `/${encodeURIComponent(board)}${rest}`);
}

async function send(
  session: Session,
  auth: CloudBoardAuth,
  path: string,
  what: string,
  init: Init = {},
): Promise<Response> {
  const response = await callCloud(session, auth.url, path, {
    ...init,
    token: auth.token,
    timeoutMs,
  });

  if (!response.ok) throw await cloudBoardFailure(response, what);

  return response;
}

async function json<T>(
  session: Session,
  auth: CloudBoardAuth,
  path: string,
  schema: z.ZodType<T>,
  what: string,
  init: Init = {},
): Promise<T> {
  const response = await send(session, auth, path, what, init);
  const parsed = schema.safeParse(await response.json().catch(() => undefined));

  if (!parsed.success)
    throw new CliError("INTERNAL", `${what}: Beachside Cloud returned an unexpected answer`);

  return parsed.data;
}

export function listCloudBoards(
  session: Session,
  auth: CloudBoardAuth,
): Promise<CloudBoardsOverview> {
  return json(session, auth, boardsPath(auth), Overview, "listing your org's boards");
}

export function cloudBoardsUsage(
  session: Session,
  auth: CloudBoardAuth,
): Promise<CloudBoardsUsage> {
  return json(session, auth, boardsPath(auth, "/usage"), UsageSummary, "reading board usage");
}

export function createCloudBoard(
  session: Session,
  auth: CloudBoardAuth,
  name: string,
): Promise<z.infer<typeof Board>> {
  return json(session, auth, boardsPath(auth), Board, `creating board ${name}`, {
    method: "POST",
    body: { name },
  });
}

export function showCloudBoard(
  session: Session,
  auth: CloudBoardAuth,
  board: string,
): Promise<CloudBoardDetail> {
  return json(session, auth, boardPath(auth, board), Detail, `reading board ${board}`);
}

const Settings = z.object({
  staleMinutes: z.number().int().nonnegative(),
  workerTasks: z.boolean(),
  guard: z.object({
    mode: z.enum(["off", "report", "enforce"]),
    checks: z.array(z.enum(["secret", "injection"])),
    threshold: z.number(),
    onError: z.enum(["allow", "block"]),
  }),
});

export type CloudBoardSettings = z.infer<typeof Settings>;

/** A change to an org board's settings; a field left out stays as it is. */
export type CloudBoardSettingsPatch = {
  staleMinutes?: number;
  workerTasks?: boolean;
  guard?: Partial<CloudBoardSettings["guard"]>;
};

export function saveCloudBoardSettings(
  session: Session,
  auth: CloudBoardAuth,
  board: string,
  patch: CloudBoardSettingsPatch,
): Promise<CloudBoardSettings> {
  return json(session, auth, boardPath(auth, board, "/settings"), Settings, `changing ${board}`, {
    method: "PATCH",
    body: patch,
  });
}

export function archiveCloudBoard(
  session: Session,
  auth: CloudBoardAuth,
  board: string,
): Promise<z.infer<typeof Board>> {
  return json(session, auth, boardPath(auth, board, "/archive"), Board, `archiving ${board}`, {
    method: "POST",
  });
}

export async function deleteCloudBoard(
  session: Session,
  auth: CloudBoardAuth,
  board: string,
): Promise<void> {
  await send(session, auth, boardPath(auth, board), `deleting board ${board}`, {
    method: "DELETE",
  });
}

export function listCloudBoardTokens(
  session: Session,
  auth: CloudBoardAuth,
  board: string,
): Promise<CloudBoardToken[]> {
  return json(
    session,
    auth,
    boardPath(auth, board, "/tokens"),
    z.array(Token),
    `listing tokens on board ${board}`,
  );
}

/** What a mint asks for: an agent's token, or `human` for the signed-in person's own session. */
export type CloudMintRequest =
  | { kind: "agent"; agent: string; role: string; ttlSeconds?: number }
  | { kind: "human" };

/**
 * Mint a token on an org board. Once the request is sent the token may exist, so anything but a
 * clear refusal says so: the outcome is unknown, never a silent failure.
 */
export async function mintCloudBoardToken(
  session: Session,
  auth: CloudBoardAuth,
  board: string,
  request: CloudMintRequest,
  /** `board token mint` prints the token on purpose; everywhere else it is redacted. */
  options: { printed?: boolean } = {},
): Promise<CloudMintedBoardToken> {
  const what = `minting a token on board ${board}`;

  const body =
    request.kind === "human"
      ? { kind: "human" }
      : {
          agent: request.agent,
          role: request.role,
          ...(request.ttlSeconds !== undefined && { ttlSeconds: request.ttlSeconds }),
        };

  const mayBeLive = new CliError(
    "OUTCOME_UNKNOWN",
    `Beachside Cloud may have minted a token on board ${board}, but no clear answer came back`,
    `the token may be live: list it with \`beachside board token ls --board ${board}\` and revoke it with \`beachside board token revoke <id> --board ${board}\``,
    undefined,
    "unknown",
  );

  let response: Response;

  try {
    response = await callCloud(session, auth.url, boardPath(auth, board, "/tokens"), {
      method: "POST",
      token: auth.token,
      body,
      timeoutMs,
    });
  } catch (cause) {
    if (cause instanceof CliError && cause.code === "INTERRUPTED") throw cause;

    throw mayBeLive;
  }

  // A 5xx may come after beachbar minted it; a 4xx is a refusal before anything was made.
  if (response.status >= 500) throw mayBeLive;

  if (!response.ok) throw await cloudBoardFailure(response, what);

  const parsed = Minted.safeParse(await response.json().catch(() => undefined));

  if (!parsed.success) throw mayBeLive;

  // The token is a credential: nothing the CLI prints by accident may carry it.
  if (!options.printed) registerSecret(parsed.data.token);

  if (!parsed.data.url) {
    await revokeCloudBoardToken(session, auth, board, parsed.data.id).catch(() => undefined);

    throw new CliError(
      "UNAVAILABLE",
      `${what}: Beachside Cloud did not say where board ${board} is served, so the token was revoked`,
      "try again in a moment",
      undefined,
      "rejected",
      undefined,
      true,
    );
  }

  return { ...parsed.data, url: parsed.data.url };
}

/** Revoke a token by id; a token or board the cloud no longer knows counts as revoked. */
export async function revokeCloudBoardToken(
  session: Session,
  auth: CloudBoardAuth,
  board: string,
  tokenId: string,
  options: { detached?: boolean } = {},
): Promise<CloudBoardToken | null> {
  try {
    return await json(
      session,
      auth,
      boardPath(auth, board, `/tokens/${encodeURIComponent(tokenId)}`),
      Token,
      `revoking token ${tokenId} on board ${board}`,
      { method: "DELETE", ...options },
    );
  } catch (cause) {
    if (
      cause instanceof CloudBoardError &&
      (cause.reason === "token_not_found" || cause.reason === "board_not_found")
    )
      return null;

    throw cause;
  }
}

/**
 * The org board a hosted board URL names: `https://<host>/v1/t/<tenant>/b/<board id>`. Self-hosted
 * beachbar serves boards at `/v1/b/<board id>`, so this tells a recorded token's issuer apart.
 */
export function hostedBoardUrl(url: string): { tenant: string; boardId: string } | null {
  let pathname: string;

  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }

  const match = /^\/v1\/t\/([a-z0-9_-]+)\/b\/(b_[a-z0-9]+)\/?$/.exec(pathname);

  return match ? { tenant: match[1]!, boardId: match[2]! } : null;
}

/** Whether a hosted board's tenant is this org's. Tenants are the org id without its `org_`. */
export function sameOrg(tenant: string, orgId: string): boolean {
  return orgId.replace(/^org_/, "") === tenant;
}

/** The sign-in `beachside board` uses for the org's hosted boards. */
export type CloudBoardAuth = CloudOrgRequest & {
  /** True for a person's `beachside login`; false for BEACHSIDE_TOKEN or GitHub Actions OIDC. */
  person: boolean;
};

const boardAuths = new WeakMap<Session, Promise<CloudBoardAuth | null>>();

/**
 * The Beachside Cloud sign-in for org boards, or null when signed out so beachbar's self-hosted
 * boards stay in use. Signed in without a usable org or address is an error, never a fallback.
 */
export function cloudBoardAuth(session: Session): Promise<CloudBoardAuth | null> {
  let found = boardAuths.get(session);

  if (!found) {
    found = resolveCloudBoardAuth(session);
    boardAuths.set(session, found);
  }

  return found;
}

async function resolveCloudBoardAuth(session: Session): Promise<CloudBoardAuth | null> {
  const state = await configuredCloudBroker(session);

  if (state.kind === "signed_out") return null;

  if (state.kind === "origin_mismatch")
    throw new CliError(
      "UNAUTHENTICATED",
      `Signed in to ${state.signedInUrl}, not ${state.requestedUrl}`,
      `${signInHint} to sign in to ${state.requestedUrl}, or unset BEACHSIDE_CLOUD_URL`,
    );

  if (state.kind === "no_org")
    throw new CliError(
      "UNAUTHENTICATED",
      "No active Beachside Cloud org, so there are no org boards to use",
      "pick one with `beachside org use <slug>`",
    );

  const { auth } = state;

  if (auth.kind === "github_oidc") {
    let token: string;

    try {
      token = await auth.provider.token();
    } catch (cause) {
      throw githubOidcError(cause, auth.url, session.ctx.env.BEACHSIDE_ORG?.trim() || undefined);
    }

    registerSecret(token);

    return { url: state.url, orgId: state.orgId, token, person: false };
  }

  return {
    url: state.url,
    orgId: state.orgId,
    token: await readToken(session, auth.config),
    person: !session.ctx.env.BEACHSIDE_TOKEN?.trim(),
  };
}
