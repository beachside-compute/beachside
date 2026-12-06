import { z } from "zod";
import {
  configuredCloudBroker,
  githubOidcError,
  readToken,
  resolveCloudAuth,
  signInHint,
  Me,
} from "./cloud-auth";
import { callCloud, cloudOrigin, cloudUrl, parseBody } from "./cloud-http";
import { CliError, registerSecret } from "./output";
import type { Session } from "./session";

const CloudBrokerToken = z.object({
  url: z.string().min(1),
  token: z.string().min(1),
  expiresAt: z.iso.datetime({ offset: true }),
});

export type CloudBrokerToken = z.infer<typeof CloudBrokerToken>;

const CloudErrorBody = z.object({
  error: z.object({ code: z.string().optional(), message: z.string().optional() }),
});

export type MintCloudBrokerTokenOptions = {
  signal?: AbortSignal;
  /** Ignore `session.ctx.signal` so cleanup can still mint a revocation token after Ctrl-C. */
  detached?: boolean;
};

/** Mint a short-lived issuer JWT for the active org's hosted broker. */
export async function mintCloudBrokerToken(
  session: Session,
  options: MintCloudBrokerTokenOptions = {},
): Promise<CloudBrokerToken> {
  const auth = await resolveCloudAuth(session, {
    explicit: true,
    signal: options.detached ? options.signal : undefined,
    detached: options.detached,
  });

  if (!auth) throw new CliError("UNAUTHENTICATED", "Not signed in to Beachside Cloud", signInHint);

  let url: string;
  let orgId: string;
  let token: string;

  if (auth.kind === "github_oidc") {
    url = auth.url;
    orgId = auth.org;

    try {
      token = await auth.provider.token(options.signal);
    } catch (cause) {
      throw githubOidcError(cause, auth.url, session.ctx.env.BEACHSIDE_ORG?.trim() || undefined);
    }

    registerSecret(token);
  } else {
    url = cloudUrl(session.ctx.env);

    if (cloudOrigin(auth.config.url, "cloud.url") !== url)
      throw new CliError(
        "UNAUTHENTICATED",
        `Signed in to ${auth.config.url}, not ${url}`,
        `${signInHint} to sign in to ${url}, or unset BEACHSIDE_CLOUD_URL`,
      );

    if (!auth.config.org)
      throw new CliError(
        "UNAUTHENTICATED",
        "No active Beachside Cloud org",
        "pick one with `beachside org use <slug>`",
      );

    orgId = auth.config.org;
    token = await readToken(session, auth.config, options.detached ? options.signal : undefined);
  }

  const response = await callCloud(
    session,
    url,
    `/api/orgs/${encodeURIComponent(orgId)}/broker/token`,
    {
      method: "POST",
      token,
      signal: options.signal,
      detached: options.detached,
      timeoutMs: 15_000,
    },
  );

  if (response.status === 401)
    throw new CliError(
      "UNAUTHENTICATED",
      "Your Beachside Cloud session has expired or was signed out",
      signInHint,
    );

  if (response.status === 403) {
    const body = await parseBody(response, CloudErrorBody);
    const code = body.success ? body.data.error.code : undefined;
    const message = body.success ? body.data.error.message : undefined;

    if (code === "org_disabled" || code === "tenant_suspended")
      throw new CliError(
        "FORBIDDEN",
        message ??
          (code === "org_disabled"
            ? "This Beachside Cloud org is disabled"
            : "This org's hosted credential broker is suspended"),
      );

    throw new CliError(
      "FORBIDDEN",
      message ?? "Your role in this Beachside Cloud org does not allow issuing broker grants",
      "ask an org owner for the developer role, or switch orgs with `beachside org use <slug>`",
    );
  }

  if (response.status === 404)
    throw new CliError(
      "NOT_FOUND",
      "Your active Beachside Cloud org was not found or you are no longer a member",
      "pick an org with `beachside org ls` and `beachside org use <slug>`",
    );

  if (response.status === 429)
    throw new CliError(
      "RATE_LIMIT",
      "Beachside Cloud is rate limiting requests for this org",
      "wait a moment and try again",
      undefined,
      "rejected",
      undefined,
      true,
    );

  if (!response.ok) {
    const body = await parseBody(response, CloudErrorBody);
    const message = body.success ? body.data.error.message : undefined;

    throw new CliError(
      response.status >= 500 ? "UNAVAILABLE" : "INTERNAL",
      message ?? `Beachside Cloud answered ${response.status} when minting a broker token`,
      response.status >= 500 ? "try again in a moment" : undefined,
      undefined,
      "rejected",
      undefined,
      response.status >= 500,
    );
  }

  const parsed = await parseBody(response, CloudBrokerToken);

  if (!parsed.success)
    throw new CliError("INTERNAL", "Beachside Cloud returned an invalid broker token response");

  registerSecret(parsed.data.token);

  return {
    url: cloudOrigin(parsed.data.url, "broker url"),
    token: parsed.data.token,
    expiresAt: parsed.data.expiresAt,
  };
}

const CloudBrokerStatus = z.object({
  status: z.string(),
  url: z.string().nullable(),
});

export type CloudBrokerInfo = {
  orgId: string;
  orgSlug?: string;
  brokerUrl?: string;
};

/** Best-effort lookup of the current org's slug and hosted broker URL; returns null when signed out. */
export async function cloudBrokerInfo(session: Session): Promise<CloudBrokerInfo | null> {
  const state = await configuredCloudBroker(session).catch(() => null);

  if (!state || state.kind !== "ready") return null;

  if (state.auth.kind === "github_oidc") return { orgId: state.orgId, orgSlug: state.auth.orgSlug };

  try {
    const token = await readToken(session, state.auth.config);

    const [meResult, brokerResult] = await Promise.allSettled([
      callCloud(session, state.url, "/api/me", { token, timeoutMs: 3_000 }),
      callCloud(session, state.url, `/api/orgs/${encodeURIComponent(state.orgId)}/broker`, {
        token,
        timeoutMs: 3_000,
      }),
    ]);

    let orgSlug: string | undefined;

    if (meResult.status === "fulfilled" && meResult.value.ok) {
      const parsed = await parseBody(meResult.value, Me);

      if (parsed.success)
        orgSlug = parsed.data.orgs.find((candidate) => candidate.id === state.orgId)?.slug;
    }

    let brokerUrl: string | undefined;

    if (brokerResult.status === "fulfilled" && brokerResult.value.ok) {
      const parsed = await parseBody(brokerResult.value, CloudBrokerStatus);

      if (parsed.success && parsed.data.url) brokerUrl = parsed.data.url;
    }

    return { orgId: state.orgId, orgSlug, brokerUrl };
  } catch {
    return { orgId: state.orgId };
  }
}
