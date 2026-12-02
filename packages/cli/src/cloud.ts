import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod } from "node:fs/promises";
import { hostname } from "node:os";
import { SandboxReporter, StateClient } from "beachside/reporting";
import { z } from "zod";
import manifest from "../package.json" with { type: "json" };
import { CloudConfig, resolveEnvReferences } from "./config";
import type { Flags } from "./commands";
import { noKeychain, storeFlag } from "./init";
import { CliError, redact, registerSecret, usage } from "./output";
import { renderRows, updateConfig } from "./profiles";
import {
  keychainAvailable,
  keychainReference,
  ownKeychainReference,
  removeFromKeychain,
  storeInKeychain,
} from "./secrets";
import type { Session } from "./session";

export const DEFAULT_CLOUD_URL = "https://cloud.beachsidecompute.com";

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
  init: { method?: string; token?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<Response> {
  const headers = {
    "user-agent": userAgent,
    accept: "application/json",
    ...(init.token && { authorization: `Bearer ${init.token}` }),
    ...(init.body !== undefined && { "content-type": "application/json" }),
  };

  const signals = [session.ctx.signal];

  if (init.timeoutMs) signals.push(AbortSignal.timeout(init.timeoutMs));

  try {
    return await fetch(new URL(path, origin), {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.any(signals),
      redirect: "error",
    });
  } catch (cause) {
    if (session.ctx.signal.aborted) throw new CliError("INTERRUPTED", "Interrupted");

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

/** The stored session token, read from its reference if it is one; never printed. */
async function readToken(session: Session, config: CloudConfig): Promise<string> {
  const resolved = z
    .string()
    .parse(resolveEnvReferences(config.token, session.ctx.env, "cloud.token"));

  const token = await session.secret(resolved, "cloud.token");

  registerSecret(token);

  return token;
}

type SignedIn = { url: string; token: string; config: CloudConfig };

/** The stored sign-in, its token read; refuses when the address in use is not the one it is for. */
async function signedIn(session: Session): Promise<SignedIn> {
  const { value } = await session.config();
  const config = value.cloud;
  const url = cloudUrl(session.ctx.env);

  if (!config)
    throw new CliError("UNAUTHENTICATED", "Not signed in to Beachside Cloud", signInHint);

  if (cloudOrigin(config.url, "cloud.url") !== url)
    throw new CliError(
      "UNAUTHENTICATED",
      `Signed in to ${config.url}, not ${url}`,
      `${signInHint} to sign in to ${url}, or unset BEACHSIDE_CLOUD_URL`,
    );

  return { url, token: await readToken(session, config), config };
}

/** Whether `BEACHSIDE_CLOUD_REPORTING` or `cloud.reporting` turns fleet reporting off. */
function reportingOff(env: Session["ctx"]["env"], config: CloudConfig): boolean {
  const setting = env.BEACHSIDE_CLOUD_REPORTING?.trim().toLowerCase();

  return config.reporting === false || ["0", "false", "off", "no", "n"].includes(setting ?? "");
}

/**
 * Reports this CLI's sandboxes to the current org's fleet, when signed in with an org chosen and
 * reporting not turned off. Reports go only to the address that issued the session.
 */
export async function cloudReporter(session: Session): Promise<SandboxReporter | null> {
  const config = (await session.config()).value.cloud;

  if (!config?.org || reportingOff(session.ctx.env, config)) return null;
  let url: string;

  try {
    url = cloudUrl(session.ctx.env);

    if (cloudOrigin(config.url, "cloud.url") !== url) return null;
  } catch {
    // `beachside login` and `whoami` explain a bad address; other commands go on without reporting.
    return null;
  }

  const client = new StateClient({
    url,
    org: config.org,
    token: () => readToken(session, config),
    userAgent,
  });

  let warned = false;

  // One note per command: an expired session or a refused report is worth fixing. An unreachable
  // cloud is not, so an offline laptop stays quiet.
  return new SandboxReporter(client, (error) => {
    if (warned || error.code === "UNAVAILABLE" || error.code === "CONFLICT") return;
    warned = true;
    session.ctx.out.note(
      error.code === "UNAUTHENTICATED"
        ? "warning: sandboxes are not reaching your Beachside Cloud fleet: the session has expired; run `beachside login`"
        : `warning: Beachside Cloud did not take this sandbox's fleet report (${error.message}); \`beachside whoami\` shows the org it goes to`,
    );
  });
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

  out.success(
    {
      state: "signed_in",
      url,
      user: { id: me.user.id, email: me.user.email, name: me.user.name },
      org: orgData(org),
      store,
      config: loaded.path,
    },
    [
      `signed in to ${url} as ${me.user.email}`,
      ...(org ? [`current org: ${org.name} (${org.slug}), ${org.role}`] : []),
      store === "keychain"
        ? "the session is in the OS keychain"
        : `the session is in ${loaded.path} (readable only by you)`,
    ].join("\n"),
  );

  return 0;
}

export async function logoutCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals.length) throw usage("logout takes no arguments");
  const loaded = await session.config();
  const config = loaded.value.cloud;

  if (!config) {
    session.ctx.out.success({ signedOut: false }, "not signed in to Beachside Cloud");

    return 0;
  }

  const { revoked, keychainItemLeft } = await forget(session, config);

  await updateConfig(loaded.path, (raw) => {
    if (raw.cloud === undefined) return null;
    const { cloud: _removed, ...rest } = raw;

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
