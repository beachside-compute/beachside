import {
  StateClient,
  describeRetry,
  isBeachsideCloudEnvEnabled,
  type GitHubOidcTokenProvider,
} from "beachside/reporting";
import {
  readToken,
  reportingOff,
  resolveCloudAuth,
  signInHint,
  type ResolvedCloudAuth,
} from "./cloud-auth";
import { cloudOrigin, cloudUrl, userAgent } from "./cloud-http";
import type { CloudConfig } from "./config";
import { CliError, registerSecret } from "./output";
import type { Session } from "./session";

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
    if (
      cause instanceof CliError &&
      cause.code === "USAGE" &&
      !session.ctx.env.BEACHSIDE_ORG &&
      !isBeachsideCloudEnvEnabled(session.ctx.env)
    )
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
