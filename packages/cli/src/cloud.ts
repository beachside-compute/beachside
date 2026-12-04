import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod } from "node:fs/promises";
import { hostname } from "node:os";
import {
  CloudSandboxId,
  DEFAULT_CLOUD_URL,
  StateClient,
  StateClientError,
  describeRetry,
  type FleetSandbox,
} from "beachside/reporting";
import { z } from "zod";
import manifest from "../package.json" with { type: "json" };
import { CloudConfig, resolveEnvReferences, stateDir } from "./config";
import { cloudError } from "./cloud-store";
import type { Flags } from "./commands";
import { noKeychain, storeFlag } from "./init";
import { CliError, redact, registerSecret, usage } from "./output";
import { renderRows, updateConfig } from "./profiles";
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
  | { kind: "ready"; url: string; orgId: string; config: CloudConfig }
  | { kind: "signed_out" }
  | { kind: "no_org"; url: string }
  | { kind: "origin_mismatch"; signedInUrl: string; requestedUrl: string };

/** Lightweight local check for whether Cloud sign-in and an active org are configured. */
export async function configuredCloudBroker(session: Session): Promise<CloudBrokerState> {
  const config = await cloudConfig(session);

  if (!config) return { kind: "signed_out" };
  const requestedUrl = cloudUrl(session.ctx.env);
  const signedInUrl = cloudOrigin(config.url, "cloud.url");

  if (signedInUrl !== requestedUrl) return { kind: "origin_mismatch", signedInUrl, requestedUrl };

  if (!config.org) return { kind: "no_org", url: signedInUrl };

  return { kind: "ready", url: signedInUrl, orgId: config.org, config };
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
  const { url, token, config } = await signedIn(
    session,
    options.detached ? options.signal : undefined,
  );

  if (!config.org)
    throw new CliError(
      "UNAUTHENTICATED",
      "No active Beachside Cloud org",
      "pick one with `beachside org use <slug>`",
    );

  const response = await call(
    session,
    url,
    `/api/orgs/${encodeURIComponent(config.org)}/broker/token`,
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

  try {
    const token = await readToken(session, state.config);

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

/** Legacy reporting opt-out (`cloud.reporting: false` or `BEACHSIDE_CLOUD_REPORTING=0`). */
function reportingOff(env: Session["ctx"]["env"], config?: CloudConfig): boolean {
  const setting = env.BEACHSIDE_CLOUD_REPORTING?.trim().toLowerCase();

  return config?.reporting === false || ["0", "false", "off", "no", "n"].includes(setting ?? "");
}

/**
 * Beachside Cloud StateClient for this invocation when signed in with an active org matching
 * `BEACHSIDE_CLOUD_URL` and not opted out via legacy reporting settings, else null.
 */
export async function cloudStateClient(session: Session): Promise<StateClient | null> {
  const config = await cloudConfig(session);
  const org = config?.org;

  if (!config || !org || reportingOff(session.ctx.env, config)) return null;
  let url: string;

  try {
    url = cloudUrl(session.ctx.env);

    if (cloudOrigin(config.url, "cloud.url") !== url) return null;
  } catch {
    // `beachside login` and `whoami` explain a bad address; other commands fall back to local state.
    return null;
  }

  return makeStateClient(session, url, org, config);
}

/**
 * Requires a Beachside Cloud StateClient (used when `"state": { "kind": "cloud" }` is explicitly
 * configured in beachside.json).
 */
export async function requireCloudStateClient(session: Session): Promise<StateClient> {
  const { url, config } = await signedIn(session);

  if (!config.org)
    throw new CliError(
      "USAGE",
      "No current Beachside Cloud org",
      "pick one with `beachside org use <slug>`",
    );

  return makeStateClient(session, url, config.org, config);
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
