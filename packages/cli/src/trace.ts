import { AsyncLocalStorage } from "node:async_hooks";
import { noteBuiltInRootSandboxId, runWithBuiltInRootSpan } from "beachside";
import {
  buildTraceEnv,
  cloudCause,
  generateTraceParent,
  resolveTraceEndpoints,
  restrictedNetworkWarning,
  StateClientError,
  type TraceEnv,
} from "beachside/reporting";
import { cloudStateClient } from "./cloud-state";
import type { LoadedConfig } from "./config";
import type { OrgConfigState } from "./org-config";
import { describeError, registerSecret, usage } from "./output";
import type { Session } from "./session";

type TraceFlagReader = { bool(name: string): boolean };

/**
 * Environment overrides that suppress OpenTelemetry trace export for a single command when
 * `--no-trace` is passed on a sandbox whose sandbox-wide env already carries OTLP variables.
 */
export function disableTraceEnv(existing: Record<string, string> | undefined) {
  return {
    OTEL_SDK_DISABLED: "true",
    OTEL_EXPORTER_OTLP_ENDPOINT: "",
    OTEL_EXPORTER_OTLP_HEADERS: "",
    TRACEPARENT: "",
    ...existing,
  };
}

/** Parse `--trace` / `--no-trace`; `undefined` when neither was passed. */
export function traceFlag(flags: TraceFlagReader): boolean | undefined {
  const on = flags.bool("trace");
  const off = flags.bool("no-trace");

  if (on && off) throw usage("Pass either --trace or --no-trace, not both");

  if (on) return true;

  if (off) return false;

  return undefined;
}

const TRACES_ON_VALUES = new Set(["1", "true", "on", "yes", "y"]);
const TRACES_OFF_VALUES = new Set(["0", "false", "off", "no", "n"]);

function envTraceSetting(env: Record<string, string | undefined>): boolean | undefined {
  const raw = env.BEACHSIDE_TRACES?.trim().toLowerCase();

  if (!raw) return undefined;

  if (TRACES_ON_VALUES.has(raw)) return true;

  if (TRACES_OFF_VALUES.has(raw)) return false;

  return undefined;
}

/**
 * Pure precedence resolver for hosted tracing:
 * CLI flag (`--trace` / `--no-trace`) > `BEACHSIDE_TRACES` env > profile `trace` > `beachside.json` `trace` > org Defaults `trace` (defaults to `true` when signed in) > false.
 */
export function resolveTraceSetting(input: {
  flag?: boolean;
  env?: Record<string, string | undefined>;
  profile?: { trace?: boolean } | null;
  config: LoadedConfig;
  org?: OrgConfigState;
}): boolean {
  if (input.flag !== undefined) return input.flag;

  const fromEnv = input.env ? envTraceSetting(input.env) : undefined;

  if (fromEnv !== undefined) return fromEnv;

  if (input.profile?.trace !== undefined) return input.profile.trace;

  if (input.config.value.trace !== undefined) return input.config.value.trace;

  if (input.org?.status === "loaded") return input.org.bundle.settings.body.trace !== false;

  return false;
}

/** Whether tracing was explicitly requested locally (flag, env, profile, or `beachside.json`). */
export async function isExplicitTrace(
  session: Session,
  flag: boolean | undefined,
  profile?: { trace?: boolean } | null,
): Promise<boolean> {
  if (flag === true) return true;

  if (flag === false) return false;

  const fromEnv = envTraceSetting(session.ctx.env);

  if (fromEnv !== undefined) return fromEnv;

  if (profile?.trace !== undefined) return profile.trace;

  const config = await session.config();

  return config.value.trace === true;
}

/**
 * Resolve whether tracing is enabled for this command, avoiding unnecessary org-config fetches
 * when a higher-precedence setting already decides the answer.
 */
export async function shouldTrace(
  session: Session,
  flag: boolean | undefined,
  profile?: { trace?: boolean } | null,
  options: { remoteOrgConfig?: boolean } = {},
): Promise<boolean> {
  if (flag !== undefined) return flag;

  const fromEnv = envTraceSetting(session.ctx.env);

  if (fromEnv !== undefined) return fromEnv;

  if (profile?.trace !== undefined) return profile.trace;

  const config = await session.config();

  if (config.value.trace !== undefined) return config.value.trace;

  if (options.remoteOrgConfig === false) return false;

  const org = await session.orgConfig();

  return resolveTraceSetting({ flag, env: session.ctx.env, profile, config, org });
}

/**
 * Mint a short-lived trace ingest token from Beachside Cloud and return the three OTLP environment
 * variables for the sandbox or command. The org token never enters the sandbox.
 *
 * On mint failure or missing cloud auth, prints a warning and returns `null` so the command still
 * runs untraced.
 */
export async function prepareTraceEnv(
  session: Session,
  options: { sandboxId?: string; ttlSeconds?: number; network?: string; explicit?: boolean } = {},
): Promise<TraceEnv | null> {
  const { out, signal } = session.ctx;
  const explicit = options.explicit ?? true;

  const endpoints = resolveTraceEndpoints({
    tracesUrl: session.ctx.env.BEACHSIDE_TRACES_URL,
    cloudUrl: session.ctx.env.BEACHSIDE_CLOUD_URL,
  });

  if (!endpoints) {
    if (explicit) {
      out.note(
        "warning: tracing skipped — set BEACHSIDE_TRACES_URL when using a custom BEACHSIDE_CLOUD_URL; running untraced",
      );
    }

    return null;
  }

  const networkWarning = restrictedNetworkWarning(options.network);

  if (networkWarning && explicit) out.note(`warning: ${networkWarning}`);

  let client;

  try {
    client = await cloudStateClient(session);
  } catch (cause) {
    if (explicit) {
      out.note(
        `warning: tracing skipped — could not authenticate with Beachside Cloud (${describeError(cause).message}); running untraced`,
      );
    }

    return null;
  }

  if (!client) {
    if (explicit) {
      out.note(
        "warning: tracing skipped — not signed in to Beachside Cloud (run `beachside login` or set BEACHSIDE_TOKEN); running untraced",
      );
    }

    return null;
  }

  try {
    const minted = await client.mintTraceToken(
      {
        ...(options.sandboxId && { sandboxId: options.sandboxId }),
        ...(options.ttlSeconds !== undefined && { ttlSeconds: options.ttlSeconds }),
      },
      { signal },
    );

    registerSecret(minted.token);

    const traceparent = generateTraceParent();

    return buildTraceEnv(minted.token, traceparent, endpoints.baseEndpoint);
  } catch (cause) {
    if (explicit) {
      const reason =
        cause instanceof StateClientError ? cloudCause(cause) : describeError(cause).message;

      out.note(
        `warning: tracing skipped — could not mint trace ingest token (${reason}); running untraced`,
      );
    }

    return null;
  }
}

const DEFAULT_TRACE_TOKEN_TTL_SECONDS = 3600;

const activePreparedTrace = new AsyncLocalStorage<{
  spanName: string;
  token: string;
  baseEndpoint: string;
  ttlSeconds: number;
  traceparent: string;
  sandboxId?: string;
}>();

/** Current guest `TraceEnv` for the active prepared trace (updated once a sandbox-scoped token is minted). */
export function activePreparedTraceEnv(): TraceEnv | null {
  const existing = activePreparedTrace.getStore();

  return existing
    ? buildTraceEnv(existing.token, existing.traceparent, existing.baseEndpoint)
    : null;
}

/**
 * Mint a short-lived trace ingest token and run `fn` inside a CLI root span recorded by the
 * built-in tracer so CLI/SDK operations, SDK phases, and guest spans share one joined trace.
 * When already inside an active `withPreparedTrace`, reuses the active token (unless the inner
 * call needs a sandbox-scoped token or a longer TTL) and nests a child span on the same trace
 * instead of minting a duplicate token.
 * Falls back to running `fn(null)` untraced with a warning when minting fails.
 */
export async function withPreparedTrace<T>(
  session: Session,
  spanName: string,
  options: { sandboxId?: string; ttlSeconds?: number; network?: string; explicit?: boolean },
  fn: (traceEnv: TraceEnv | null) => Promise<T>,
): Promise<T> {
  const existing = activePreparedTrace.getStore();
  const explicit = options.explicit ?? true;

  if (existing) {
    let token = existing.token;
    let baseEndpoint = existing.baseEndpoint;

    const needsSandboxScope = Boolean(
      options.sandboxId && existing.sandboxId !== options.sandboxId,
    );

    const needsLongerTtl =
      options.ttlSeconds !== undefined && options.ttlSeconds > existing.ttlSeconds;

    if (needsSandboxScope || needsLongerTtl) {
      const minted = await prepareTraceEnv(session, options);

      if (minted) {
        token = minted.OTEL_EXPORTER_OTLP_HEADERS.replace(/^Authorization=Bearer\s+/, "");
        baseEndpoint = minted.OTEL_EXPORTER_OTLP_ENDPOINT;
        existing.token = token;
        existing.baseEndpoint = baseEndpoint;

        if (options.sandboxId) existing.sandboxId = options.sandboxId;

        if (needsLongerTtl) existing.ttlSeconds = options.ttlSeconds!;
      }
    } else if (explicit) {
      const networkWarning = restrictedNetworkWarning(options.network);

      if (networkWarning) session.ctx.out.note(`warning: ${networkWarning}`);
    }

    if (existing.spanName === spanName) {
      if (options.sandboxId) noteBuiltInRootSandboxId(options.sandboxId);

      return fn(buildTraceEnv(token, existing.traceparent, baseEndpoint));
    }

    return runWithBuiltInRootSpan(
      {
        name: spanName,
        token,
        serviceName: "beachside-cli",
        ...(options.sandboxId && { sandboxId: options.sandboxId }),
      },
      (traceparent) => fn(buildTraceEnv(token, traceparent, baseEndpoint)),
    );
  }

  const prepared = await prepareTraceEnv(session, options);

  if (!prepared) return fn(null);

  const token = prepared.OTEL_EXPORTER_OTLP_HEADERS.replace(/^Authorization=Bearer\s+/, "");
  const baseEndpoint = prepared.OTEL_EXPORTER_OTLP_ENDPOINT;
  const url = `${baseEndpoint.replace(/\/+$/, "")}/v1/traces`;
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TRACE_TOKEN_TTL_SECONDS;

  return runWithBuiltInRootSpan(
    {
      name: spanName,
      token,
      url,
      serviceName: "beachside-cli",
      ...(options.sandboxId && { sandboxId: options.sandboxId }),
    },
    (traceparent) =>
      activePreparedTrace.run(
        {
          spanName,
          token,
          baseEndpoint,
          ttlSeconds,
          traceparent,
          ...(options.sandboxId && { sandboxId: options.sandboxId }),
        },
        () => fn(buildTraceEnv(token, traceparent, baseEndpoint)),
      ),
  );
}

/**
 * Wrap a sandbox-scoped CLI command in a single root trace when tracing is enabled for the
 * sandbox's profile/config/org. Runs `fn` directly when tracing is off or minting fails.
 */
export async function withSandboxTrace<T>(
  session: Session,
  spanName: string,
  record: { id?: string; cloudId?: string; profile: string; provider: string },
  fn: () => Promise<T>,
  options: { flag?: boolean; remoteOrgConfig?: boolean } = {},
): Promise<T> {
  const profile = await session
    .profileNamed(record.profile, record.provider)
    .catch(() => undefined);

  if (!(await shouldTrace(session, options.flag, profile, options))) return fn();

  const explicit = await isExplicitTrace(session, options.flag, profile);

  return withPreparedTrace(
    session,
    spanName,
    { sandboxId: record.cloudId ?? record.id, explicit },
    () => fn(),
  );
}
