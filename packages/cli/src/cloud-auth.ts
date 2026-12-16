import {
  StateClient,
  StateClientError,
  createGitHubOidcTokenProvider,
  describeRetry,
  isBeachsideCloudEnvEnabled,
  isGitHubActionsOidcAvailable,
  type GitHubOidcTokenProvider,
} from "beachside/reporting";
import { z } from "zod";
import { resolveEnvReferences, type CloudConfig } from "./config";
import { cloudError } from "./cloud-store";
import {
  callCloud,
  cloudOrigin,
  cloudUrl,
  parseBody,
  transientCloudError,
  userAgent,
} from "./cloud-http";
import { CliError, registerSecret } from "./output";
import type { Session } from "./session";

export const Org = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  personal: z.boolean(),
  role: z.string().min(1),
  previousSlugs: z.array(z.string()).default([]),
});

export type Org = z.infer<typeof Org>;

export const Me = z.object({
  user: z.object({ id: z.string(), email: z.string(), name: z.string() }),
  orgs: z.array(Org),
});

export type Me = z.infer<typeof Me>;

/** The org commands act in: the chosen one while still a member, else the personal org. */
export function currentOrg(me: Me, chosen: string | undefined): Org | null {
  return (
    me.orgs.find((org) => org.id === chosen) ??
    me.orgs.find((org) => org.personal) ??
    me.orgs[0] ??
    null
  );
}

export const signInHint = "run `beachside login`";

const tokenOrgs = new WeakMap<Session, Promise<{ id: string; slug: string }>>();

type OidcSessionState = {
  url: string;
  org?: string;
  provider: GitHubOidcTokenProvider;
};

const oidcSessions = new WeakMap<Session, OidcSessionState>();

function oidcSession(session: Session, url: string, org: string | undefined): OidcSessionState {
  const existing = oidcSessions.get(session);

  if (existing && existing.url === url && existing.org === org) return existing;

  const { out, signal, env } = session.ctx;

  const entry: OidcSessionState = {
    url,
    org,
    provider: createGitHubOidcTokenProvider({
      url,
      ...(org && { org }),
      env,
      userAgent,
      signal,
      onRetry: (event) =>
        out.event(
          "cloud_retry",
          { attempt: event.attempt, attempts: event.attempts, cause: event.cause.code },
          describeRetry(event),
        ),
    }),
  };

  oidcSessions.set(session, entry);

  return entry;
}

export function githubOidcError(cause: unknown, url: string, org?: string): CliError {
  if (cause instanceof CliError) return cause;

  if (cause instanceof StateClientError) {
    if (cause.errorCode === "workflow_not_trusted")
      return new CliError(
        "FORBIDDEN",
        "This GitHub Actions workflow is not trusted by Beachside Cloud",
        `trust this workflow on the Credentials page at ${url}, set BEACHSIDE_TOKEN, or set BEACHSIDE_CLOUD_REPORTING=0`,
      );

    if (cause.errorCode === "ambiguous_org")
      return new CliError(
        "CONFLICT",
        "Multiple Beachside Cloud orgs match this repository",
        "set BEACHSIDE_ORG to the org slug or id you want to use",
      );

    if (cause.errorCode === "org_disabled")
      return new CliError("FORBIDDEN", cause.detail ?? "This Beachside Cloud org is disabled");

    if (cause.status === 404)
      return new CliError(
        "NOT_FOUND",
        org ? `Beachside Cloud org ${org} was not found` : "Beachside Cloud org was not found",
        org ? "check BEACHSIDE_ORG" : undefined,
      );

    if (cause.code === "UNAUTHENTICATED")
      return new CliError(
        "UNAUTHENTICATED",
        cause.message || "GitHub Actions OIDC authentication failed",
        "ensure the job has `permissions: { id-token: write }`, or set BEACHSIDE_TOKEN",
      );

    return cloudError(cause, "GitHub Actions OIDC");
  }

  return new CliError(
    "UNAVAILABLE",
    `GitHub Actions OIDC exchange failed: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
}

export type ResolvedCloudAuth =
  | { kind: "config"; url: string; org?: string; config: CloudConfig }
  | {
      kind: "github_oidc";
      url: string;
      org: string;
      orgSlug: string;
      provider: GitHubOidcTokenProvider;
    };

export async function resolveCloudAuth(
  session: Session,
  options: { explicit?: boolean; signal?: AbortSignal; detached?: boolean } = {},
): Promise<ResolvedCloudAuth | null> {
  const staticConfig = await cloudConfig(session);

  if (staticConfig)
    return {
      kind: "config",
      url: staticConfig.url,
      org: staticConfig.org,
      config: staticConfig,
    };

  const { env } = session.ctx;
  const org = env.BEACHSIDE_ORG?.trim() || undefined;
  const cloudEnvOptIn = isBeachsideCloudEnvEnabled(env);
  const configStateCloud = (await session.config()).value.state?.kind === "cloud";
  const explicit = Boolean(options.explicit || org || cloudEnvOptIn || configStateCloud);

  if (!explicit) return null;

  if (!isGitHubActionsOidcAvailable(env)) {
    if (org)
      throw new CliError(
        "UNAUTHENTICATED",
        `BEACHSIDE_ORG (${org}) is set, but no Beachside Cloud credentials or GitHub Actions OIDC variables are available`,
        "set BEACHSIDE_TOKEN, run `beachside login`, or add `permissions: { id-token: write }` in GitHub Actions",
      );

    if (cloudEnvOptIn && env.GITHUB_ACTIONS && env.GITHUB_ACTIONS !== "false")
      throw new CliError(
        "UNAUTHENTICATED",
        "BEACHSIDE_CLOUD is enabled in GitHub Actions, but GitHub Actions OIDC variables are not available",
        "set BEACHSIDE_TOKEN, run `beachside login`, or add `permissions: { id-token: write }` in GitHub Actions",
      );

    return null;
  }

  if (env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) registerSecret(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
  const url = cloudUrl(env);
  const entry = oidcSession(session, url, org);

  const provider = options.detached
    ? createGitHubOidcTokenProvider({
        url,
        ...(org && { org }),
        env,
        userAgent,
      })
    : entry.provider;

  try {
    const exchanged = await provider.exchange(options.signal);
    registerSecret(exchanged.token);

    return {
      kind: "github_oidc",
      url,
      org: exchanged.org.id,
      orgSlug: exchanged.org.slug,
      provider,
    };
  } catch (cause) {
    throw githubOidcError(cause, url, org);
  }
}

/** Active cloud target (url and org id) for caching, including already-exchanged OIDC sessions. */
export async function cloudStateTarget(
  session: Session,
): Promise<{ url: string; org: string } | undefined> {
  const config = await cloudConfig(session);

  if (config?.org) return { url: config.url, org: config.org };
  const active = oidcSessions.get(session);
  const exchanged = active?.provider.peek();

  if (active && exchanged) return { url: active.url, org: exchanged.org.id };

  return undefined;
}

/** Active cloud URL and org slug (if already known locally/cached without extra network calls). */
export async function cloudTraceTarget(
  session: Session,
): Promise<{ url: string; orgSlug?: string } | undefined> {
  const active = oidcSessions.get(session);
  const exchanged = active?.provider.peek();

  if (active && exchanged) return { url: active.url, orgSlug: exchanged.org.slug };

  const tokenOrgPromise = tokenOrgs.get(session);

  if (tokenOrgPromise) {
    try {
      const resolved = await tokenOrgPromise;

      return { url: cloudUrl(session.ctx.env), orgSlug: resolved.slug };
    } catch {
      return undefined;
    }
  }

  const stored = (await session.config()).value.cloud;

  if (stored) {
    try {
      return { url: cloudOrigin(stored.url, "cloud.url"), orgSlug: stored.orgSlug };
    } catch {
      return undefined;
    }
  }

  return undefined;
}

/** The org an org API token belongs to, asked once per invocation. */
async function tokenOrg(
  session: Session,
  url: string,
  token: string,
): Promise<{ id: string; slug: string }> {
  const client = new StateClient({
    url,
    token: () => token,
    userAgent,
    signal: session.ctx.signal,
  });

  try {
    const info = await client.tokenInfo();

    return { id: info.org.id, slug: info.org.slug };
  } catch (cause) {
    if (cause instanceof StateClientError && cause.code === "UNAUTHENTICATED")
      throw new CliError(
        "UNAUTHENTICATED",
        "Beachside Cloud refused BEACHSIDE_TOKEN",
        "create an org API token on the Credentials page, or unset BEACHSIDE_TOKEN to use `beachside login`",
      );
    throw cause instanceof StateClientError ? cloudError(cause, "BEACHSIDE_TOKEN") : cause;
  }
}

/**
 * The Beachside Cloud sign-in in use. An org API token in `BEACHSIDE_TOKEN`, as in CI, wins over
 * the one `beachside login` stored, and picks its own org.
 */
export async function cloudConfig(session: Session): Promise<CloudConfig | undefined> {
  const { env } = session.ctx;
  const token = env.BEACHSIDE_TOKEN?.trim();

  if (!token) return (await session.config()).value.cloud;
  registerSecret(token);
  const url = cloudUrl(env);
  let org = tokenOrgs.get(session);

  if (!org) {
    org = tokenOrg(session, url, token);
    tokenOrgs.set(session, org);
  }

  const resolved = await org;

  return { url, token: "env:BEACHSIDE_TOKEN", org: resolved.id, orgSlug: resolved.slug };
}

/** The stored session token, read from its reference if it is one; never printed. */
export async function readToken(
  session: Session,
  config: CloudConfig,
  signal?: AbortSignal,
): Promise<string> {
  const resolved = z
    .string()
    .parse(resolveEnvReferences(config.token, session.ctx.env, "cloud.token"));

  const token = await session.secret(resolved, "cloud.token", signal);

  registerSecret(token);

  return token;
}

type SignedIn = { url: string; token: string; config: CloudConfig };

/** The stored sign-in, its token read; refuses when the address in use is not the one it is for. */
export async function signedIn(session: Session, signal?: AbortSignal): Promise<SignedIn> {
  const config = await cloudConfig(session);
  const url = cloudUrl(session.ctx.env);

  if (!config)
    throw new CliError("UNAUTHENTICATED", "Not signed in to Beachside Cloud", signInHint);

  if (cloudOrigin(config.url, "cloud.url") !== url)
    throw new CliError(
      "UNAUTHENTICATED",
      `Signed in to ${config.url}, not ${url}`,
      `${signInHint} to sign in to ${url}, or unset BEACHSIDE_CLOUD_URL`,
    );

  return { url, token: await readToken(session, config, signal), config };
}

export type CloudBrokerState =
  | { kind: "ready"; url: string; orgId: string; auth: ResolvedCloudAuth }
  | { kind: "signed_out" }
  | { kind: "no_org"; url: string }
  | { kind: "origin_mismatch"; signedInUrl: string; requestedUrl: string };

export type CloudOrgTarget = { url: string; orgId: string };

/**
 * Resolve the org target from local config/env only without making any network calls (for `--offline`).
 * Returns null when not signed in or no org id is known locally.
 */
export async function offlineCloudOrgTarget(session: Session): Promise<CloudOrgTarget | null> {
  const loaded = await session.config();
  const { env } = session.ctx;
  const requestedUrl = cloudUrl(env);
  const stored = loaded.value.cloud;

  if (stored?.org) {
    if (cloudOrigin(stored.url, "cloud.url") !== requestedUrl) return null;

    return { url: requestedUrl, orgId: stored.org };
  }

  const org = env.BEACHSIDE_ORG?.trim();

  if (org && org.startsWith("org_")) return { url: requestedUrl, orgId: org };

  return null;
}

export type CloudOrgRequest = {
  url: string;
  orgId: string;
  token: string;
};

/**
 * Resolve Beachside Cloud credentials for org API calls (session, `BEACHSIDE_TOKEN`, or GitHub OIDC).
 * When `explicit` is false, returns null if signed out or no active org is configured.
 */
export async function resolveCloudOrgRequest(
  session: Session,
  options: { explicit?: boolean } = {},
): Promise<CloudOrgRequest | null> {
  if (!options.explicit) {
    const { env, flags } = session.ctx;

    if (reportingOff(env)) return null;

    const loaded = await session.config();

    if (flags.stateDir || env.BEACHSIDE_STATE_DIR || loaded.value.state?.kind === "fs") return null;

    if (!env.BEACHSIDE_TOKEN?.trim() && loaded.value.cloud?.reporting === false) return null;
  }

  const auth = await resolveCloudAuth(session, { explicit: options.explicit });

  if (!auth) {
    if (options.explicit)
      throw new CliError("UNAUTHENTICATED", "Not signed in to Beachside Cloud", signInHint);

    return null;
  }

  if (auth.kind === "github_oidc") {
    let token: string;

    try {
      token = await auth.provider.token();
    } catch (cause) {
      throw githubOidcError(cause, auth.url, session.ctx.env.BEACHSIDE_ORG?.trim() || undefined);
    }

    registerSecret(token);

    return { url: auth.url, orgId: auth.org, token };
  }

  const url = cloudUrl(session.ctx.env);

  if (cloudOrigin(auth.config.url, "cloud.url") !== url) {
    if (options.explicit)
      throw new CliError(
        "UNAUTHENTICATED",
        `Signed in to ${auth.config.url}, not ${url}`,
        `${signInHint} to sign in to ${url}, or unset BEACHSIDE_CLOUD_URL`,
      );

    return null;
  }

  if (!auth.config.org) {
    if (options.explicit)
      throw new CliError(
        "UNAUTHENTICATED",
        "No active Beachside Cloud org",
        "pick one with `beachside org use <slug>`",
      );

    return null;
  }

  const token = await readToken(session, auth.config);

  return { url, orgId: auth.config.org, token };
}

/** Lightweight check for whether Cloud sign-in (session, BEACHSIDE_TOKEN, or GitHub Actions OIDC) is ready. */
export async function configuredCloudBroker(
  session: Session,
  options: { explicit?: boolean } = {},
): Promise<CloudBrokerState> {
  const auth = await resolveCloudAuth(session, { explicit: options.explicit });

  if (!auth) return { kind: "signed_out" };

  if (auth.kind === "github_oidc") return { kind: "ready", url: auth.url, orgId: auth.org, auth };

  const requestedUrl = cloudUrl(session.ctx.env);
  const signedInUrl = cloudOrigin(auth.config.url, "cloud.url");

  if (signedInUrl !== requestedUrl) return { kind: "origin_mismatch", signedInUrl, requestedUrl };

  if (!auth.config.org) return { kind: "no_org", url: signedInUrl };

  return { kind: "ready", url: signedInUrl, orgId: auth.config.org, auth };
}

/** Legacy reporting opt-out (`cloud.reporting: false` or `BEACHSIDE_CLOUD_REPORTING=0`). */
export function reportingOff(env: Session["ctx"]["env"], config?: CloudConfig): boolean {
  const setting = env.BEACHSIDE_CLOUD_REPORTING?.trim().toLowerCase();

  return config?.reporting === false || ["0", "false", "off", "no", "n"].includes(setting ?? "");
}

export async function fetchMe(session: Session, url: string, token: string): Promise<Me> {
  const response = await callCloud(session, url, "/api/me", { token });

  if (response.status === 401)
    throw new CliError(
      "UNAUTHENTICATED",
      "Your Beachside Cloud session has expired or was signed out",
      signInHint,
    );

  const transient = transientCloudError(response.status);

  if (transient) throw transient;
  const body = await parseBody(response, Me);

  if (!response.ok || !body.success)
    throw new CliError(
      response.status >= 500 ? "UNAVAILABLE" : "INTERNAL",
      `Beachside Cloud answered ${response.status} to /api/me`,
    );

  return body.data;
}
