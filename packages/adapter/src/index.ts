export {
  MAX_DIRECTORY_ENTRIES,
  MAX_DIRECTORY_NAME_BYTES,
  FileMutationIntent,
  FileMutationValue,
} from "./files";

export type {
  FileEntry,
  FileMutationInput,
  DirectoryResult,
  FileStat,
  FileTransferInput,
  FileTransferContext,
} from "./files";

import { AdapterError } from "./errors";
import { OperationOutcome } from "./state";

export { AdapterError, AdapterFilesystemError } from "./errors";

export { OperationOutcome } from "./state";

import type { SnapshotRequest, SnapshotProfile, Support, ResourceReference } from "./state";
import { z } from "zod";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type Scope = {
  authority: { kind: string; id: string };
  partition: Readonly<Record<string, string>>;
};

export type Sandbox = {
  readonly id: string;
  readonly reference?: import("./state").SandboxReference;
};

export type RecoveryResource = Sandbox | ResourceReference;

export type Image = { kind: "prepared" | "oci"; value: string };

export type ImageBuildInput = { source: { kind: "oci"; value: string } };

export type RetainedArtifact = {
  kind: string;
  id: string;
  ownership: "verified" | "unknown";
  cleanup: "manual" | "provider_expiry" | "none_known";
};

export type ImageBuildValue = {
  preparedId: string;
  retainedResources: RetainedArtifact[];
  /**
   * The built image as a scoped `image` reference whose native ID is `preparedId`. Use
   * `verified-created` ownership only when native evidence proves this attempt created it.
   */
  image?: ResourceReference;
};

export * from "./resources";

export * from "./sizing";

export * from "./network";

export * from "./lifecycle";

export * from "./lifetime";

export * from "./idle";

export * from "./preview";

export * from "./ssh";

export * from "./secrets";

export type CreateInput = {
  image: Image;
  networkPolicy: string;
  region?: string;
  labels?: Record<string, string>;
  requirements?: { snapshot: SnapshotRequest };
  mounts?: import("./resources").MountSpec[];
  /**
   * Sandbox-wide environment for every command, process and terminal; a per-call `env`
   * entry overrides the same key. Values may be secrets: never persist them in recovery
   * tokens or include them in messages. Requires `supports.createEnv`.
   */
  env?: Record<string, string>;
  /**
   * Brokered secrets: each binding's environment variable gets a placeholder and the
   * provider adds the real value to HTTPS requests for its hosts. Values never enter the
   * sandbox, recovery tokens or messages. Requires `supports.secrets`; the runtime rejects
   * anything the adapter cannot broker before `prepare`.
   */
  secrets?: import("./secrets").SecretBinding[];
  /**
   * Wall-clock lifetime for this sandbox, replacing the setup `lifecycle.lifetimeSeconds`.
   * The runtime checks it against `supports.lifetime` before `prepare`.
   */
  lifetimeSeconds?: number;
  /**
   * The sandbox never expires on its own; `lifetimeSeconds` is then absent. Requires
   * `supports.lifetime.unlimited`.
   */
  noExpiry?: true;
  /**
   * Sleep after this long idle, replacing the setup `lifecycle.idleSeconds`. The runtime checks
   * it against `supports.idle` before `prepare`.
   */
  idleSeconds?: number;
  /**
   * A request to a preview URL wakes the sleeping sandbox and the same server answers it.
   * Requires `supports.idle.wakeOnRequest`.
   */
  wakeOnRequest?: true;
};

export type CreateValue = {
  id: string;
  reference?: import("./state").SandboxReference;
  state: "running" | "unknown";
  mounts?: import("./state").MountSpec[];
};

export type DestroyValue = {
  computeStopped: boolean;
  retainedResources: string[];
  mountDurability?: z.infer<typeof import("./resources").MountDurability>[];
};

export type Command = { kind: "argv"; argv: string[] } | { kind: "shell"; script: string };

export type ExecInput<C extends Command["kind"] = Command["kind"]> = {
  sandbox: Sandbox;
  command: Extract<Command, { kind: C }>;
  cwd?: string;
  env?: Record<string, string>;
  deadlineSeconds: number;
  maxOutputBytes: number;
  /** Finite input bytes; adapters advertising finiteStdin close guest stdin after these bytes. */
  stdin?: Uint8Array;
};

export type ExecValue = {
  exitCode: number | null;
  stdout: Uint8Array | ReadableStream<Uint8Array>;
  stderr: Uint8Array | ReadableStream<Uint8Array>;
  truncated: boolean;
};

/** Decoded text observation; detach never terminates compute. */
export type ProcessOutput = { stream: "stdout" | "stderr"; text: string };

/** Original native bytes, with independent stdout/stderr ordering and no decoding. */
export type ProcessOutputBytes = { stream: "stdout" | "stderr"; bytes: Uint8Array };

export type ProcessOutputFormat = "text" | "bytes";

export type ProcessSignal = "SIGTERM" | "SIGKILL";

export type TerminalDimensions = { columns: number; rows: number };

export type ProcessReopenInput = {
  sandbox: Sandbox;
  reference: Json;
  profile: "process" | "terminal";
  output: { mode: "stream"; format: ProcessOutputFormat };
  stdin: "closed" | "pipe";
};

export type NativeProcessExit = { exitCode: number };

export type NativeProcessStatus = {
  state: "running" | "exited" | "unknown";
  exit?: NativeProcessExit;
  observedAt: string;
};

export type ProcessObservationFailure = AdapterError & { confirmedExit?: NativeProcessExit };

export type ProcessStartContext = ReadContext & {
  onOutput(chunk: ProcessOutput): void;
  onOutputBytes?(chunk: ProcessOutputBytes): void;
};

export interface NativeProcess {
  readonly reference?: Json;
  signal?(signal: ProcessSignal, ctx: ReadContext): Promise<{ status: "requested" | "not-found" }>;
  resize?(dimensions: TerminalDimensions, ctx: ReadContext): Promise<void>;
  /** Park local observation without closing guest stdin or terminating compute. */
  disconnect?(): Promise<void>;
  /** Synchronous confirmed evidence, including during final decoder callbacks. */
  readonly confirmedExit?: NativeProcessExit;
  wait(): Promise<NativeProcessExit>;
  /** Sustained transports report output end separately from confirmed exit. */
  readonly outputDone?: Promise<void>;
  /** Original bounded bytes for callback exec; never reconstructed from decoded text. */
  readonly capture?: Promise<ExecValue>;
  /** Release only output observation, preserving independent input/status/control. */
  detachOutput?(): Promise<void>;
  write?(bytes: Uint8Array, ctx: ReadContext): Promise<void>;
  closeStdin?(ctx: ReadContext): Promise<void>;
  status?(ctx: ReadContext): Promise<NativeProcessStatus>;
  /** One native termination request, not confirmed exit. Local IO bounds only. */
  terminate?(ctx: ReadContext): Promise<{ status: "requested" | "not-found" }>;
  /**
   * Set while the provider would end the process once nothing observes it. An explicit `detach()`
   * then rejects with this error and changes nothing; implicit local cleanup still runs.
   */
  readonly detachProblem?: AdapterError;
  detach(): Promise<void>;
}

export type ProcessStartInput = {
  terminal?: TerminalDimensions;
  capture?: { maxBytes: number };
  stdin?: "closed" | "pipe";
  output?: { mode: "stream"; format?: ProcessOutputFormat };
  sandbox: Sandbox;
  command: Command;
  cwd?: string;
  env?: Record<string, string>;
  maxOutputBytes: number;
};

export type FileWriteInput = {
  sandbox: Sandbox;
  path: string;
  bytes: Uint8Array;
  overwrite: boolean;
};

export type FileWriteValue = { bytesWritten: number };

export type ReadContext = { readonly signal: AbortSignal; readonly deadline: number };

export type HostContext<P extends Json = Json> = {
  readonly signal: AbortSignal;
  readonly policy: Readonly<P>;
  onClose(release: () => void | Promise<void>): void;
};

const outcomeBrand: unique symbol = Symbol("beachside.adapter.outcome");

export type Pending = {
  readonly [outcomeBrand]: "pending";
  readonly token: Json;
  readonly pollAfterMs?: number;
};

export type Unknown = {
  readonly [outcomeBrand]: "unknown";
  readonly reason: string;
  readonly outcome?: OperationOutcome;
};

export type Rejected = {
  readonly [outcomeBrand]: "rejected";
  readonly code: AdapterErrorCode;
  readonly message: string;
};

export type AdapterErrorCode =
  | "INVALID_ARGUMENT"
  | "UNSUPPORTED"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "CAPACITY"
  | "RATE_LIMIT"
  | "UNAVAILABLE"
  | "TIMEOUT"
  | "INTERNAL";

const AdapterErrorCodeSchema = z.enum([
  "INVALID_ARGUMENT",
  "UNSUPPORTED",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "CAPACITY",
  "RATE_LIMIT",
  "UNAVAILABLE",
  "TIMEOUT",
  "INTERNAL",
]);

const OutcomeTextSchema = z.string().max(1024);

/** Persistence failed; adapters must stop before dispatching another stage. */
export class AdapterCheckpointError extends Error {
  outcome?: OperationOutcome;
  constructor() {
    super("Operation reference persistence failed");
    this.name = "AdapterCheckpointError";
  }
}

export type AttemptContext<T extends Json = Json> = {
  readonly operationId: string;
  readonly submissionId: string;
  readonly invocationKey: string;
  readonly signal: AbortSignal;
  checkpoint(token: T): Promise<void>;
  pending(token: T, options?: { pollAfterMs?: number }): Pending;
  reject(code: AdapterErrorCode, message: string): Rejected;
  unknown(reason: string, outcome?: OperationOutcome): Unknown;
};

export type ObserveContext<T extends Json = Json> = ReadContext & {
  pending(token: T, options?: { pollAfterMs?: number }): Pending;
  unknown(reason: string, outcome?: OperationOutcome): Unknown;
};

export type RecoveryAttempt<
  T extends Json = Json,
  S extends RecoveryResource | undefined = Sandbox | undefined,
> = {
  readonly operationId: string;
  readonly submissionId: string;
  readonly sandbox: S;
  readonly resource?: ResourceReference;
  readonly mounts?: import("./state").MountSpec[];
  readonly lifecycle?: import("./lifecycle").LifecycleIntent;
  readonly renewal?: import("./lifecycle").RenewRequest;
  readonly capture?: import("./state").SnapshotCaptureInput["expectation"];
  readonly token?: T;
};

export type Mutation<
  I,
  V,
  P = I,
  T extends Json = Json,
  S extends RecoveryResource | undefined = Sandbox | undefined,
> =
  | (P extends I
      ? (input: P, ctx: AttemptContext<T>) => Promise<V | Pending | Unknown | Rejected>
      : never)
  | {
      recovery?: { version: number; token: z.ZodType<T> };
      continue?: (
        attempt: RecoveryAttempt<T, S>,
        ctx: AttemptContext<T>,
      ) => Promise<V | Pending | Unknown | Rejected>;
      prepare?: (input: I, ctx: ReadContext) => Promise<P>;
      submit: (input: P, ctx: AttemptContext<T>) => Promise<V | Pending | Unknown | Rejected>;
      observe?: (
        attempt: RecoveryAttempt<T, S>,
        ctx: ObserveContext<T>,
      ) => Promise<V | Pending | Unknown | null>;
    };

/** Lifecycle preparation resolves setup defaults before the SDK saves the dispatch intent. */
type LifecycleMutation<V> = Extract<
  Mutation<import("./lifecycle").LifecycleInput, V, import("./lifecycle").ResolvedLifecycleInput>,
  { submit: unknown }
> & {
  prepare: (
    input: import("./lifecycle").LifecycleInput,
    ctx: ReadContext,
  ) => Promise<import("./lifecycle").ResolvedLifecycleInput>;
};

export type Guarantees<C extends Command["kind"] = Command["kind"]> = {
  images: readonly ("prepared" | "oci")[];
  network: readonly string[];
  exec?: { commands: readonly C[]; maxOutputBytes: number };
  fileWrite?: { overwrite: boolean; noClobber: boolean };
  /**
   * Create-time `env` is applied natively (or durably re-read) for every command, process
   * and terminal, including after reopen in another process. Absent rejects create `env`.
   */
  createEnv?: boolean;
  /**
   * Brokered secrets: how this connection keeps create-time secrets out of the sandbox.
   * Absent rejects any create `secrets`; Beachside never falls back to plain env.
   */
  secrets?: import("./secrets").SecretSupport;
  /**
   * Per-create `lifetimeSeconds` this connection applies natively, in whole seconds. Absent
   * rejects a per-create lifetime; the setup lifetime still applies.
   */
  lifetime?: import("./lifetime").LifetimeLimits;
  /**
   * How this connection sleeps idle sandboxes and whether a preview request wakes them. Absent
   * rejects per-create `idleSeconds` and `wakeOnRequest`.
   */
  idle?: import("./idle").IdleSupport;
};

export type AdapterSession<
  CP = CreateInput,
  DP = Sandbox,
  EP = ExecInput,
  WP = FileWriteInput,
  C extends Command["kind"] = Command["kind"],
  CT extends Json = Json,
> = {
  scope: Scope;
  /**
   * Default for omitted SDK create/restore policies; native requests remain resolved. Omitted,
   * the SDK uses `internet` (or the adapter's only policy, when `supports.network` has one).
   */
  readonly defaultNetworkPolicy?: string;
  /** Deprecated policy names the SDK resolves to a portable name before checking support. */
  readonly networkPolicyAliases?: Readonly<Record<string, string>>;
  /** Default for omitted SDK create environments; native create inputs remain required. */
  defaultImage?:
    | { kind: "prepared"; value: string; binding?: { provider: string; scope: Scope } }
    | { kind: "oci"; value: string };
  /** Read-only evidence, scoped to the checked class or sandbox. Never allocate probe resources. */
  snapshotProfiles?: (
    target: { sandbox?: Sandbox; create?: CreateInput },
    ctx: ReadContext,
  ) => Promise<Support<{ profiles: SnapshotProfile[]; defaultProfileId: string }>>;
  suspend?: LifecycleMutation<import("./lifecycle").SuspendResult>;
  resume?: LifecycleMutation<import("./lifecycle").ResumeResult>;
  suspensionCapabilities?: (
    target: { sandbox?: Sandbox },
    ctx: ReadContext,
  ) => Promise<
    Support<{
      preserve: import("./state").Preserve;
      processes: "terminated" | "preserved";
      connections: "dropped" | "preserved";
    }>
  >;
  resumeCapabilities?: (
    target: { sandbox?: Sandbox },
    ctx: ReadContext,
  ) => Promise<
    Support<{ sourceStates: import("./state").SandboxState[]; setsSessionTimeout: boolean }>
  >;
  renew?: Mutation<
    import("./lifecycle").RenewInput,
    import("./lifecycle").RenewResult,
    import("./lifecycle").ResolvedRenewInput
  >;
  renewCapabilities?: (
    target: { sandbox?: Sandbox },
    ctx: ReadContext,
  ) => Promise<Support<import("./lifecycle").RenewLimits>>;
  snapshotCapture?: Mutation<
    import("./resources").SnapshotCaptureInput,
    import("./resources").SnapshotCaptureValue
  > & {
    /** Capture sets `request.labels` on the snapshot natively; others reject labels before prepare. */
    labels?: boolean;
  };
  snapshotRestore?: Mutation<import("./resources").SnapshotRestoreInput, CreateValue> & {
    /** Opt into the coordinated array input; absent hooks receive mount-free requests only. */
    mountInput?: "specs";
    /** Create options this restore applies (env, labels, lifetime); others reject before prepare. */
    options?: import("./state").RestoreOptions;
  };
  /** Native fork of a running sandbox into a new one; never a snapshot-and-restore fallback. */
  sandboxFork?: Mutation<import("./resources").SandboxForkInput, CreateValue> & {
    capabilities: import("./resources").ForkCapabilities;
  };
  snapshotDelete?: Mutation<ResourceReference, import("./resources").ArtifactDeletionResult>;
  snapshotInspect?: (
    ref: ResourceReference,
    ctx: ReadContext,
  ) => Promise<import("./resources").SnapshotInfo>;
  /** Inventory coverage established by this adapter; omit when unknown. */
  snapshotListCoverage?: "provider-scope" | "managed";
  snapshotList?: (
    input: import("./resources").InventoryInput,
    ctx: ReadContext,
  ) => Promise<{
    items: import("./resources").SnapshotInfo[];
    nextCursor?: string;
    coverage: "provider-scope" | "managed";
  }>;
  imageDelete?: Mutation<ResourceReference, import("./resources").ArtifactDeletionResult>;
  imageInspect?: (
    ref: ResourceReference,
    ctx: ReadContext,
  ) => Promise<import("./resources").ImageInfo>;
  /** Inventory coverage established by this adapter; omit when unknown. */
  imageListCoverage?: "provider-scope" | "managed";
  imageList?: (
    input: import("./resources").InventoryInput,
    ctx: ReadContext,
  ) => Promise<{
    items: import("./resources").ImageInfo[];
    nextCursor?: string;
    coverage: "provider-scope" | "managed";
  }>;
  volumeCreate?: Mutation<
    import("./resources").VolumeCreateInput,
    import("./resources").VolumeInfo
  >;
  volumeDelete?: Mutation<ResourceReference, import("./resources").ArtifactDeletionResult>;
  volumeInspect?: (
    ref: ResourceReference,
    ctx: ReadContext,
  ) => Promise<import("./resources").VolumeInfo>;
  volumeList?: (
    input: import("./resources").InventoryInput,
    ctx: ReadContext,
  ) => Promise<{
    items: import("./resources").VolumeInfo[];
    nextCursor?: string;
    coverage: "provider-scope" | "managed";
  }>;
  resourceCapabilities?: (
    target: { sandbox?: Sandbox; create?: CreateInput },
    ctx: ReadContext,
  ) => Promise<{
    restore: Support<import("./resources").RestoreCapabilities>;
    volumes: Support<import("./resources").VolumeCapabilities>;
    mounts: Support<import("./resources").MountCapabilities>;
  }>;
  checkMounts?: (input: CreateInput, ctx: ReadContext) => Promise<Support<{}>>;

  supports: Guarantees<C>;
  create: Mutation<CreateInput, CreateValue, CP, CT, undefined>;
  imageBuild?: Mutation<ImageBuildInput, ImageBuildValue, ImageBuildInput, Json, undefined>;
  destroy: Mutation<import("./resources").DestroyInput, DestroyValue, DP, Json, Sandbox>;
  reopen?: (
    reference: import("./state").SandboxReference,
    ctx: ReadContext,
  ) => Promise<import("./state").SandboxInfo>;
  inspect?: (
    box: Sandbox,
    ctx: ReadContext,
  ) => Promise<
    | ({ id: string; state: import("./state").SandboxState } & Partial<
        import("./state").SandboxInfo
      >)
    | null
  >;
  exec?: Mutation<ExecInput, ExecValue, EP, Json, Sandbox> & {
    /** Declares support for the SDK's bounded, byte-preserving input followed by EOF. */
    finiteStdin?: "bytes";
  };
  preview?: (
    input: { sandbox: Sandbox; port: number },
    ctx: ReadContext,
  ) => Promise<import("./preview").Preview>;
  /**
   * Native SSH access to a running sandbox. `supports` is reported by `capabilities()` without a
   * provider call; `target` may mint credentials and must never persist them.
   */
  ssh?: {
    supports: import("./ssh").SshCapabilities;
    target(
      input: { sandbox: Sandbox; publicKey?: string },
      ctx: ReadContext,
    ): Promise<import("./ssh").SshTarget>;
  };
  processes?: {
    /** Additive behavior declarations; absence retains the finite, closed-input contract. */
    supports?: {
      sustainedOutput?: true;
      binaryOutput?: true;
      signals?: readonly ProcessSignal[];
      terminal?: true;
      reopen?: true;
      stdin?: "bytes";
      status?: true;
      execCapture?: "bytes";
    };
    start(input: ProcessStartInput, ctx: ProcessStartContext): Promise<NativeProcess>;
    reopen?(input: ProcessReopenInput, ctx: ProcessStartContext): Promise<NativeProcess>;
  };
  files?: {
    maxBytes: number;
    read?: (
      input: { sandbox: Sandbox; path: string; maxBytes?: number },
      ctx: ReadContext,
    ) => Promise<Uint8Array | ReadableStream<Uint8Array>>;
    write?: Mutation<FileWriteInput, FileWriteValue, WP, Json, Sandbox>;
    readDirectory?: (
      input: { sandbox: Sandbox; path: string },
      ctx: ReadContext,
    ) => Promise<import("./files").DirectoryResult>;
    stat?: (
      input: { sandbox: Sandbox; path: string; followSymlinks: boolean },
      ctx: ReadContext,
    ) => Promise<import("./files").FileStat>;
    /** Incremental transport; must not buffer the entire file. */
    readStream?: (
      input: { sandbox: Sandbox; path: string },
      ctx: ReadContext,
    ) => Promise<ReadableStream<Uint8Array>>;
    /** Consume input with backpressure, stage and publish with race-safe collision handling. */
    writeStream?: (
      input: {
        sandbox: Sandbox;
        path: string;
        bytes: AsyncIterable<Uint8Array>;
        overwrite: boolean;
      },
      ctx: import("./files").FileTransferContext,
    ) => Promise<{ bytesWritten: number }>;
    copy?: (
      input: import("./files").FileTransferInput,
      ctx: import("./files").FileTransferContext,
    ) => Promise<{ acknowledged: true }>;
    move?: (
      input: import("./files").FileTransferInput,
      ctx: import("./files").FileTransferContext,
    ) => Promise<{ acknowledged: true }>;

    /** Must include every immediate entry, including dangling symlinks and unknown types. */
    list?: (
      input: { sandbox: Sandbox; path: string },
      ctx: ReadContext,
    ) => Promise<import("./files").FileEntry[]>;
    /** False only for confirmed entry absence; final dangling symlinks exist. */
    exists?: (input: { sandbox: Sandbox; path: string }, ctx: ReadContext) => Promise<boolean>;
    makeDirectory?: Mutation<
      import("./files").FileMutationInput,
      import("./files").FileMutationValue
    >;
    remove?: Mutation<import("./files").FileMutationInput, import("./files").FileMutationValue>;
  };
  inventory?: (
    input: { cursor?: string; limit: number },
    ctx: ReadContext,
  ) => Promise<{
    items: { id: string; state: "running" | "destroyed" | "unknown" }[];
    nextCursor?: string;
  }>;
  /** Bounded sandbox listing with reopenable references; backs `sandboxes.list()`. */
  sandboxList?: (
    input: import("./resources").InventoryInput,
    ctx: ReadContext,
  ) => Promise<import("./state").SandboxListPage>;
};

/** One setting a host can read from an environment variable when setting an adapter up. */
export type AdapterSetupValue = {
  /** The environment variable that supplies the value, such as `E2B_API_KEY`. */
  readonly env: string;
  /** What the value is and where to find it, in a sentence. */
  readonly description?: string;
  /** Where a person gets or looks up the value, such as the provider's API key page. */
  readonly url?: string;
};

/** A config setting a host can read from an environment variable. */
export type AdapterSetupConfigValue = AdapterSetupValue & {
  /** Whether the adapter cannot connect without it. */
  readonly required?: boolean;
  /** Known values, for hosts that offer a choice; any value the config accepts still works. */
  readonly choices?: readonly string[];
};

/**
 * How a host such as the CLI sets this adapter up from environment variables, and what it can
 * tell a person who has none of them yet. Hosts read it; the adapter's own schemas still decide
 * what is valid.
 */
export type AdapterSetup = {
  /** Credential key -> its variable. Every listed credential is required. */
  readonly credentials: Readonly<Record<string, AdapterSetupValue>>;
  /** Config key -> its variable. */
  readonly config?: Readonly<Record<string, AdapterSetupConfigValue>>;
  /**
   * Credential keys that stand in for each other, such as an API token or an SSH key: the adapter
   * needs every key of at least one group. Keys named here are not required on their own, and a
   * key without a variable in `credentials` can only be set in a profile.
   */
  readonly alternatives?: readonly (readonly string[])[];
  /**
   * Config a new profile starts with, such as a default image, so the first create works without
   * extra flags. Hosts write these into profiles they create; a person can still change them.
   */
  readonly defaults?: Readonly<Record<string, Json>>;
  /** A page explaining this provider's setup. */
  readonly docs?: string;
};

const SetupEnvName = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/);

const SetupUrl = z.url({ protocol: /^https$/ }).max(2048);

const SetupValue = z.strictObject({
  env: SetupEnvName,
  description: z.string().min(1).max(500).optional(),
  url: SetupUrl.optional(),
});

const SetupKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);

const AdapterSetupSchema = z.strictObject({
  credentials: z.record(SetupKey, SetupValue),
  config: z
    .record(
      SetupKey,
      SetupValue.extend({
        required: z.boolean().optional(),
        choices: z.array(z.string().min(1).max(128)).max(64).optional(),
      }),
    )
    .optional(),
  alternatives: z.array(z.array(SetupKey).min(1).max(16)).min(2).max(16).optional(),
  defaults: z.record(SetupKey, z.json()).optional(),
  docs: SetupUrl.optional(),
});

export type AdapterDefinition<C extends z.ZodType, K extends z.ZodType, S = AdapterSession> = {
  readonly name: string;
  readonly displayName?: string;
  /** Environment variables and help for setting the adapter up without code. */
  readonly setup?: AdapterSetup;
  readonly config: C;
  readonly credentials: K;
  readonly connect: (input: {
    config: z.output<C>;
    credentials: z.output<K>;
    host: HostContext;
  }) => Promise<S>;
};

export type PolicyAdapterDefinition<
  C extends z.ZodType,
  K extends z.ZodType,
  P extends z.ZodType<Json>,
  S = AdapterSession,
> = Omit<AdapterDefinition<C, K, S>, "connect"> & {
  readonly policy: { readonly schema: P; readonly default: z.output<P> };
  readonly connect: (input: {
    config: z.output<C>;
    credentials: z.output<K>;
    host: HostContext<z.output<P>>;
  }) => Promise<S>;
  withPolicy(value: z.input<P>): PolicyAdapterDefinition<C, K, P, S>;
};

const ProviderName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);

export function defineAdapter<
  C extends z.ZodType,
  K extends z.ZodType,
  P extends z.ZodType<Json>,
  Cmd extends Command["kind"],
  CT extends Json,
  CP = CreateInput,
  DP = Sandbox,
  EP = ExecInput,
  WP = FileWriteInput,
>(
  definition: Omit<
    PolicyAdapterDefinition<C, K, P, AdapterSession<CP, DP, EP, WP, Cmd, CT>>,
    "withPolicy"
  >,
): PolicyAdapterDefinition<C, K, P, AdapterSession<CP, DP, EP, WP, Cmd, CT>>;
export function defineAdapter<
  C extends z.ZodType,
  K extends z.ZodType,
  Cmd extends Command["kind"],
  CT extends Json,
  CP = CreateInput,
  DP = Sandbox,
  EP = ExecInput,
  WP = FileWriteInput,
>(
  definition: AdapterDefinition<C, K, AdapterSession<CP, DP, EP, WP, Cmd, CT>>,
): AdapterDefinition<C, K, AdapterSession<CP, DP, EP, WP, Cmd, CT>>;
export function defineAdapter(
  definition: AdapterDefinition<z.ZodType, z.ZodType> & {
    policy?: { schema: z.ZodType; default: Json };
  },
) {
  ProviderName.parse(definition.name);

  if (definition.setup) AdapterSetupSchema.parse(definition.setup);

  if (!definition.policy) return Object.freeze(definition);

  // SAFETY: parseBoundedSchema validates the default with the declared schema and a JSON bound.
  const parsedDefault = parseBoundedSchema(
    definition.policy.schema,
    definition.policy.default,
    "host policy",
  ) as Json;

  const clone = (policy: Json) =>
    Object.freeze({
      ...definition,
      policy: Object.freeze({ schema: definition.policy!.schema, default: policy }),
      withPolicy(value: Json) {
        // SAFETY: parseBoundedSchema validates the replacement policy with the declared schema and a JSON bound.
        return clone(parseBoundedSchema(definition.policy!.schema, value, "host policy") as Json);
      },
    });

  return clone(parsedDefault);
}

export function isOutcome(value: unknown): value is Pending | Unknown | Rejected {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- A provider result is untrusted until its private outcome brand is checked.
  return typeof value === "object" && value !== null && outcomeBrand in value;
}

export function outcomeKind(
  value: Pending | Unknown | Rejected,
): "pending" | "unknown" | "rejected" {
  return value[outcomeBrand];
}

function boundedToken(value: Json, schema: z.ZodType<Json>): Json {
  const token = parseBoundedSchema(schema, value, "recovery token");

  if (new TextEncoder().encode(JSON.stringify(token)).length > 4096)
    throw new AdapterError("INVALID_ARGUMENT", "Recovery token exceeds 4096 bytes");

  return token;
}

export function createAttemptContext(
  input: Pick<AttemptContext, "operationId" | "submissionId" | "invocationKey" | "signal"> & {
    onCheckpoint?: (token: Json) => Promise<void>;
  },
  tokenSchema?: z.ZodType<Json>,
): AttemptContext {
  return {
    operationId: input.operationId,
    submissionId: input.submissionId,
    invocationKey: input.invocationKey,
    signal: input.signal,
    checkpoint: async (token) => {
      try {
        if (!tokenSchema)
          throw new AdapterError("INVALID_ARGUMENT", "Checkpoint requires declared recovery");
        const checked = boundedToken(token, tokenSchema);
        await input.onCheckpoint?.(structuredClone(checked));
      } catch {
        throw new AdapterCheckpointError();
      }
    },
    pending: (token, options) => {
      if (!tokenSchema)
        throw new AdapterError("INVALID_ARGUMENT", "Pending requires a declared recovery token");
      const pollAfterMs = options?.pollAfterMs;

      if (
        pollAfterMs !== undefined &&
        (!Number.isSafeInteger(pollAfterMs) || pollAfterMs < 0 || pollAfterMs > 86_400_000)
      )
        throw new AdapterError("INVALID_ARGUMENT", "Invalid observation delay");

      const checkedToken = boundedToken(token, tokenSchema);

      if (pollAfterMs === undefined) return { [outcomeBrand]: "pending", token: checkedToken };

      return { [outcomeBrand]: "pending", token: checkedToken, pollAfterMs };
    },
    reject: (code, message) => {
      const checkedCode = AdapterErrorCodeSchema.safeParse(code);
      const checkedMessage = OutcomeTextSchema.safeParse(message);

      if (!checkedCode.success || !checkedMessage.success)
        throw new AdapterError("INVALID_ARGUMENT", "Invalid rejection outcome");

      return { [outcomeBrand]: "rejected", code: checkedCode.data, message: checkedMessage.data };
    },
    unknown: (reason, outcome) => {
      const checkedReason = OutcomeTextSchema.safeParse(reason);

      if (!checkedReason.success)
        throw new AdapterError("INVALID_ARGUMENT", "Invalid unknown outcome");

      const checkedOutcome =
        outcome === undefined ? undefined : OperationOutcome.safeParse(outcome);

      if (checkedOutcome && !checkedOutcome.success)
        throw new AdapterError("INVALID_ARGUMENT", "Invalid operation outcome");

      return {
        [outcomeBrand]: "unknown",
        reason: checkedReason.data,
        outcome: checkedOutcome?.data,
      };
    },
  };
}

export function createObserveContext(
  input: ReadContext,
  tokenSchema?: z.ZodType<Json>,
): ObserveContext {
  const attempt = createAttemptContext(
    { operationId: "", submissionId: "", invocationKey: "", signal: input.signal },
    tokenSchema,
  );

  return { ...input, pending: attempt.pending, unknown: attempt.unknown };
}

export type OperationParts<I, V, P, T extends Json, S extends RecoveryResource | undefined> = {
  prepare?: (input: I, ctx: ReadContext) => Promise<P>;
  submit: (input: P, ctx: AttemptContext<T>) => Promise<V | Pending | Unknown | Rejected>;
  observe?: (
    attempt: RecoveryAttempt<T, S>,
    ctx: ObserveContext<T>,
  ) => Promise<V | Pending | Unknown | null>;
  continue?: (
    attempt: RecoveryAttempt<T, S>,
    ctx: AttemptContext<T>,
  ) => Promise<V | Pending | Unknown | Rejected>;
  recovery?: { version: number; token: z.ZodType<T> };
};

export function operationParts<I, V, P, T extends Json, S extends RecoveryResource | undefined>(
  mutation: Mutation<I, V, P, T, S>,
): OperationParts<I, V, P, T, S> {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Mutation is the declared function-or-object union; this selects its function branch.
  if (typeof mutation === "function")
    return {
      submit: mutation,
    };

  return mutation;
}

const ScopeSchema = z.strictObject({
  authority: z.strictObject({
    kind: z.string().min(1).max(64),
    id: z.string().min(1).max(512),
  }),
  partition: z
    .record(z.string().min(1).max(64), z.string().max(2048))
    .refine((value) => Object.keys(value).length <= 32, "Scope partition has too many fields"),
});

const JsonSchema = z.json();

const MAX_CONFIG_BYTES = 65_536;

function freezeJson<T extends Json>(value: T): Readonly<T> {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- JSON values contain primitives and containers; only containers need recursive freezing.
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }

  return value;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- This is the untrusted configuration boundary; JsonSchema.safeParse validates it below.
function boundedSchemaOutput(value: unknown, label: string): Json {
  const parsed = JsonSchema.safeParse(value);

  if (!parsed.success) throw new AdapterError("INVALID_ARGUMENT", `Invalid ${label}`);
  const encoded = JSON.stringify(parsed.data);

  if (new TextEncoder().encode(encoded).length > MAX_CONFIG_BYTES)
    throw new AdapterError("INVALID_ARGUMENT", `${label} exceeds 65536 bytes`);

  return structuredClone(parsed.data);
}

function redactSchemaFailure(label: string, error: z.ZodError): AdapterError {
  const paths = error.issues.slice(0, 8).map((issue) => issue.path.join(".") || "(root)");

  return new AdapterError("INVALID_ARGUMENT", `Invalid ${label}: ${paths.join(", ")}`);
}

function parseBoundedSchema<S extends z.ZodType>(
  schema: S,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- External adapter config and credentials are checked by schema.safeParse below.
  value: unknown,
  label: string,
): z.output<S> {
  boundedSchemaOutput(value, label);
  let parsed;

  try {
    parsed = schema.safeParse(value);
  } catch {
    throw new AdapterError("INVALID_ARGUMENT", `Invalid ${label}`);
  }

  if (!parsed.success) throw redactSchemaFailure(label, parsed.error);
  boundedSchemaOutput(parsed.data, label);

  return structuredClone(parsed.data);
}

export type AdapterConnection<S> = {
  readonly session: S;
  readonly scope: Scope;
  readonly signal: AbortSignal;
  close(): Promise<void>;
};

export async function connectAdapter<
  C extends z.ZodType,
  K extends z.ZodType,
  S extends { scope: Scope },
>(
  definition: Pick<AdapterDefinition<C, K, S>, "config" | "credentials"> & {
    connect: (input: never) => Promise<S>;
    policy?: { schema: z.ZodType; default: Json };
  },
  input: {
    // Left out when every config field is optional; validated as `{}`.
    config?: z.input<C>;
    credentials: z.input<K>;
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Cleanup callbacks may throw any JavaScript value; diagnostics preserve that value.
    onDiagnostic?: (error: unknown) => void;
    signal?: AbortSignal;
  },
): Promise<AdapterConnection<S>> {
  const config = parseBoundedSchema(definition.config, input.config ?? {}, "configuration");
  const credentials = parseBoundedSchema(definition.credentials, input.credentials, "credentials");
  const controller = new AbortController();
  const releases: (() => void | Promise<void>)[] = [];
  let closed: Promise<void> | undefined;

  // Diagnostics must never replace the initiating setup or release failure.
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Release callbacks may throw arbitrary JavaScript values, preserved only for diagnostics.
  const diagnose = (error: unknown) => {
    try {
      void Promise.resolve(input.onDiagnostic?.(error)).catch(() => {});
    } catch {
      // A diagnostic sink is observational only.
    }
  };

  const releaseOne = async (release: () => void | Promise<void>) => {
    try {
      await release();
    } catch (error) {
      diagnose(error);
    }
  };

  const close = () => {
    if (!closed) {
      // Install the attempt before aborting: abort handlers may register releases.
      closed = Promise.resolve().then(async () => {
        for (const release of releases.splice(0).reverse()) await releaseOne(release);
      });
      controller.abort(input.signal?.aborted ? input.signal.reason : undefined);
    }

    return closed;
  };

  // SAFETY: The declared policy schema has parsed and bounded the host policy default.
  const policy = definition.policy
    ? (parseBoundedSchema(
        definition.policy.schema,
        definition.policy.default,
        "host policy",
      ) as Json)
    : {};

  const host: HostContext = {
    signal: controller.signal,
    policy: freezeJson(policy),
    onClose(release) {
      if (closed) void releaseOne(release);
      else releases.push(release);
    },
  };

  let removeAbort = () => {};

  try {
    if (input.signal?.aborted) throw input.signal.reason;

    const abandoned = new Promise<never>((_resolve, reject) => {
      const abort = () => {
        // Reject first; synchronous adapter abort handlers cannot win settlement.
        reject(input.signal?.reason ?? new DOMException("Connection setup aborted", "AbortError"));
        void close();
      };

      input.signal?.addEventListener("abort", abort, { once: true });
      removeAbort = () => input.signal?.removeEventListener("abort", abort);
    });

    const pending = Promise.resolve().then(() => {
      if (input.signal?.aborted) throw input.signal.reason;

      // SAFETY: connect accepts never only to store heterogeneous adapter definitions; config and credentials were parsed with this definition's schemas above.
      return (
        definition.connect as (input: {
          config: z.output<C>;
          credentials: z.output<K>;
          host: HostContext;
        }) => Promise<S>
      )({ config, credentials, host });
    });

    const session = await Promise.race([pending, abandoned]);

    // Promise.race adoption and this continuation are separate microtasks.
    // Cancellation may have released resources after the session won the race.
    if (input.signal?.aborted) throw input.signal.reason;

    const defaults = z
      .object({
        defaultNetworkPolicy: z.string().min(1).max(128).optional(),
        supports: z.object({ network: z.array(z.string()).optional() }).optional(),
        networkPolicyAliases: z
          .record(z.string().min(1).max(128), z.string().min(1).max(128))
          .optional(),
      })
      .safeParse(session);

    if (!defaults.success)
      throw new AdapterError("INVALID_ARGUMENT", "Invalid adapter default network policy");

    // A connection can still inspect/reopen/clean up when create eligibility is
    // unavailable. Resolve the default here; check support at each operation. An adapter
    // that declares none defaults to `internet`, or to its only policy when it has one.
    const offered = defaults.data.supports?.network ?? [];
    const only = offered.length === 1 ? offered[0] : undefined;
    const defaultNetworkPolicy = defaults.data.defaultNetworkPolicy ?? only;

    if (defaultNetworkPolicy !== undefined) {
      Object.defineProperty(session, "defaultNetworkPolicy", {
        value: defaultNetworkPolicy,
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }

    if (defaults.data.networkPolicyAliases !== undefined) {
      Object.defineProperty(session, "networkPolicyAliases", {
        value: Object.freeze({ ...defaults.data.networkPolicyAliases }),
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }

    const scope = ScopeSchema.safeParse(session.scope);

    if (!scope.success) throw new AdapterError("INVALID_ARGUMENT", "Invalid verified scope");
    const detached = structuredClone(scope.data);
    Object.freeze(detached.authority);
    Object.freeze(detached.partition);
    Object.freeze(detached);

    return { session, scope: detached, signal: controller.signal, close };
  } catch (error) {
    // Cleanup continues locally; a failed/hung hook cannot hold setup failure open.
    void close();
    throw error;
  } finally {
    removeAbort();
  }
}

export { prepareOperation, submitOperation, observeOperation, continueOperation } from "./runtime";

export type {
  OperationKind,
  OperationInput,
  PreparedOperation,
  RuntimeResult,
  RuntimeSession,
} from "./runtime";

export function validateAdapterConfiguration<C extends z.ZodType, K extends z.ZodType>(
  definition: Pick<AdapterDefinition<C, K>, "config" | "credentials">,
  input: { configuration: unknown; credentials: unknown },
) {
  return {
    configuration: parseBoundedSchema(definition.config, input.configuration, "configuration"),
    credentials: parseBoundedSchema(definition.credentials, input.credentials, "credentials"),
  };
}

export {
  ExecCommand,
  ExecRequest,
  CreateSandboxInput,
  SafeError,
  MAX_EXEC_STDIN_BYTES,
} from "./portable";

export * from "./state";

export { bindAdapter, type BoundAdapter } from "./bound";

export type OciImage = { kind: "oci"; value: string };

export type ImageInput =
  | {
      kind: "prepared";
      value: string;
      binding?: { provider: string; scope: Scope };
    }
  | OciImage;
