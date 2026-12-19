import { z } from "zod";
import { clampTraceTtlSeconds } from "./trace";
import { DEFAULT_SUMMARY_TIMEOUT_MS, type OperationSummary } from "./operation-summaries";

export {
  markSandboxUntracked,
  trackSandboxHandle,
  trackedSandboxInfo,
  type TrackedSandboxInfo,
} from "./cloud-sync";

export {
  DEFAULT_CLOUD_URL,
  DEFAULT_OTLP_ENDPOINT,
  applyGuestTraceEnv,
  buildTraceEnv,
  clampTraceTtlSeconds,
  cloudReportingDisabledReason,
  disableTraceEnv,
  formatTraceStatus,
  formatTraceUrl,
  generateTraceParent,
  hasUserOtelEnv,
  mergeTraceEnv,
  parseTraceEnvValue,
  resolveTraceEndpoints,
  resolveTracePolicy,
  restrictedNetworkWarning,
  type TraceEnv,
  type TracePolicyDecision,
  type TracePolicyInput,
  type TracePolicySource,
  type TraceStatus,
} from "./trace";

export {
  BuiltInTracer,
  DEFAULT_OTLP_TRACES_URL,
  type BuiltInSpanRunOptions,
  type BuiltInTracerOptions,
  type ResolvedBuiltInToken,
} from "./builtin-tracer";

export {
  DEFAULT_SUMMARY_FLUSH_COUNT,
  DEFAULT_SUMMARY_FLUSH_INTERVAL_MS,
  DEFAULT_SUMMARY_TIMEOUT_MS,
  MAX_OPERATION_DURATION_MS,
  MAX_SUMMARY_BATCH_BYTES,
  MAX_SUMMARY_BATCH_ITEMS,
  OperationSummaryBatcher,
  activeOperationContext,
  buildOperationSummary,
  isOperationSummariesEnabled,
  withOperationContext,
  type OperationContextHint,
  type OperationSummariesEnableOptions,
  type OperationSummary,
  type OperationSummaryBatcherOptions,
  type OperationSummaryClient,
  type OperationSummaryInput,
  type OperationSummaryOutcome,
  type OperationSummaryPhase,
  type OperationSummaryPhaseDurations,
  type OperationSummarySetupCache,
} from "./operation-summaries";

/** Maximum serialized byte length Beachside Cloud accepts for a state record payload (64 KiB). */
export const MAX_STATE_RECORD_BYTES = 64 * 1024;

const ObservedSandboxScopeProjection = z.object({
  authority: z.object({
    kind: z.string().min(1).max(64),
    id: z.string().min(1).max(512),
  }),
  partition: z
    .record(z.string().min(1).max(64), z.string().max(2048))
    .refine((partition) => Object.keys(partition).length <= 32),
});

const ObservedSandboxReferenceProjection = z
  .object({
    version: z.literal(1),
    kind: z.literal("sandbox"),
    provider: z.string().min(1).max(128),
    scope: ObservedSandboxScopeProjection,
    nativeId: z.string().min(1).max(512),
    generation: z.string().min(1).max(512).optional(),
    ownership: z.enum(["borrowed", "verified-created", "unknown"]),
    receipt: z.string().min(1).max(4096).optional(),
  })
  .nullable();

const ObservedSandboxResourcesProjection = z.object({
  vcpus: z.number().positive().max(4096),
  memoryMiB: z
    .number()
    .int()
    .positive()
    .max(64 * 1024 * 1024),
});

/**
 * What the SDK sends to Beachside Cloud about a sandbox it created: a slice of the
 * CLI's sandbox record. It carries the provider's reference and labels, never keys, tokens,
 * commands or output. Strict on write to match Beachside Cloud's authoritative schema.
 */
export const ObservedSandboxRecord = z
  .strictObject({
    format: z.literal(1),
    kind: z.literal("sandbox"),
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    /**
     * `failed` means the provider refused the create after the record was registered; `suspended`
     * means it sleeps after a confirmed suspend, and a resume sets `created` again.
     */
    status: z.enum(["creating", "created", "suspended", "failed", "unknown"]),
    provider: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    createdAt: z.iso.datetime({ offset: true }),
    labels: z
      .record(z.string().min(1).max(128), z.string().max(512))
      .refine((labels) => Object.keys(labels).length <= 64),
    image: z.string().min(1).max(512).optional(),
    reference: z
      .strictObject({
        version: z.literal(1),
        kind: z.literal("sandbox"),
        provider: z.string().min(1).max(128),
        scope: z.strictObject({
          authority: z.strictObject({
            kind: z.string().min(1).max(64),
            id: z.string().min(1).max(512),
          }),
          partition: z
            .record(z.string().min(1).max(64), z.string().max(2048))
            .refine((partition) => Object.keys(partition).length <= 32),
        }),
        nativeId: z.string().min(1).max(512),
        generation: z.string().min(1).max(512).optional(),
        ownership: z.enum(["borrowed", "verified-created", "unknown"]),
        receipt: z.string().min(1).max(4096).optional(),
      })
      .nullable(),
    adopted: z.literal(true).optional(),
    /** The sandbox's size: observed when the adapter reads it, else as requested; absent if neither. */
    resources: z
      .strictObject({
        vcpus: z.number().positive().max(4096),
        memoryMiB: z
          .number()
          .int()
          .positive()
          .max(64 * 1024 * 1024),
      })
      .optional(),
    /** The provider's own label for the sandbox's region, when known. */
    region: z.string().min(1).max(128).optional(),
  })
  .refine(
    (record) => new TextEncoder().encode(JSON.stringify(record)).length <= MAX_STATE_RECORD_BYTES,
    "Record payload exceeds the 64 KiB limit.",
  );

export type ObservedSandboxRecord = z.infer<typeof ObservedSandboxRecord>;

/**
 * Tolerant reader for sandbox records returned by Beachside Cloud (`StateClient.get` and CLI
 * projection): ignores unknown fields added by newer Cloud, CLI, or SDK versions while keeping
 * the core `ObservedSandboxRecord` fields intact.
 */
export const ObservedSandboxRecordRead = z.object({
  format: z.literal(1),
  kind: z.literal("sandbox"),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  status: z.enum(["creating", "created", "suspended", "failed", "unknown"]),
  provider: z.string().min(1).max(64),
  createdAt: z.iso.datetime({ offset: true }),
  labels: z.record(z.string(), z.string()),
  image: z.string().min(1).optional(),
  reference: z
    .object({
      version: z.literal(1),
      kind: z.literal("sandbox"),
      provider: z.string().min(1),
      scope: z.object({
        authority: z.object({
          kind: z.string().min(1),
          id: z.string().min(1),
        }),
        partition: z.record(z.string(), z.string()),
      }),
      nativeId: z.string().min(1),
      generation: z.string().min(1).optional(),
      ownership: z.enum(["borrowed", "verified-created", "unknown"]),
      receipt: z.string().min(1).max(4096).optional().catch(undefined),
    })
    .nullable(),
  adopted: z.literal(true).optional(),
  resources: z
    .object({
      vcpus: z.number().positive(),
      memoryMiB: z.number().int().positive(),
    })
    .optional(),
  region: z.string().min(1).optional(),
});

export type ObservedSandboxRecordRead = z.infer<typeof ObservedSandboxRecordRead>;

export const STATE_RECORD_KINDS = ["sandbox", "image", "snapshot"] as const;

export type StateRecordKind = (typeof STATE_RECORD_KINDS)[number];

/** Minimal envelope shared by every sandbox, image and snapshot record stored in Beachside Cloud. */
export const StateRecordPayload = z.looseObject({
  format: z.literal(1),
  kind: z.enum(STATE_RECORD_KINDS),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  status: z.string().min(1),
  provider: z.string().min(1),
});

export type StateRecordPayload = z.infer<typeof StateRecordPayload>;

/** Unique active name for a record (`^[a-z0-9][a-z0-9-]{0,62}$`), shared by SDK and CLI. */
export const RecordName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

/** The id Beachside Cloud gives a sandbox in the fleet, as shown in the dashboard. */
export const CloudSandboxId = z.string().regex(/^sbx_[0-9A-Za-z]{20}$/);

/**
 * The address segment for a state record in Beachside Cloud (`:ref`). New SDK and CLI records use
 * `RecordName`; underscores remain accepted so older `sbx_…` rows can still be read and removed.
 */
export const RecordRef = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);

/** Labels within the cloud's limits; longer ones stay with the caller. */
export function boundedLabels(labels: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(labels)
      .filter(([key, value]) => key.length >= 1 && key.length <= 128 && value.length <= 512)
      .slice(0, 64),
  );
}

type ReferenceInput = {
  version: number;
  kind: string;
  provider: string;
  scope: unknown;
  nativeId: string;
  generation?: string;
  ownership: string;
  receipt?: string;
};

/** The provider reference as the cloud keeps it; one beyond the cloud's limits is left out. */
export function observedReference(
  reference: ReferenceInput | null | undefined,
): ObservedSandboxRecord["reference"] {
  const projected = reference && {
    version: reference.version,
    kind: reference.kind,
    provider: reference.provider,
    scope: reference.scope,
    nativeId: reference.nativeId,
    ...(reference.generation && { generation: reference.generation }),
    ownership: reference.ownership,
    ...(reference.receipt && { receipt: reference.receipt }),
  };

  return ObservedSandboxReferenceProjection.safeParse(projected).data ?? null;
}

export type SandboxUsage = Pick<ObservedSandboxRecord, "resources" | "region">;

/**
 * What Beachside Cloud needs to estimate a sandbox's cost: its size, observed (`observed`, from
 * `SandboxInfo.resources`) or else requested, and the provider's region label from its reference
 * (`partition.region`, or boxd's `partition.zone`) or else the requested one. Values outside the
 * cloud's limits, and empty ones, are left out.
 */
export function sandboxUsage(input: {
  observed?: { status: string; value?: { vcpus: number; memoryMiB: number } } | null;
  requested?: { vcpus?: number; memoryMiB?: number } | null;
  reference?: { scope?: { partition?: Record<string, string> } } | null;
  region?: string | null;
}): SandboxUsage {
  const fields = ObservedSandboxRecord.shape;
  const observed = input.observed?.status === "known" ? input.observed.value : undefined;

  const resources =
    ObservedSandboxResourcesProjection.safeParse(observed).data ??
    ObservedSandboxResourcesProjection.safeParse(
      input.requested && {
        vcpus: input.requested.vcpus,
        memoryMiB: input.requested.memoryMiB,
      },
    ).data;

  const partition = input.reference?.scope?.partition;

  const region = [partition?.region, partition?.zone, input.region]
    .map((candidate) => fields.region.safeParse(candidate).data)
    .find(Boolean);

  return { ...(resources && { resources }), ...(region && { region }) };
}

/** How the fleet shows a record's status. */
export function fleetStatus(status: ObservedSandboxRecord["status"]): string {
  if (status === "created") return "running";

  if (status === "suspended") return "sleeping";

  return status;
}

/**
 * How every control-plane call is retried. Only failures that can pass are retried: no
 * connection, a timeout, 429 and 5xx. Every other answer fails at once.
 */
export type RetryPolicy = {
  /** Attempts in all, the first included. */
  attempts: number;
  /** The limit for each attempt. */
  timeoutMs: number;
  /** The limit for all attempts and the waits between them. */
  budgetMs: number;
  /** The wait before each retry, with jitter; the last value repeats. */
  backoffMs: readonly number[];
};

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  attempts: 3,
  timeoutMs: 4000,
  budgetMs: 15_000,
  backoffMs: [300, 800],
};

export type StateClientErrorCode =
  | "CONFLICT"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "REFUSED"
  | "UNAVAILABLE"
  | "TIMEOUT"
  | "UNREACHABLE"
  | "INTERRUPTED";

const retryableCodes: ReadonlySet<StateClientErrorCode> = new Set([
  "UNAVAILABLE",
  "TIMEOUT",
  "UNREACHABLE",
]);

export class StateClientError extends Error {
  /** How many attempts were made before giving up; 0 when it failed before the first. */
  attempts = 0;

  constructor(
    readonly code: StateClientErrorCode,
    message: string,
    readonly status?: number,
    /** The cloud's own explanation, when it gave one. */
    readonly detail?: string,
    readonly retryAfterMs?: number,
    /** The machine-readable error code returned by Beachside Cloud (e.g. `workflow_not_trusted`). */
    readonly errorCode?: string,
  ) {
    super(message);
    this.name = "StateClientError";
  }

  /** Whether trying again may pass: no connection, a timeout, 429 or 5xx. */
  get retryable(): boolean {
    return retryableCodes.has(this.code);
  }
}

/** A retry about to start: `attempt` is its number, counting the first try as 1. */
export type CloudRetryEvent = { attempt: number; attempts: number; cause: StateClientError };

function tries(error: StateClientError): string {
  return error.attempts > 1 ? ` after ${error.attempts} tries` : "";
}

/** What went wrong, short enough for a parenthesis: "timed out after 3 tries". */
export function cloudCause(error: StateClientError): string {
  if (error.code === "TIMEOUT") return `timed out${tries(error)}`;

  if (error.code === "UNREACHABLE") return `unreachable${tries(error)}`;

  if (error.code === "INTERRUPTED") return "interrupted";

  if (error.code === "UNAUTHENTICATED") return "the session or token was refused (401)";

  if (error.code === "NOT_FOUND") return "no such org, or not a member (404)";

  if (error.status === undefined) return error.message;

  // A refusal's own explanation helps (a missing role); an outage's does not.
  if (error.retryable) return `answered ${error.status}${tries(error)}`;

  return `answered ${error.status}${error.detail ? `: ${error.detail}` : ""}`;
}

/** "Beachside Cloud timed out, retrying (2 of 3)". */
export function describeRetry(event: CloudRetryEvent): string {
  const { cause } = event;

  const what =
    cause.code === "TIMEOUT"
      ? "timed out"
      : cause.code === "UNREACHABLE"
        ? "is unreachable"
        : `answered ${cause.status}`;

  return `Beachside Cloud ${what}, retrying (${event.attempt} of ${event.attempts})`;
}

export type StateClientOptions = {
  /** The Beachside Cloud origin that issued the token; the token is sent nowhere else. */
  url: string;
  /** The org's id. */
  org?: string;
  /** Without `org`: finds the org's id once, when the first call needs it, such as from `tokenInfo`. */
  findOrg?: (signal?: AbortSignal) => string | Promise<string>;
  /** The session, API, or workflow token. */
  token: (signal?: AbortSignal) => string | Promise<string>;
  /** Cache the first resolved token for the lifetime of this client (defaults to true; set false for refreshing tokens). */
  cacheToken?: boolean;
  userAgent?: string;
  retry?: Partial<RetryPolicy>;
  /** Called before each retry of a call that is not `quiet`. */
  onRetry?: (event: CloudRetryEvent) => void;
  /** Stops every call, such as on an interrupt. */
  signal?: AbortSignal;
  fetch?: typeof fetch;
};

export type CallOptions = {
  /** Overrides the client's policy for this call, such as one attempt for a background resend. */
  retry?: Partial<RetryPolicy>;
  /** Retries without calling `onRetry`. */
  quiet?: boolean;
  /** Stops waiting, along with the client's own signal. */
  signal?: AbortSignal;
};

const ErrorBody = z.object({
  error: z.object({ code: z.string().optional(), message: z.string().optional() }),
});

function canonicalJson(value: StateRecordPayload): string {
  return JSON.stringify(value, (_key, entry) => {
    if (!(entry instanceof Object) || Array.isArray(entry)) return entry;

    return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)));
  });
}

const Written = z.object({ id: z.string().min(1), version: z.string().min(1) });

const WorkflowTokenInfo = z.object({
  repository: z.string(),
  workflowRef: z.string(),
  workflowPath: z.string(),
  ref: z.string(),
  event: z.string(),
  runId: z.string(),
  integrations: z.array(z.string()),
});

export type TokenInfo = {
  id?: string;
  org: { id: string; slug: string; name: string };
  role: string;
  name: string;
  workflow?: z.infer<typeof WorkflowTokenInfo>;
  traceDefault?: boolean;
};

const TokenInfo = z.object({
  id: z.string().min(1).optional(),
  org: z.object({ id: z.string().min(1), slug: z.string(), name: z.string() }),
  role: z.string(),
  name: z.string(),
  workflow: WorkflowTokenInfo.optional(),
  traceDefault: z.boolean().optional(),
});

export type OrgSettingsInfo = {
  orgId: string;
  version: number;
  body: {
    defaultProfile?: string | null;
    maxSandboxes?: number | null;
    trace?: boolean | null;
  };
};

const OrgSettingsInfo = z.object({
  orgId: z.string().min(1),
  version: z.number().int().nonnegative(),
  body: z.object({
    defaultProfile: z.string().nullable().optional(),
    maxSandboxes: z.number().int().nullable().optional(),
    trace: z.boolean().nullable().optional(),
  }),
});

export const TraceIngestToken = z.object({
  id: z.string().min(1),
  token: z.string().min(1),
  sandboxId: z.string().nullable(),
  expiresAt: z.string().min(1),
});

export type TraceIngestToken = z.infer<typeof TraceIngestToken>;

export const FleetSandboxSource = z.object({
  kind: z.literal("github_actions"),
  repository: z.string(),
  workflow: z.string(),
  ref: z.string(),
  event: z.string(),
  runId: z.string(),
  sha: z.string().optional(),
});

export type FleetSandboxSource = z.infer<typeof FleetSandboxSource>;

export const FleetSandboxReference = z
  .looseObject({
    version: z.literal(1),
    kind: z.literal("sandbox"),
    provider: z.string().min(1).max(128),
    scope: z.looseObject({
      authority: z.looseObject({ kind: z.string().min(1).max(64), id: z.string().max(512) }),
      partition: z
        .record(z.string().min(1).max(64), z.string().max(2048))
        .refine((partition) => Object.keys(partition).length <= 32),
    }),
    nativeId: z.string().min(1).max(512),
    generation: z.string().min(1).max(512).optional(),
    ownership: z.enum(["borrowed", "verified-created", "unknown"]),
  })
  .nullable();

export const FleetSandbox = z.object({
  id: z.string().min(1),
  ref: z.string(),
  name: z.string(),
  provider: z.string(),
  status: z.string(),
  user: z.object({ id: z.string(), name: z.string() }),
  source: FleetSandboxSource.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastSeenAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
  reference: FleetSandboxReference.optional(),
});

export type FleetSandbox = z.infer<typeof FleetSandbox>;

const Fleet = z.object({
  sandboxes: z.array(FleetSandbox),
  total: z.number(),
  pageSize: z.number(),
  nextCursor: z.string().nullable().optional(),
  page: z.number().optional(),
});

function retryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after");

  if (!value) return undefined;
  const seconds = Number(value);

  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);

  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

async function failure(response: Response): Promise<StateClientError> {
  const body = ErrorBody.safeParse(await response.json().catch(() => undefined));
  const detail = body.data?.error.message?.slice(0, 200);
  const errorCode = body.data?.error.code;
  const { status } = response;

  const code: StateClientErrorCode =
    status === 409 || status === 412
      ? "CONFLICT"
      : status === 401
        ? "UNAUTHENTICATED"
        : status === 403
          ? "FORBIDDEN"
          : status === 404
            ? "NOT_FOUND"
            : status >= 500 || (status === 429 && errorCode !== "sandbox_limit")
              ? "UNAVAILABLE"
              : "REFUSED";

  return new StateClientError(
    code,
    `Beachside Cloud answered ${status}${detail ? `: ${detail}` : ""}`,
    status,
    detail,
    retryAfter(response),
    errorCode,
  );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      done();
    };

    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** Too little budget left for another attempt to be worth starting. */
const MIN_ATTEMPT_MS = 100;

/**
 * Runs `attempt` under `policy`: each try gets its own timeout, retryable failures wait with
 * jittered backoff (or the cloud's retry-after when longer) while the budget allows.
 */
export async function withRetry<T>(
  policy: RetryPolicy,
  attempt: (signal: AbortSignal) => Promise<T>,
  options: { onRetry?: (event: CloudRetryEvent) => void; signal?: AbortSignal } = {},
): Promise<T> {
  const started = Date.now();
  const attempts = Math.max(1, Math.floor(policy.attempts));

  for (let tried = 1; ; tried++) {
    const remaining = policy.budgetMs - (Date.now() - started);
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(policy.timeoutMs, remaining)));
    let error: StateClientError;

    try {
      return await attempt(options.signal ? AbortSignal.any([timeout, options.signal]) : timeout);
    } catch (cause) {
      if (options.signal?.aborted)
        error = new StateClientError("INTERRUPTED", "The call to Beachside Cloud was interrupted");
      else if (cause instanceof StateClientError) error = cause;
      else if (timeout.aborted)
        error = new StateClientError("TIMEOUT", "Beachside Cloud did not answer in time");
      else
        error = new StateClientError(
          "UNREACHABLE",
          `Cannot reach Beachside Cloud: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
    }

    error.attempts = tried;

    if (!error.retryable || tried >= attempts) throw error;
    const base = policy.backoffMs[Math.min(tried - 1, policy.backoffMs.length - 1)] ?? 0;
    // ±25%, so clients that failed together spread out.
    const wait = Math.max(Math.round(base * (0.75 + Math.random() * 0.5)), error.retryAfterMs ?? 0);

    if (Date.now() - started + wait + MIN_ATTEMPT_MS > policy.budgetMs) throw error;
    options.onRetry?.({ attempt: tried + 1, attempts, cause: error });
    await sleep(wait, options.signal);

    if (options.signal?.aborted) {
      const interrupted = new StateClientError(
        "INTERRUPTED",
        "The call to Beachside Cloud was interrupted",
      );

      interrupted.attempts = tried;
      throw interrupted;
    }
  }
}

/**
 * The state store contract over HTTP: per-record get, register, put and remove, for the caller's
 * own records in one org, addressed by the client's ref, plus the org's fleet. The cloud gives
 * each record an id of its own, returned as `id`. Every call goes through one retry policy.
 */
export class StateClient {
  private token?: Promise<string>;
  private org?: Promise<string>;
  readonly policy: RetryPolicy;

  constructor(private readonly options: StateClientOptions) {
    this.policy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
  }

  /** The Beachside Cloud origin this client talks to. */
  get url(): string {
    return this.options.url;
  }

  /** The org's id; a failed lookup is asked again by the next call. */
  orgId(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted)
      return Promise.reject(
        new StateClientError("INTERRUPTED", "The call to Beachside Cloud was interrupted"),
      );

    const { org, findOrg } = this.options;

    // Run shared org lookup with the client-level signal so one caller's abort never cancels others.
    this.org ??= Promise.resolve()
      .then(
        async () =>
          org ??
          (await findOrg?.(this.options.signal)) ??
          Promise.reject(new Error("No org given")),
      )
      .catch((cause: unknown) => {
        this.org = undefined;
        throw cause;
      });

    return raceSignal(this.org, signal);
  }

  private async orgPath(path: string, signal?: AbortSignal): Promise<string> {
    return `/api/orgs/${encodeURIComponent(await this.orgId(signal))}${path}`;
  }

  private recordPath(kind: StateRecordKind, ref?: string, signal?: AbortSignal): Promise<string> {
    return this.orgPath(
      `/state/${kind}${ref === undefined ? "" : `/${encodeURIComponent(RecordRef.parse(ref))}`}`,
      signal,
    );
  }

  private async bearer(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted)
      throw new StateClientError("INTERRUPTED", "The call to Beachside Cloud was interrupted");

    if (this.options.cacheToken === false) return this.options.token(signal);

    this.token ??= Promise.resolve()
      .then(() => this.options.token(this.options.signal))
      .catch((cause: unknown) => {
        this.token = undefined;
        throw cause;
      });

    return raceSignal(this.token, signal);
  }

  /** One call under the retry policy; answers a response that is ok, or 404 when allowed. */
  private async call<T>(
    path: (signal?: AbortSignal) => string | Promise<string>,
    init: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      allow404?: boolean;
    },
    read: (response: Response) => Promise<T>,
    options: CallOptions = {},
  ): Promise<T> {
    const policy = { ...this.policy, ...options.retry };

    const effectiveSignal =
      this.options.signal && options.signal
        ? AbortSignal.any([this.options.signal, options.signal])
        : (options.signal ?? this.options.signal);

    const address = new URL(await path(effectiveSignal), this.options.url);
    const token = await this.bearer(effectiveSignal);

    return withRetry(
      policy,
      async (signal) => {
        const response = await (this.options.fetch ?? fetch)(address, {
          method: init.method ?? "GET",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
            ...(this.options.userAgent && { "user-agent": this.options.userAgent }),
            ...(init.body !== undefined && { "content-type": "application/json" }),
            ...init.headers,
          },
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
          signal,
          redirect: "error",
        });

        if (!response.ok && !(init.allow404 && response.status === 404))
          throw await failure(response);

        try {
          return await read(response);
        } catch (cause) {
          if (signal.aborted) throw cause;

          throw new StateClientError(
            "REFUSED",
            `Beachside Cloud sent an answer this client does not understand (${response.status})`,
            response.status,
          );
        }
      },
      {
        onRetry: options.quiet ? undefined : this.options.onRetry,
        signal: effectiveSignal,
      },
    );
  }

  /** What an org API token is for: `GET /api/token`. */
  tokenInfo(options?: CallOptions): Promise<TokenInfo> {
    return this.call(
      () => "/api/token",
      {},
      async (response) => TokenInfo.parse(await response.json()),
      options,
    );
  }

  /** The org's settings document: `GET /api/orgs/:org/config/settings`. */
  orgSettings(options?: CallOptions): Promise<OrgSettingsInfo> {
    return this.call(
      (signal) => this.orgPath("/config/settings", signal),
      {},
      async (response) => OrgSettingsInfo.parse(await response.json()),
      options,
    );
  }

  get(
    kind: "sandbox",
    ref: string,
    options?: CallOptions,
  ): Promise<{ id: string; record: ObservedSandboxRecordRead; version: string } | null> {
    return this.call(
      (signal) => this.recordPath(kind, ref, signal),
      { allow404: true },
      async (response) => {
        if (response.status === 404) {
          await response.body?.cancel();

          return null;
        }

        return z
          .object({
            id: z.string().min(1),
            record: ObservedSandboxRecordRead,
            version: z.string(),
          })
          .parse(await response.json());
      },
      options,
    );
  }

  /** Reads any state record (sandbox, image, or snapshot) without stripping CLI fields. */
  getRecord(
    kind: StateRecordKind,
    ref: string,
    options?: CallOptions,
  ): Promise<{ id: string; record: StateRecordPayload; version: string } | null> {
    return this.call(
      (signal) => this.recordPath(kind, ref, signal),
      { allow404: true },
      async (response) => {
        if (response.status === 404) {
          await response.body?.cancel();

          return null;
        }

        return z
          .object({ id: z.string().min(1), record: StateRecordPayload, version: z.string() })
          .parse(await response.json());
      },
      options,
    );
  }

  /** Writes any state record (sandbox, image, or snapshot); `create` claims, `version` CAS-updates. */
  putRecord(
    kind: StateRecordKind,
    ref: string,
    record: StateRecordPayload,
    condition: { create?: true; version?: string } = {},
    options?: CallOptions,
  ): Promise<{ id: string; version: string }> {
    return this.call(
      (signal) => this.recordPath(kind, ref, signal),
      {
        method: "PUT",
        body: { record: StateRecordPayload.parse(record) },
        headers: {
          ...(condition.create && { "if-none-match": "*" }),
          ...(condition.version && { "if-match": condition.version }),
        },
      },
      async (response) => Written.parse(await response.json()),
      options,
    );
  }

  /**
   * Compare-and-swap update of an existing state record (`If-Match: <version>`).
   * Rejects with `StateClientError("CONFLICT")` when the stored row changed concurrently,
   * and returns `{ id, record, version }` for subsequent CAS writes.
   */
  async updateRecord<R extends StateRecordPayload = StateRecordPayload>(
    kind: StateRecordKind,
    ref: string,
    record: R,
    version: string,
    options?: CallOptions & { expectedId?: string },
  ): Promise<{ id: string; record: R; version: string }> {
    if (!version.trim())
      throw new StateClientError("REFUSED", "updateRecord requires a non-empty CAS version");

    const parsed = StateRecordPayload.parse(record);

    try {
      const written = await this.putRecord(kind, ref, parsed, { version }, options);

      return { id: written.id, record, version: written.version };
    } catch (cause) {
      // If a retry after a lost response hits 409/412 because the earlier attempt already
      // committed on Beachside Cloud, reconcile by reading the stored record back.
      if (cause instanceof StateClientError && cause.code === "CONFLICT" && cause.attempts > 1) {
        const current = await this.getRecord(kind, ref, options).catch(() => undefined);

        if (
          current &&
          current.version !== version &&
          (!options?.expectedId || current.id === options.expectedId) &&
          canonicalJson(current.record) === canonicalJson(parsed)
        ) {
          return { id: current.id, record, version: current.version };
        }
      }

      throw cause;
    }
  }

  /**
   * Claims the ref with a `creating` record before anything exists at the provider. A replay
   * whose row is still `creating` answers the same id, so a retry after a lost answer is safe.
   */
  register(
    ref: string,
    record: ObservedSandboxRecord,
    options?: CallOptions,
  ): Promise<{ id: string; version: string }> {
    return this.put(ref, record, { create: true }, options);
  }

  /** `create` claims the ref; `version` compares and swaps; with neither it writes as given. */
  put(
    ref: string,
    record: ObservedSandboxRecord,
    condition: { create?: true; version?: string } = {},
    options?: CallOptions,
  ): Promise<{ id: string; version: string }> {
    const body = { record: ObservedSandboxRecord.parse(record) };

    return this.call(
      (signal) => this.recordPath(record.kind, ref, signal),
      {
        method: "PUT",
        body,
        headers: {
          ...(condition.create && { "if-none-match": "*" }),
          ...(condition.version && { "if-match": condition.version }),
        },
      },
      async (response) => Written.parse(await response.json()),
      options,
    );
  }

  /** Removes the record; one already gone counts as removed. */
  remove(
    kind: StateRecordKind,
    ref: string,
    version?: string,
    options?: CallOptions,
  ): Promise<void> {
    return this.call(
      (signal) => this.recordPath(kind, ref, signal),
      {
        method: "DELETE",
        allow404: true,
        ...(version && { headers: { "if-match": version } }),
      },
      async (response) => {
        await response.body?.cancel();
      },
      options,
    );
  }

  /** Refreshes when the org's sandbox rows with these refs were last seen. */
  async seen(refs: readonly string[], options?: CallOptions): Promise<void> {
    const unique = [...new Set(refs)];

    for (let start = 0; start < unique.length; start += 1000)
      await this.call(
        (signal) => this.orgPath("/state/sandbox/seen", signal),
        { method: "POST", body: { refs: unique.slice(start, start + 1000) } },
        async (response) => {
          await response.body?.cancel();
        },
        options,
      );
  }

  /** Best-effort setup cache hit touch (`POST /state/snapshot/:ref/use`). */
  async touchSnapshotUse(ref: string, options?: CallOptions): Promise<void> {
    const validRef = RecordRef.parse(ref);

    await this.call(
      (signal) => this.orgPath(`/state/snapshot/${encodeURIComponent(validRef)}/use`, signal),
      { method: "POST" },
      async (response) => {
        await response.body?.cancel();
      },
      options,
    );
  }

  /** One page of the org's fleet; archived rows only with `archived`. */
  fleet(
    query: { cursor?: string; limit?: number; name?: string; q?: string; archived?: boolean } = {},
    options?: CallOptions,
  ): Promise<z.infer<typeof Fleet>> {
    const search = new URLSearchParams();

    if (query.cursor !== undefined) search.set("cursor", query.cursor);

    if (query.limit !== undefined) search.set("limit", String(query.limit));

    if (query.name !== undefined) search.set("name", query.name);

    if (query.q !== undefined) search.set("q", query.q);

    if (query.archived) search.set("archived", "1");

    return this.call(
      async (signal) => {
        const base = await this.orgPath("/fleet", signal);

        return search.size ? `${base}?${search}` : base;
      },
      {},
      async (response) => Fleet.parse(await response.json()),
      options,
    );
  }

  /** Archives a row of the fleet by the cloud's id; the sandbox at the provider is untouched. */
  archive(id: string, options?: CallOptions): Promise<{ id: string; archivedAt: string }> {
    return this.call(
      (signal) => this.orgPath(`/sandboxes/${encodeURIComponent(id)}/archive`, signal),
      { method: "POST", body: {} },
      async (response) =>
        z.object({ id: z.string(), archivedAt: z.string() }).parse(await response.json()),
      options,
    );
  }

  /**
   * Mints a short-lived, write-only trace ingest token (`POST /api/orgs/:org/traces/tokens`).
   * The returned `bsi_` token can only append OTLP spans for this org and never acts as an org token.
   */
  mintTraceToken(
    input: { sandboxId?: string; ttlSeconds?: number } = {},
    options?: CallOptions,
  ): Promise<TraceIngestToken> {
    const ttlSeconds = clampTraceTtlSeconds(input.ttlSeconds);

    const body = {
      ...(input.sandboxId && { sandboxId: input.sandboxId }),
      ...(ttlSeconds !== undefined && { ttlSeconds }),
    };

    return this.call(
      (signal) => this.orgPath("/traces/tokens", signal),
      { method: "POST", body },
      async (response) => TraceIngestToken.parse(await response.json()),
      options,
    );
  }

  /**
   * Fire-and-forget batch post of completed operation summaries (`POST /api/orgs/:org/operations`).
   * Single attempt only (never retries); never throws.
   */
  async postOperations(
    operations: readonly OperationSummary[],
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<boolean> {
    if (operations.length === 0) return true;

    const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS);
    const timeout = AbortSignal.timeout(timeoutMs);

    const signals = [timeout];

    if (this.options.signal) signals.push(this.options.signal);

    if (options.signal) signals.push(options.signal);

    const effectiveSignal = signals.length === 1 ? timeout : AbortSignal.any(signals);

    try {
      const address = new URL(await this.orgPath("/operations", effectiveSignal), this.options.url);
      const token = await this.bearer(effectiveSignal);

      const response = await (this.options.fetch ?? fetch)(address, {
        method: "POST",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(this.options.userAgent && { "user-agent": this.options.userAgent }),
        },
        body: JSON.stringify({ operations }),
        signal: effectiveSignal,
        redirect: "error",
      });

      await response.body?.cancel?.().catch(() => undefined);

      return response.ok;
    } catch {
      return false;
    }
  }

  async list(
    kind: StateRecordKind,
    cursor?: string,
    limit?: number,
    options?: CallOptions,
  ): Promise<{ refs: string[]; cursor?: string }> {
    const query = new URLSearchParams();

    if (cursor) query.set("cursor", cursor);

    if (limit) query.set("limit", String(limit));

    return this.call(
      async (signal) => `${await this.recordPath(kind, undefined, signal)}?${query}`,
      {},
      async (response) =>
        z
          .object({ refs: z.array(z.string()), cursor: z.string().optional() })
          .parse(await response.json()),
      options,
    );
  }
}

function defaultEnv(): Record<string, string | undefined> {
  // SAFETY: `process` is absent outside Node-like runtimes, so it is read as optional.
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  );
}

const TRUTHY_ENV_VALUES = new Set(["1", "true", "on", "yes", "y"]);

/** True when `BEACHSIDE_CLOUD` is explicitly enabled in the environment (`1`, `true`, `on`, `yes`, `y`). */
export function isBeachsideCloudEnvEnabled(
  env: Record<string, string | undefined> = defaultEnv(),
): boolean {
  const raw = env.BEACHSIDE_CLOUD?.trim().toLowerCase();

  return Boolean(raw && TRUTHY_ENV_VALUES.has(raw));
}

/** True when GitHub Actions OIDC request variables are present in the environment. */
export function isGitHubActionsOidcAvailable(
  env: Record<string, string | undefined> = defaultEnv(),
): boolean {
  return Boolean(
    env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim() && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim(),
  );
}

/**
 * True when Beachside Cloud explicitly answered that this workflow is not trusted
 * (`403 workflow_not_trusted`), so implicit auto-detect mode can fall back cleanly to local-only.
 */
export function isGitHubOidcNotTrustedError(cause: unknown): boolean {
  return (
    cause instanceof StateClientError &&
    cause.status === 403 &&
    cause.errorCode === "workflow_not_trusted"
  );
}

const GitHubActionsOidcToken = z.object({ value: z.string().min(1) });

const GitHubOidcExchangeResponse = z.object({
  token: z.string().min(1),
  expiresAt: z.iso.datetime({ offset: true }),
  org: z.object({ id: z.string().min(1), slug: z.string(), name: z.string() }),
  role: z.string().min(1),
  integrations: z.array(z.string()),
  workflow: z.object({
    repository: z.string(),
    workflowRef: z.string(),
    workflowPath: z.string(),
    ref: z.string(),
    event: z.string(),
    runId: z.string(),
  }),
  traceDefault: z.boolean().optional(),
});

export type GitHubOidcExchangeResult = z.infer<typeof GitHubOidcExchangeResponse>;

export type GitHubOidcTokenProviderOptions = {
  /** Beachside Cloud origin (used both as the OIDC audience and the exchange target). */
  url: string;
  /** Optional explicit org slug or id (`BEACHSIDE_ORG` or `cloud.org`). */
  org?: string;
  /** Environment containing `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`. */
  env?: Record<string, string | undefined>;
  /** Proactively refresh when within this many ms of `expiresAt`; defaults to 120_000 (2 minutes). */
  refreshMarginMs?: number;
  userAgent?: string;
  retry?: Partial<RetryPolicy>;
  onRetry?: (event: CloudRetryEvent) => void;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  /** Clock override for tests. */
  now?: () => number;
};

const DEFAULT_OIDC_REFRESH_MARGIN_MS = 120_000;

export function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;

  if (signal.aborted)
    return Promise.reject(
      new StateClientError("INTERRUPTED", "The call to Beachside Cloud was interrupted"),
    );

  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(new StateClientError("INTERRUPTED", "The call to Beachside Cloud was interrupted"));

    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause);
      },
    );
  });
}

type InflightExchange = {
  promise: Promise<GitHubOidcExchangeResult>;
  controller: AbortController;
  waiters: number;
};

/**
 * Exchanges a GitHub Actions OIDC token for a short-lived Beachside Cloud `bsw_` workflow token,
 * caching the result, deduplicating concurrent exchanges, and proactively refreshing before expiry.
 */
export class GitHubOidcTokenProvider {
  private cached?: GitHubOidcExchangeResult;
  private inflight?: InflightExchange;
  private readonly origin: string;
  private readonly policy: RetryPolicy;
  private readonly refreshMarginMs: number;
  private readonly now: () => number;

  constructor(private readonly options: GitHubOidcTokenProviderOptions) {
    this.origin = new URL(options.url).origin;
    this.policy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.refreshMarginMs = options.refreshMarginMs ?? DEFAULT_OIDC_REFRESH_MARGIN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** Returns the last cached exchange result without making any network calls. */
  peek(): GitHubOidcExchangeResult | undefined {
    return this.cached;
  }

  /** Returns a valid workflow token exchange result, refreshing automatically when near expiry. */
  async exchange(signal?: AbortSignal): Promise<GitHubOidcExchangeResult> {
    if (signal?.aborted || this.options.signal?.aborted)
      throw new StateClientError("INTERRUPTED", "The call to Beachside Cloud was interrupted");

    if (this.cached && Date.parse(this.cached.expiresAt) - this.now() > this.refreshMarginMs)
      return this.cached;

    let current = this.inflight;

    if (!current) {
      const controller = new AbortController();

      const exchangeSignal = this.options.signal
        ? AbortSignal.any([this.options.signal, controller.signal])
        : controller.signal;

      const entry: InflightExchange = {
        controller,
        waiters: 0,
        promise: this.performExchange(exchangeSignal).finally(() => {
          if (this.inflight === entry) this.inflight = undefined;
        }),
      };

      // Avoid unhandled rejection when the last waiter aborts before the fetch settles.
      entry.promise.catch(() => undefined);
      this.inflight = entry;
      current = entry;
    }

    current.waiters++;

    const release = () => {
      current.waiters = Math.max(0, current.waiters - 1);

      if (current.waiters === 0) current.controller.abort();
    };

    if (!signal) {
      try {
        return await current.promise;
      } finally {
        current.waiters = Math.max(0, current.waiters - 1);
      }
    }

    signal.addEventListener("abort", release, { once: true });

    try {
      return await raceSignal(current.promise, signal);
    } finally {
      signal.removeEventListener("abort", release);

      if (!signal.aborted) current.waiters = Math.max(0, current.waiters - 1);
    }
  }

  /** Returns a valid `bsw_` workflow token. */
  async token(signal?: AbortSignal): Promise<string> {
    return (await this.exchange(signal)).token;
  }

  /** Returns the org id from the exchanged workflow token. */
  async orgId(signal?: AbortSignal): Promise<string> {
    return (await this.exchange(signal)).org.id;
  }

  private async requestGitHubOidcJwt(
    fetcher: typeof fetch,
    exchangeSignal: AbortSignal,
  ): Promise<string> {
    const env = this.options.env ?? defaultEnv();
    const rawUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
    const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();

    if (!rawUrl || !requestToken)
      throw new StateClientError(
        "UNAUTHENTICATED",
        "GitHub Actions OIDC environment variables are not set; add `permissions: { id-token: write }`",
      );

    let address: URL;

    try {
      address = new URL(rawUrl);
    } catch {
      throw new StateClientError("REFUSED", "ACTIONS_ID_TOKEN_REQUEST_URL is not a valid URL");
    }

    address.searchParams.set("audience", this.origin);

    return withRetry(
      this.policy,
      async (signal) => {
        const response = await fetcher(address, {
          method: "GET",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${requestToken}`,
          },
          signal,
          redirect: "error",
        });

        if (!response.ok) {
          if (response.status === 401 || response.status === 403)
            throw new StateClientError(
              response.status === 401 ? "UNAUTHENTICATED" : "FORBIDDEN",
              `GitHub Actions OIDC token request was refused (${response.status}); check \`permissions: { id-token: write }\``,
              response.status,
            );

          throw new StateClientError(
            response.status >= 500 || response.status === 429 ? "UNAVAILABLE" : "REFUSED",
            `GitHub Actions OIDC endpoint answered ${response.status}`,
            response.status,
            undefined,
            retryAfter(response),
          );
        }

        const parsed = GitHubActionsOidcToken.safeParse(
          await response.json().catch(() => undefined),
        );

        if (!parsed.success)
          throw new StateClientError(
            "REFUSED",
            "GitHub Actions OIDC endpoint returned an unexpected response",
            response.status,
          );

        return parsed.data.value;
      },
      {
        onRetry: this.options.onRetry,
        signal: exchangeSignal,
      },
    );
  }

  private async performExchange(exchangeSignal: AbortSignal): Promise<GitHubOidcExchangeResult> {
    const fetcher = this.options.fetch ?? fetch;
    const oidcJwt = await this.requestGitHubOidcJwt(fetcher, exchangeSignal);
    const exchangeUrl = new URL("/api/auth/github-oidc", this.origin);

    const body = {
      token: oidcJwt,
      ...(this.options.org && { org: this.options.org }),
    };

    const result = await withRetry(
      this.policy,
      async (signal) => {
        const response = await fetcher(exchangeUrl, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            ...(this.options.userAgent && { "user-agent": this.options.userAgent }),
          },
          body: JSON.stringify(body),
          signal,
          redirect: "error",
        });

        if (!response.ok) throw await failure(response);

        try {
          return GitHubOidcExchangeResponse.parse(await response.json());
        } catch (cause) {
          if (signal.aborted) throw cause;

          throw new StateClientError(
            "REFUSED",
            `Beachside Cloud sent an answer this client does not understand (${response.status})`,
            response.status,
          );
        }
      },
      {
        onRetry: this.options.onRetry,
        signal: exchangeSignal,
      },
    );

    if (!exchangeSignal.aborted) this.cached = result;

    return result;
  }
}

export function createGitHubOidcTokenProvider(
  options: GitHubOidcTokenProviderOptions,
): GitHubOidcTokenProvider {
  return new GitHubOidcTokenProvider(options);
}
