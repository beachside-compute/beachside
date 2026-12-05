import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod } from "node:fs/promises";
import { hostname } from "node:os";
import {
  CloudSandboxId,
  DEFAULT_CLOUD_URL,
  StateClient,
  StateClientError,
  createGitHubOidcTokenProvider,
  describeRetry,
  isGitHubActionsOidcAvailable,
  isGitHubOidcNotTrustedError,
  type FleetSandbox,
  type GitHubOidcTokenProvider,
} from "beachside/reporting";
import { z } from "zod";
import manifest from "../package.json" with { type: "json" };
import { CloudConfig, resolveEnvReferences, stateDir } from "./config";
import { cloudError } from "./cloud-store";
import type { Flags } from "./commands";
import { noKeychain, storeFlag } from "./init";
import { CliError, redact, registerSecret, usage } from "./output";
import { renderRows, updateConfig } from "./profiles";
import { clearOrgConfigCache } from "./org-config";
import { clearRecordCache } from "./record-cache";
import {
  keychainAvailable,
  keychainReference,
  ownKeychainReference,
  removeFromKeychain,
  storeInKeychain,
} from "./secrets";
import type { Session } from "./session";
import { checkName, FsStateStore } from "./store";

export { DEFAULT_CLOUD_URL };

export const orgActions = ["ls", "use"] as const;

const clientId = "beachside-cli";

const userAgent = `beachside-cli/${manifest.version} (${process.platform} ${process.arch}; ${hostname()})`;

const Role = z.enum(["owner", "developer", "viewer"]);

const Org = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  personal: z.boolean(),
  role: Role,
  previousSlugs: z.array(z.string()).default([]),
});

type Org = z.infer<typeof Org>;

const Me = z.object({
  user: z.object({ id: z.string(), email: z.string(), name: z.string() }),
  orgs: z.array(Org),
});

type Me = z.infer<typeof Me>;

const DeviceCode = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string(),
  verification_uri_complete: z.string().optional(),
  expires_in: z.number().positive(),
  interval: z.number().positive().default(5),
});

const DeviceToken = z.object({ access_token: z.string().min(1) });

const DeviceError = z.object({ error: z.string() });

const signInHint = "run `beachside login`";

/** The cloud address: BEACHSIDE_CLOUD_URL for local development and staging, else the default. */
export function cloudUrl(env: Session["ctx"]["env"]): string {
  return cloudOrigin(env.BEACHSIDE_CLOUD_URL || DEFAULT_CLOUD_URL, "BEACHSIDE_CLOUD_URL");
}

function cloudOrigin(value: string, where: string): string {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw usage(`${where} is not a URL: ${value}`);
  }

  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw usage(`${where} must use https (http is allowed only for localhost): ${value}`);

  return url.origin;
}

/** A call to the cloud. The token goes only to the address that issued it. */
async function call(
  session: Session,
  origin: string,
  path: string,
  init: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Ignore `session.ctx.signal` so post-interrupt cleanup can finish within a bounded timeout. */
    detached?: boolean;
  } = {},
): Promise<Response> {
  const headers = {
    "user-agent": userAgent,
    accept: "application/json",
    ...(init.token && { authorization: `Bearer ${init.token}` }),
    ...(init.body !== undefined && { "content-type": "application/json" }),
    ...init.headers,
  };

  const signals: AbortSignal[] = init.detached ? [] : [session.ctx.signal];

  if (init.signal) signals.push(init.signal);

  if (init.timeoutMs) signals.push(AbortSignal.timeout(init.timeoutMs));

  try {
    return await fetch(new URL(path, origin), {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: signals.length ? AbortSignal.any(signals) : undefined,
      redirect: "error",
    });
  } catch (cause) {
    if (!init.detached && session.ctx.signal.aborted)
      throw new CliError("INTERRUPTED", "Interrupted");

    throw new CliError(
      "UNAVAILABLE",
      `Cannot reach Beachside Cloud at ${origin}: ${cause instanceof Error ? cause.message : String(cause)}`,
      "check the network and try again",
    );
  }
}

/** The response body checked against `schema`; a body that is not JSON fails the check. */
async function parseBody<T>(response: Response, schema: z.ZodType<T>) {
  return schema.safeParse(await response.json().catch(() => undefined));
}

const tokenOrgs = new WeakMap<Session, Promise<string>>();

type OidcSessionState = {
  url: string;
  org?: string;
  provider: GitHubOidcTokenProvider;
  notTrusted?: boolean;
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

function githubOidcError(cause: unknown, url: string, org?: string): CliError {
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

type ResolvedCloudAuth =
  | { kind: "config"; url: string; org?: string; config: CloudConfig }
  | {
      kind: "github_oidc";
      url: string;
      org: string;
      orgSlug: string;
      provider: GitHubOidcTokenProvider;
    };

async function resolveCloudAuth(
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
  const explicit = Boolean(options.explicit || org);

  if (!isGitHubActionsOidcAvailable(env)) {
    if (org)
      throw new CliError(
        "UNAUTHENTICATED",
        `BEACHSIDE_ORG (${org}) is set, but no Beachside Cloud credentials or GitHub Actions OIDC variables are available`,
        "set BEACHSIDE_TOKEN, run `beachside login`, or add `permissions: { id-token: write }` in GitHub Actions",
      );

    return null;
  }

  if (env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) registerSecret(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
  const url = cloudUrl(env);

  // Never implicitly send GitHub OIDC tokens to custom/non-default hosts without explicit opt-in.
  if (!explicit && url !== new URL(DEFAULT_CLOUD_URL).origin) return null;

  const entry = oidcSession(session, url, org);

  if (entry.notTrusted && !explicit) return null;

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
    if (!explicit && isGitHubOidcNotTrustedError(cause)) {
      entry.notTrusted = true;

      return null;
    }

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

/** The org an org API token belongs to, asked once per invocation. */
async function tokenOrg(session: Session, url: string, token: string): Promise<string> {
  const client = new StateClient({
    url,
    token: () => token,
    userAgent,
    signal: session.ctx.signal,
  });

  try {
    return (await client.tokenInfo()).org.id;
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

  return { url, token: "env:BEACHSIDE_TOKEN", org: await org };
}

/** The stored session token, read from its reference if it is one; never printed. */
async function readToken(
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
async function signedIn(session: Session, signal?: AbortSignal): Promise<SignedIn> {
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

/** Authenticated HTTP call to Beachside Cloud under the active org. */
export async function callCloud(
  session: Session,
  origin: string,
  path: string,
  init: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
    /** Ignore `session.ctx.signal` so cleanup after Ctrl-C can still finish. */
    detached?: boolean;
  } = {},
): Promise<Response> {
  return call(session, origin, path, init);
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

  const response = await call(session, url, `/api/orgs/${encodeURIComponent(orgId)}/broker/token`, {
    method: "POST",
    token,
    signal: options.signal,
    detached: options.detached,
    timeoutMs: 15_000,
  });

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
      call(session, state.url, "/api/me", { token, timeoutMs: 3_000 }),
      call(session, state.url, `/api/orgs/${encodeURIComponent(state.orgId)}/broker`, {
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

function makeStateClient(session: Session, url: string, org: string, config: CloudConfig) {
  const { out, signal } = session.ctx;

  return new StateClient({
    url,
    org,
    token: () => readToken(session, config),
    userAgent,
    signal,
    onRetry: (event) =>
      out.event(
        "cloud_retry",
        { attempt: event.attempt, attempts: event.attempts, cause: event.cause.code },
        describeRetry(event),
      ),
  });
}

function makeOidcStateClient(
  session: Session,
  url: string,
  org: string,
  provider: GitHubOidcTokenProvider,
) {
  const { out, signal } = session.ctx;

  return new StateClient({
    url,
    org,
    token: async (callSignal) => {
      const token = await provider.token(callSignal);
      registerSecret(token);

      return token;
    },
    cacheToken: false,
    userAgent,
    signal,
    onRetry: (event) =>
      out.event(
        "cloud_retry",
        { attempt: event.attempt, attempts: event.attempts, cause: event.cause.code },
        describeRetry(event),
      ),
  });
}

/** Legacy reporting opt-out (`cloud.reporting: false` or `BEACHSIDE_CLOUD_REPORTING=0`). */
function reportingOff(env: Session["ctx"]["env"], config?: CloudConfig): boolean {
  const setting = env.BEACHSIDE_CLOUD_REPORTING?.trim().toLowerCase();

  return config?.reporting === false || ["0", "false", "off", "no", "n"].includes(setting ?? "");
}

/**
 * Beachside Cloud StateClient for this invocation when signed in (session, `BEACHSIDE_TOKEN`,
 * or a trusted GitHub Actions OIDC workflow) with an active org matching `BEACHSIDE_CLOUD_URL`
 * and not opted out via legacy reporting settings, else null.
 */
export async function cloudStateClient(session: Session): Promise<StateClient | null> {
  const { env } = session.ctx;

  if (reportingOff(env)) return null;

  const stored = (await session.config()).value.cloud;

  if (!env.BEACHSIDE_TOKEN?.trim() && stored?.reporting === false) return null;

  let auth: ResolvedCloudAuth | null;

  try {
    auth = await resolveCloudAuth(session, { explicit: false });
  } catch (cause) {
    // Only swallow invalid BEACHSIDE_CLOUD_URL in implicit static mode; surface real OIDC/token errors.
    if (cause instanceof CliError && cause.code === "USAGE" && !session.ctx.env.BEACHSIDE_ORG)
      return null;

    throw cause;
  }

  if (!auth) return null;

  if (auth.kind === "github_oidc")
    return makeOidcStateClient(session, auth.url, auth.org, auth.provider);

  const org = auth.config.org;

  if (!org) return null;
  let url: string;

  try {
    url = cloudUrl(session.ctx.env);

    if (cloudOrigin(auth.config.url, "cloud.url") !== url) return null;
  } catch {
    // `beachside login` and `whoami` explain a bad address; other commands fall back to local state.
    return null;
  }

  return makeStateClient(session, url, org, auth.config);
}

/**
 * Requires a Beachside Cloud StateClient (used when `"state": { "kind": "cloud" }` is explicitly
 * configured in beachside.json).
 */
export async function requireCloudStateClient(session: Session): Promise<StateClient> {
  const auth = await resolveCloudAuth(session, { explicit: true });

  if (!auth) throw new CliError("UNAUTHENTICATED", "Not signed in to Beachside Cloud", signInHint);

  if (auth.kind === "github_oidc")
    return makeOidcStateClient(session, auth.url, auth.org, auth.provider);

  const url = cloudUrl(session.ctx.env);

  if (cloudOrigin(auth.config.url, "cloud.url") !== url)
    throw new CliError(
      "UNAUTHENTICATED",
      `Signed in to ${auth.config.url}, not ${url}`,
      `${signInHint} to sign in to ${url}, or unset BEACHSIDE_CLOUD_URL`,
    );

  if (!auth.config.org)
    throw new CliError(
      "USAGE",
      "No current Beachside Cloud org",
      "pick one with `beachside org use <slug>`",
    );

  return makeStateClient(session, url, auth.config.org, auth.config);
}

async function localRecordsCount(dir: string) {
  const local = new FsStateStore(dir);

  const counts = await Promise.all(
    (["sandbox", "image", "snapshot"] as const).map(async (kind) => {
      try {
        let count = 0;
        let cursor: string | undefined;

        do {
          const page = await local.list(kind, cursor);
          count += page.names.length;
          cursor = page.cursor;
        } while (cursor);

        return count;
      } catch {
        return 0;
      }
    }),
  );

  const sandboxes = counts[0] ?? 0;
  const images = counts[1] ?? 0;
  const snapshots = counts[2] ?? 0;

  return { sandboxes, images, snapshots, total: sandboxes + images + snapshots };
}

function describeLocalRecords(counts: {
  sandboxes: number;
  images: number;
  snapshots: number;
}): string {
  const parts: string[] = [];

  if (counts.sandboxes)
    parts.push(`${counts.sandboxes} sandbox${counts.sandboxes === 1 ? "" : "es"}`);

  if (counts.images) parts.push(`${counts.images} image${counts.images === 1 ? "" : "s"}`);

  if (counts.snapshots)
    parts.push(`${counts.snapshots} snapshot${counts.snapshots === 1 ? "" : "s"}`);

  return parts.join(", ");
}

async function fetchMe(session: Session, url: string, token: string): Promise<Me> {
  const response = await call(session, url, "/api/me", { token });

  if (response.status === 401)
    throw new CliError(
      "UNAUTHENTICATED",
      "Your Beachside Cloud session has expired or was signed out",
      signInHint,
    );

  const body = await parseBody(response, Me);

  if (!response.ok || !body.success)
    throw new CliError(
      response.status >= 500 ? "UNAVAILABLE" : "INTERNAL",
      `Beachside Cloud answered ${response.status} to /api/me`,
    );

  return body.data;
}

/** The org commands act in: the chosen one while still a member, else the personal org. */
function currentOrg(me: Me, chosen: string | undefined): Org | null {
  return (
    me.orgs.find((org) => org.id === chosen) ??
    me.orgs.find((org) => org.personal) ??
    me.orgs[0] ??
    null
  );
}

function orgData(org: Org | null) {
  return org && { id: org.id, slug: org.slug, name: org.name, role: org.role };
}

function formatCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/** Whether a browser on this machine can show the page: not over SSH, and with a display. */
function canOpenBrowser(session: Session): boolean {
  const { env, terminal } = session.ctx;

  if (!terminal || env.SSH_CONNECTION || env.SSH_TTY || env.CI) return false;

  if (process.platform === "darwin" || process.platform === "win32") return true;

  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];

  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // The address is printed either way.
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done, fail) => {
    const interrupted = () => {
      clearTimeout(timer);
      fail(new CliError("INTERRUPTED", "Interrupted; not signed in"));
    };

    const timer = setTimeout(() => {
      signal.removeEventListener("abort", interrupted);
      done();
    }, ms);

    if (signal.aborted) interrupted();
    else signal.addEventListener("abort", interrupted, { once: true });
  });
}

const maxPollInterval = 60_000;

async function waitForApproval(
  session: Session,
  url: string,
  code: z.infer<typeof DeviceCode>,
): Promise<string> {
  const deadline = Date.now() + code.expires_in * 1000;
  let interval = Math.min(code.interval * 1000, maxPollInterval);

  for (;;) {
    await sleep(Math.max(0, Math.min(interval, deadline - Date.now())), session.ctx.signal);

    const response = await call(session, url, "/api/auth/device/token", {
      method: "POST",
      body: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: code.device_code,
        client_id: clientId,
      },
    });

    const body = await parseBody(response, z.union([DeviceToken, DeviceError]));

    if (response.ok && body.success && "access_token" in body.data) return body.data.access_token;

    const error = body.success && "error" in body.data ? body.data.error : undefined;

    if (error === "authorization_pending" && Date.now() < deadline) continue;

    if ((error === "slow_down" || response.status === 429) && Date.now() < deadline) {
      interval = Math.min(interval + 5000, maxPollInterval);
      continue;
    }

    if (error === "access_denied")
      throw new CliError("FORBIDDEN", "The sign-in was denied in the browser", signInHint);

    if (
      error === "expired_token" ||
      error === "authorization_pending" ||
      error === "slow_down" ||
      response.status === 429
    )
      throw new CliError(
        "UNAUTHENTICATED",
        "The code expired before it was approved",
        `${signInHint} for a new code`,
      );

    throw new CliError(
      "UNAUTHENTICATED",
      `Beachside Cloud refused the sign-in (${error ?? response.status})`,
      `${signInHint} again`,
    );
  }
}

/** Store the token the way `init` stores provider keys: beachside.json by default, or the keychain. */
async function saveSignIn(
  session: Session,
  store: "config" | "keychain",
  url: string,
  token: string,
  org: Org | null,
): Promise<{ previous?: CloudConfig }> {
  const loaded = await session.config();
  let saved = token;

  if (store === "keychain") {
    saved = keychainReference("cloud", "token", randomBytes(4).toString("hex"));
    await storeInKeychain(saved, token, session.ctx.env, session.ctx.signal);
  }

  let previous: CloudConfig | undefined;

  try {
    // An existing file is made private before the token goes in; a new one is created 0600.
    if (store === "config" && loaded.exists) await chmod(loaded.path, 0o600);

    await updateConfig(loaded.path, (raw) => {
      previous = CloudConfig.safeParse(raw.cloud).data;

      return {
        ...raw,
        cloud: {
          url,
          token: saved,
          ...(org && { org: org.id }),
          ...(previous?.reporting !== undefined && { reporting: previous.reporting }),
        },
      };
    });
  } catch (cause) {
    if (store === "keychain") await removeFromKeychain(saved, session.ctx.env, session.ctx.signal);

    throw cause;
  }

  return { previous };
}

type Forgotten = { revoked: boolean; keychainItemLeft: string | null };

/** Best effort: end a session at the address that issued it, and remove a keychain item `login` made. */
async function forget(session: Session, config: CloudConfig): Promise<Forgotten> {
  let revoked = false;

  try {
    const token = await readToken(session, config);

    const response = await call(
      session,
      cloudOrigin(config.url, "cloud.url"),
      "/api/auth/sign-out",
      {
        method: "POST",
        token,
        body: {},
        timeoutMs: 10_000,
      },
    );

    // An expired or revoked session is already gone.
    revoked = response.ok || response.status === 401;
  } catch (cause) {
    if (session.ctx.signal.aborted) throw cause;
  }

  const removed =
    !ownKeychainReference(config.token) ||
    (await removeFromKeychain(config.token, session.ctx.env, session.ctx.signal));

  return { revoked, keychainItemLeft: removed ? null : config.token };
}

export async function loginCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals.length) throw usage("login takes no arguments");
  const store = storeFlag(flags) ?? "config";
  const url = cloudUrl(session.ctx.env);
  const { out } = session.ctx;

  // Checked before the code is approved, so a missing keychain never strands a new session.
  if (store === "keychain" && !(await keychainAvailable(session.ctx.env))) throw noKeychain();

  const started = await call(session, url, "/api/auth/device/code", {
    method: "POST",
    body: { client_id: clientId },
  });

  const parsed = await parseBody(started, DeviceCode);

  if (!started.ok || !parsed.success)
    throw new CliError(
      started.status === 429 ? "RATE_LIMIT" : "UNAVAILABLE",
      started.status === 429
        ? "Too many sign-ins started from this address"
        : `Beachside Cloud at ${url} did not start a sign-in (${started.status})`,
      started.status === 429 ? "wait a minute and try again" : undefined,
      undefined,
      "rejected",
      undefined,
      started.status === 429,
    );

  const code = parsed.data;

  // The device code redeems the sign-in; the user code is meant to be shown.
  registerSecret(code.device_code);
  const page = code.verification_uri_complete ?? code.verification_uri;
  const opened = !flags.bool("no-browser") && canOpenBrowser(session);

  if (out.json)
    session.ctx.out.streams.stdout(
      redact(
        `${JSON.stringify({
          ok: true,
          data: {
            state: "pending",
            verificationUri: code.verification_uri,
            verificationUriComplete: page,
            userCode: formatCode(code.user_code),
            expiresIn: code.expires_in,
          },
        })}\n`,
      ),
    );
  else
    out.note(
      [
        `To sign in, open ${code.verification_uri} on any device and enter the code ${formatCode(code.user_code)}`,
        `or open ${page}`,
        `The code expires in ${Math.round(code.expires_in / 60)} minutes. Waiting for approval…`,
      ].join("\n"),
    );

  if (opened) openBrowser(page);

  const token = await waitForApproval(session, url, code);

  registerSecret(token);
  let me: Me;
  let org: Org | null;
  let previous: CloudConfig | undefined;
  const loaded = await session.config();

  try {
    me = await fetchMe(session, url, token);
    const kept = loaded.value.cloud?.url === url ? loaded.value.cloud.org : undefined;

    org = currentOrg(me, kept);
    ({ previous } = await saveSignIn(session, store, url, token, org));
  } catch (cause) {
    // The new session was never saved, so it is ended rather than left live.
    await forget(session, { url, token });

    throw cause;
  }

  // Signing in again replaces the earlier sign-in; its session ends where it was issued.
  if (previous) await forget(session, previous);

  let localNotice: {
    dir: string;
    sandboxes: number;
    images: number;
    snapshots: number;
  } | null = null;

  const forcedLocal =
    Boolean(session.ctx.flags.stateDir || session.ctx.env.BEACHSIDE_STATE_DIR) ||
    loaded.value.state?.kind === "fs" ||
    (loaded.value.state?.kind !== "cloud" && reportingOff(session.ctx.env, previous));

  if (org && !forcedLocal) {
    const localDir = stateDir(undefined, loaded, session.ctx.env, session.ctx.cwd);
    const local = await localRecordsCount(localDir);

    if (local.total > 0)
      localNotice = {
        dir: localDir,
        sandboxes: local.sandboxes,
        images: local.images,
        snapshots: local.snapshots,
      };
  }

  const localBrokers = Object.keys(loaded.value.brokers ?? {});
  const hasLocalCloud = Boolean(loaded.value.brokers?.cloud);

  const keptDefault =
    loaded.value.defaultBroker && (loaded.value.defaultBroker !== "cloud" || hasLocalCloud)
      ? loaded.value.defaultBroker
      : !loaded.value.defaultBroker && localBrokers.length === 1
        ? localBrokers[0]
        : undefined;

  const brokerNote =
    org && keptDefault
      ? keptDefault === "cloud"
        ? `Keeping your existing self-hosted broker (cloud). Remove it with \`beachside broker rm cloud\` to use ${org.slug}'s hosted broker.`
        : `Keeping your default broker (${keptDefault}). Run \`beachside broker use cloud\` to use ${org.slug}'s hosted broker.`
      : org && !loaded.value.defaultBroker && localBrokers.length > 1
        ? `Keeping your configured brokers (${localBrokers.join(", ")}). Run \`beachside broker use cloud\` to use ${org.slug}'s hosted broker.`
        : undefined;

  out.success(
    {
      state: "signed_in",
      url,
      user: { id: me.user.id, email: me.user.email, name: me.user.name },
      org: orgData(org),
      store,
      config: loaded.path,
      ...(localNotice && { localRecords: localNotice }),
    },
    [
      `signed in to ${url} as ${me.user.email}`,
      ...(org ? [`current org: ${org.name} (${org.slug}), ${org.role}`] : []),
      store === "keychain"
        ? "the session is in the OS keychain"
        : `the session is in ${loaded.path} (readable only by you)`,
      ...(localNotice
        ? [
            `note: found ${describeLocalRecords(localNotice)} in local state (${localNotice.dir}); Beachside Cloud is now the active state store. Access local records with --state-dir ${localNotice.dir} or "state": { "kind": "fs" } in ${loaded.path}`,
          ]
        : []),
      ...(brokerNote ? [brokerNote] : []),
    ].join("\n"),
  );

  return 0;
}

export async function logoutCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals.length) throw usage("logout takes no arguments");
  const loaded = await session.config();
  const config = loaded.value.cloud;

  if (!config) {
    if (loaded.exists && loaded.value.defaultBroker === "cloud" && !loaded.value.brokers?.cloud) {
      await updateConfig(loaded.path, (raw) => {
        const localBrokers = z.record(z.string(), z.json()).safeParse(raw.brokers);

        const hasLocalCloud = Boolean(
          localBrokers.success && localBrokers.data.cloud !== undefined,
        );

        if (raw.defaultBroker !== "cloud" || hasLocalCloud) return null;
        const { defaultBroker: _defaultBroker, ...cleaned } = raw;

        return cleaned;
      });
    }

    session.ctx.out.success({ signedOut: false }, "not signed in to Beachside Cloud");

    return 0;
  }

  const { revoked, keychainItemLeft } = await forget(session, config);
  await clearRecordCache(session.ctx.env);
  await clearOrgConfigCache(session.ctx.env);

  await updateConfig(loaded.path, (raw) => {
    const localBrokers = z.record(z.string(), z.json()).safeParse(raw.brokers);
    const hasLocalCloud = Boolean(localBrokers.success && localBrokers.data.cloud !== undefined);
    const clearCloudDefault = raw.defaultBroker === "cloud" && !hasLocalCloud;

    if (raw.cloud === undefined && !clearCloudDefault) return null;
    const { cloud: _removed, ...rest } = raw;

    if (clearCloudDefault) {
      const { defaultBroker: _defaultBroker, ...cleaned } = rest;

      return cleaned;
    }

    return rest;
  });

  session.ctx.out.success(
    { signedOut: true, url: config.url, revoked, keychainItemLeft },
    [
      revoked
        ? `signed out of ${config.url}`
        : `signed out on this machine; ${config.url} could not be reached, so the session may still exist there until it expires`,
      ...(keychainItemLeft
        ? [
            `note: the keychain item ${keychainItemLeft} could not be removed; delete it in your keychain`,
          ]
        : []),
    ].join("\n"),
  );

  return 0;
}

export async function whoamiCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals.length) throw usage("whoami takes no arguments");
  const { url, token, config } = await signedIn(session);
  const me = await fetchMe(session, url, token);
  const org = currentOrg(me, config.org);

  session.ctx.out.success(
    {
      url,
      user: { id: me.user.id, email: me.user.email, name: me.user.name },
      org: orgData(org),
    },
    [
      `${me.user.email}${me.user.name ? ` (${me.user.name})` : ""} on ${url}`,
      org ? `org: ${org.name} (${org.slug}), ${org.role}` : "org: none",
    ].join("\n"),
  );

  return 0;
}

export async function orgCommand(session: Session, flags: Flags): Promise<number> {
  const [action, ...args] = flags.positionals;

  if (action === "ls") {
    if (args.length) throw usage("org ls takes no arguments");
    const { url, token, config } = await signedIn(session);
    const me = await fetchMe(session, url, token);
    const current = currentOrg(me, config.org);

    const orgs = me.orgs.map((org) => ({
      ...orgData(org),
      personal: org.personal,
      current: org.id === current?.id,
    }));

    session.ctx.out.success(
      { orgs },
      renderRows([
        ["SLUG", "NAME", "ROLE", ""],
        ...me.orgs.map((org) => [
          org.slug,
          org.name,
          org.role,
          org.id === current?.id ? "current" : "",
        ]),
      ]),
    );

    return 0;
  }

  if (action === "use") {
    if (args.length !== 1) throw usage("org use takes one org slug");
    const slug = args[0]!;
    const { url, token } = await signedIn(session);
    const me = await fetchMe(session, url, token);

    const org =
      me.orgs.find((candidate) => candidate.slug === slug) ??
      me.orgs.find((candidate) => candidate.previousSlugs.includes(slug));

    if (!org)
      throw new CliError(
        "NOT_FOUND",
        `You are not a member of an org called ${slug}`,
        "`beachside org ls` lists your orgs",
      );

    const loaded = await session.config();

    await updateConfig(loaded.path, (raw) => {
      const cloud = CloudConfig.safeParse(raw.cloud);

      if (!cloud.success) throw new CliError("UNAUTHENTICATED", "Not signed in", signInHint);

      return cloud.data.org === org.id ? null : { ...raw, cloud: { ...cloud.data, org: org.id } };
    });

    session.ctx.out.success(
      { org: orgData(org) },
      `current org is now ${org.name} (${org.slug}), ${org.role}`,
    );

    return 0;
  }

  throw usage(
    action ? `Unknown org action ${action}` : "org needs an action",
    "use `beachside org ls` or `beachside org use <slug>`",
  );
}

function fleetRows(rows: FleetSandbox[]): string {
  return renderRows([
    ["ID", "OWNER", "STATUS", "LAST SEEN"],
    ...rows.map((row) => [row.id, row.user.name, row.status, row.lastSeenAt ?? "-"]),
  ]);
}

/** Archives a sandbox's record in the org's fleet; the sandbox at the provider is untouched. */
export async function archiveCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals.length !== 1) throw usage("archive takes one sandbox name or sbx_ id");
  const target = flags.positionals[0]!;
  const client = await requireCloudStateClient(session);
  let id = target;
  let name = target;

  try {
    if (!CloudSandboxId.safeParse(target).success) {
      name = checkName(target);
      const rows: FleetSandbox[] = [];
      let cursor: string | undefined;

      do {
        const page = await client.fleet({ name, ...(cursor && { cursor }) });
        rows.push(...page.sandboxes);
        cursor = page.nextCursor ?? undefined;
      } while (cursor && rows.length <= 1);

      if (!rows.length)
        throw new CliError(
          "NOT_FOUND",
          `No sandbox named ${name} in the Beachside Cloud fleet`,
          "archived rows are hidden; pass an sbx_ id from the dashboard",
        );

      if (rows.length > 1)
        throw new CliError(
          "CONFLICT",
          `${rows.length} sandboxes named ${name} in the Beachside Cloud fleet:\n${fleetRows(rows)}`,
          `run \`beachside archive <id>\` with one of these ids`,
        );

      id = rows[0]!.id;
    }

    const archived = await client.archive(id);
    await (await session.recordCache())?.forget(target);

    session.ctx.out.success(
      { id: archived.id, name: name === id ? null : name, archivedAt: archived.archivedAt },
      [
        `archived ${name === id ? id : `${name} (${id})`}`,
        `This removes ${name} from the Beachside Cloud fleet and does not touch the sandbox at the provider.`,
      ].join("\n"),
    );
  } catch (cause) {
    if (cause instanceof StateClientError && cause.code === "NOT_FOUND" && name === id)
      throw new CliError("NOT_FOUND", `No sandbox ${id} in the Beachside Cloud fleet`);
    throw cause instanceof StateClientError ? cloudError(cause, name) : cause;
  }

  return 0;
}
