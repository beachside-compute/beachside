import { z } from "zod";
import { secretsProblem } from "./secrets";
import { AdapterError } from "./errors";
import { IdleActivity, IdleSupport, idleProblem } from "./idle";
import { LifetimeLimits, lifetimeProblem } from "./lifetime";
import { SshCapabilitiesSchema, type SshCapabilities } from "./ssh";
import type { CreateInput, ReadContext, RuntimeSession, Sandbox } from "./index";

export const ResourceKind = z.enum([
  "sandbox",
  "image",
  "snapshot",
  "volume",
  "volume-version",
  "mount",
  "session",
]);

export type ResourceKind = z.infer<typeof ResourceKind>;

/**
 * What a snapshot or suspension keeps. Adapters accept these in setup (`snapshots.preserve`,
 * `lifecycle.suspension.preserve`) and report them in profiles; the plain strings stay valid.
 */
export const Preserve = {
  FILESYSTEM: "filesystem",
  FILESYSTEM_AND_MEMORY: "filesystem+memory",
} as const;

export type Preserve = (typeof Preserve)[keyof typeof Preserve];

export const PreserveSchema = z.enum([Preserve.FILESYSTEM, Preserve.FILESYSTEM_AND_MEMORY]);

export const ResourceScope = z.strictObject({
  authority: z.strictObject({ kind: z.string().min(1).max(64), id: z.string().min(1).max(512) }),
  partition: z
    .record(z.string().min(1).max(64), z.string().max(2048))
    .refine((value) => Object.keys(value).length <= 32),
});

export const ResourceReference = z.strictObject({
  version: z.literal(1),
  kind: ResourceKind,
  provider: z.string().min(1).max(128),
  scope: ResourceScope,
  nativeId: z.string().min(1).max(512),
  // Required evidence when the adapter's native locator can be reused; never synthesized.
  generation: z.string().min(1).max(512).optional(),
  ownership: z.enum(["borrowed", "verified-created", "unknown"]),
  /** Historical observations retained by the application; never provider authorization. */
  history: z
    .json()
    .refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= 4096)
    .optional(),
  /** Legacy receipt data; new historical observations use history. */
  receipt: z.string().min(1).max(4096).optional(),
});

export type ResourceReference<K extends ResourceKind = ResourceKind> = Omit<
  z.infer<typeof ResourceReference>,
  "kind"
> & { kind: K };

export function validateResourceReference<K extends ResourceKind>(
  reference: ResourceReference<K>,
): ResourceReference<K> {
  const parsed = ResourceReference.safeParse(reference);

  if (!parsed.success) throw new AdapterError("INVALID_ARGUMENT", "Invalid resource reference");

  // SAFETY: strict parsing preserves the caller's validated resource kind.
  return structuredClone(parsed.data) as ResourceReference<K>;
}

export function assertResourceScope(
  reference: ResourceReference,
  binding: {
    provider: string;
    scope: z.infer<typeof ResourceScope>;
  },
): void {
  const ref = validateResourceReference(reference);
  const scope = ResourceScope.parse(binding.scope);

  const canonical = (value: z.infer<typeof ResourceScope>) =>
    JSON.stringify([
      value.authority.kind,
      value.authority.id,
      Object.entries(value.partition).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ]);

  if (ref.provider !== binding.provider || canonical(ref.scope) !== canonical(scope))
    throw new AdapterError("CONFLICT", "Resource belongs to a different verified binding");
}

/** Compare known native identity, including generation; ownership is evidence, not identity. */
export function assertResourceIdentity(
  actual: ResourceReference,
  expected: ResourceReference,
): void {
  const ref = validateResourceReference(actual);
  const target = validateResourceReference(expected);
  assertResourceScope(ref, target);

  if (
    ref.kind !== target.kind ||
    ref.nativeId !== target.nativeId ||
    ref.generation !== target.generation
  )
    throw new AdapterError("CONFLICT", "Resource identity or generation differs");
}

export type Support<T> =
  | { status: "supported"; value: T }
  | { status: "unsupported"; reason: string }
  | { status: "unavailable"; reason: string }
  | { status: "unknown"; reason: string };

export const SnapshotRequirements = z.strictObject({
  preserve: PreserveSchema.optional(),
  maxInterruption: z.enum(["none", "pause", "stop", "terminate"]).optional(),
  sourceAfter: z.enum(["unchanged", "stopped", "destroyed"]).optional(),
  consistency: z.enum(["crash-consistent", "caller-quiesced"]).optional(),
});

export type SnapshotRequirements = z.infer<typeof SnapshotRequirements>;

/** User labels on a snapshot, set at capture where the adapter supports them. */
export const SnapshotLabels = z
  .record(z.string().min(1).max(64), z.string().max(256))
  .refine((labels) => Object.keys(labels).length <= 32, "At most 32 snapshot labels");

export const SnapshotRequest = z.strictObject({
  requirements: SnapshotRequirements.optional(),
  /** Labels to set on the snapshot; rejected before an effect where the adapter has none. */
  labels: SnapshotLabels.optional(),
  consistency: z.literal("caller-quiesced").optional(),
  retention: z
    .strictObject({
      minimumSeconds: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      cleanupAfterSeconds: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .refine(
      (value) =>
        value.minimumSeconds === undefined ||
        value.cleanupAfterSeconds === undefined ||
        value.cleanupAfterSeconds >= value.minimumSeconds,
    )
    .optional(),
});

export type SnapshotRequest = z.infer<typeof SnapshotRequest>;

export const SandboxState = z.enum([
  "creating",
  "running",
  "stopped",
  "suspended",
  "restoring",
  "destroying",
  "destroyed",
  "unknown",
]);

export type SandboxState = z.infer<typeof SandboxState>;

const UnknownFact = z.strictObject({ status: z.literal("unknown"), reason: z.string().min(1) });

export const SandboxInfoSchema = z.strictObject({
  reference: ResourceReference.extend({ kind: z.literal("sandbox") }).nullable(),
  state: SandboxState,
  nativeState: z.string().nullable(),
  observedAt: z.iso.datetime({ offset: true }),
  expires: z.discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("known"),
      at: z.iso.datetime({ offset: true }),
      action: z.enum(["destroy", "suspend"]),
      scope: z.enum(["running-session", "sandbox"]),
    }),
    z.strictObject({ status: z.literal("none") }),
    UnknownFact,
  ]),
  idleStop: z.discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("known"),
      value: z
        .strictObject({
          seconds: z.number().nonnegative().finite(),
          action: z.enum(["stop", "suspend"]),
          /** A request to a preview URL wakes the sandbox from this stop. */
          wakesOnRequest: z.boolean().optional(),
          /** What resets the timer, when the provider reports it. */
          activity: z.array(IdleActivity).max(3).optional(),
        })
        .nullable(),
    }),
    UnknownFact,
  ]),
  retention: z.discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("known"),
      value: z.strictObject({
        autoDeleteAfterStoppedSeconds: z.number().nonnegative().finite().nullable(),
      }),
    }),
    UnknownFact,
  ]),
  execution: z.discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("known"),
      value: z.strictObject({ nativeId: z.string().min(1) }),
    }),
    UnknownFact,
  ]),
  /** Observations recorded before sizes were reported carry no resources fact. */
  resources: z
    .discriminatedUnion("status", [
      z.strictObject({
        status: z.literal("known"),
        value: z.strictObject({
          vcpus: z.number().positive().finite(),
          memoryMiB: z.number().int().positive(),
        }),
      }),
      UnknownFact,
    ])
    .optional(),
});

export const SnapshotProfile = z.strictObject({
  id: z.string().min(1).max(128),
  preserve: PreserveSchema,
  sourceStates: z.array(SandboxState).min(1).max(8),
  interruption: z.enum(["none", "pause", "stop", "terminate"]),
  sourceAfter: z.enum(["unchanged", "stopped", "destroyed"]),
  connections: z.enum(["preserved", "dropped", "unknown"]),
  consistency: z.enum(["crash-consistent", "caller-quiesced", "unknown"]),
  restoreExecution: z.enum(["fresh", "resume"]),
  mountHandling: z.enum(["none", "excluded", "unknown"]),
  minimumRetentionSeconds: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});

export type SnapshotProfile = z.infer<typeof SnapshotProfile>;

export const MountSpec = z.strictObject({
  volume: ResourceReference.refine((ref) => ref.kind === "volume"),
  path: z
    .string()
    .min(2)
    .max(4096)
    .refine(
      (path) =>
        path.startsWith("/") &&
        !path.includes("\0") &&
        !path.includes("//") &&
        !path.endsWith("/") &&
        !path.split("/").some((part) => part === "." || part === "..") &&
        !["proc", "sys", "dev", "boot", "etc", "bin", "sbin", "lib", "lib64"].includes(
          path.split("/")[1]!,
        ),
    ),
  access: z.enum(["read-write", "read-only"]).default("read-write"),
  subpath: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (path) =>
        !path.startsWith("/") &&
        !path.includes("\0") &&
        !path.includes("//") &&
        !path.split("/").some((part) => part === "." || part === ".."),
    )
    .optional(),
});

export type MountSpec = z.infer<typeof MountSpec>;

export const VolumeCreateInput = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
});

export type VolumeCreateInput = z.infer<typeof VolumeCreateInput>;

export const VolumeInfo = z.strictObject({
  reference: ResourceReference.refine((ref) => ref.kind === "volume"),
  name: z.string().min(1).max(128),
  state: z.enum(["creating", "ready", "deleting", "unknown"]),
  filesystem: z.enum(["object-backed", "block-backed"]),
  visibility: z.enum(["immediate", "unknown"]),
  durability: z.literal("unknown"),
  locking: z.literal("unknown"),
  rename: z.literal("unknown"),
  conflicts: z.enum(["last-writer-wins", "unknown"]),
});

export type VolumeInfo = z.infer<typeof VolumeInfo>;

export const RestoreRequest = z.strictObject({
  networkPolicy: z.string().min(1).max(128),
  requireIndependentLifecycle: z.boolean().optional(),
  resources: z
    .strictObject({
      vcpu: z.number().int().positive().optional(),
      memoryMiB: z.number().int().positive().optional(),
      diskMiB: z.number().int().positive().optional(),
    })
    .optional(),
  mounts: z.array(MountSpec).max(32).optional(),
  /** Sandbox-wide environment for the restored sandbox; the runtime checks it like create env. */
  env: z.record(z.string(), z.string()).optional(),
  labels: z.record(z.string().min(1).max(64), z.string().max(256)).optional(),
  /** This sandbox's lifetime, replacing the adapter setup's. */
  lifetimeSeconds: z.number().int().positive().safe().optional(),
});

export type RestoreRequest = z.infer<typeof RestoreRequest>;

/** The create options a restore applies; anything else rejects before an effect. */
export const RestoreOptions = z.strictObject({
  env: z.boolean().optional(),
  labels: z.boolean().optional(),
  lifetime: LifetimeLimits.optional(),
});

export type RestoreOptions = z.infer<typeof RestoreOptions>;

/** Why a restore request asks for an option this adapter does not apply, or null. */
export function restoreOptionProblem(
  options: RestoreOptions | undefined,
  request: Pick<RestoreRequest, "env" | "labels" | "lifetimeSeconds">,
): string | null {
  if (request.env && Object.keys(request.env).length && !options?.env)
    return "Restore-time environment variables are unsupported by this adapter";

  if (request.labels && Object.keys(request.labels).length && !options?.labels)
    return "Restore-time labels are unsupported by this adapter";

  if (request.lifetimeSeconds !== undefined && !options?.lifetime)
    return "A restore-time lifetime is unsupported by this adapter";

  return lifetimeProblem(options?.lifetime, request.lifetimeSeconds);
}

export const SnapshotInfo = z.strictObject({
  reference: ResourceReference.refine((ref) => ref.kind === "snapshot"),
  preserve: PreserveSchema.nullable(),
  restoreExecution: z.enum(["fresh", "resume"]).nullable(),
  consistency: z.enum(["crash-consistent", "caller-quiesced", "unknown"]),
  source: z
    .strictObject({ id: z.string().min(1).max(512), class: z.string().min(1).max(128) })
    .nullable(),
  state: z.enum(["creating", "ready", "deleting", "unknown"]),
  createdAt: z.iso.datetime().nullable(),
  expiration: z.literal("unknown"),
  excludedPaths: z.array(z.string().max(4096)).max(128).nullable(),
  mounts: z.array(MountSpec).max(32),
  mountHandling: z.enum(["none", "unknown", "excluded"]),
  restore: z.strictObject({
    networkPolicies: z.array(z.string()).max(32),
    resources: z.boolean(),
    mounts: z.boolean(),
    independentLifecycle: z.boolean(),
  }),
  dependencies: z.array(ResourceReference).max(128),
  nativeDependencies: z
    .array(z.strictObject({ kind: z.string().min(1).max(128), id: z.string().min(1).max(512) }))
    .max(128)
    .nullable(),
  /** User labels the provider returned, adapter markers removed; null or absent when it keeps none. */
  labels: z
    .record(z.string().min(1).max(256), z.string().max(1024))
    .refine((labels) => Object.keys(labels).length <= 64, "At most 64 listed labels")
    .nullable()
    .optional(),
});

export type SnapshotInfo = z.infer<typeof SnapshotInfo>;

export const SnapshotCaptureInput = z.strictObject({
  sandbox: z.strictObject({
    id: z.string().min(1).max(512),
    reference: ResourceReference.extend({ kind: z.literal("sandbox") }).optional(),
  }),
  request: SnapshotRequest,
  expectation: z.strictObject({ profile: SnapshotProfile, sourceState: SandboxState }).optional(),
});

export type SnapshotCaptureInput = z.infer<typeof SnapshotCaptureInput>;

export const SnapshotCaptureValue = z.strictObject({
  snapshot: SnapshotInfo,
  capture: z.strictObject({
    preserve: SnapshotProfile.shape.preserve,
    interruption: SnapshotProfile.shape.interruption,
    restoreExecution: SnapshotProfile.shape.restoreExecution,
  }),
  source: z.strictObject({
    state: SandboxState,
    connections: SnapshotProfile.shape.connections,
    observedAt: z.iso.datetime().optional(),
  }),
  retainedResources: z.array(ResourceReference).max(128),
});

export type SnapshotCaptureValue = z.infer<typeof SnapshotCaptureValue>;

/** Known native results accompanying an incomplete operation; never dispatch authority. */
export const OperationOutcome = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("create"),
    status: z.literal("partial"),
    sandbox: ResourceReference.extend({ kind: z.literal("sandbox") }),
    setup: z.strictObject({
      expiry: z.enum(["acknowledged", "unconfirmed"]),
      readiness: z.enum(["acknowledged", "unconfirmed"]),
    }),
  }),
  z.strictObject({
    kind: z.literal("snapshot_restore"),
    status: z.literal("unknown"),
    sandbox: ResourceReference.extend({ kind: z.literal("sandbox") }).optional(),
    mounts: z.array(MountSpec).max(32),
  }),
  z.strictObject({
    kind: z.literal("sandbox_fork"),
    status: z.literal("unknown"),
    /** The fork, when the provider named it before its outcome became uncertain. */
    sandbox: ResourceReference.extend({ kind: z.literal("sandbox") }).optional(),
  }),
  z
    .strictObject({
      kind: z.literal("sandbox_suspend"),
      status: z.enum(["completed", "partial", "unknown"]),
      reference: ResourceReference.extend({ kind: z.literal("sandbox") }),
      acknowledged: z.boolean(),
      preserve: PreserveSchema.optional(),
      processes: z.enum(["terminated", "preserved"]).optional(),
      connections: z.enum(["dropped", "preserved"]).optional(),
      observation: SandboxInfoSchema.nullable(),
    })
    .refine((v) =>
      v.acknowledged
        ? !!v.preserve &&
          !!v.processes &&
          !!v.connections &&
          (v.status === "partial" ||
            (v.status === "completed" &&
              !!v.observation &&
              ["stopped", "suspended"].includes(v.observation.state)))
        : !v.preserve && !v.processes && !v.connections && v.status === "unknown",
    ),
  z
    .strictObject({
      kind: z.literal("sandbox_resume"),
      status: z.enum(["completed", "partial", "unknown"]),
      reference: ResourceReference.extend({ kind: z.literal("sandbox") }),
      acknowledged: z.boolean(),
      observation: SandboxInfoSchema.nullable(),
      execution: z.enum(["fresh", "resumed", "unknown"]).optional(),
      executionIdentity: SandboxInfoSchema.shape.execution.optional(),
      connections: z.enum(["dropped", "preserved", "unknown"]).optional(),
    })
    .refine((v) =>
      v.acknowledged
        ? v.status === "partial" ||
          (v.status === "completed" &&
            v.observation?.state === "running" &&
            !!v.execution &&
            !!v.executionIdentity &&
            !!v.connections)
        : v.status === "unknown",
    ),
  z.strictObject({
    kind: z.literal("sandbox_renew"),
    status: z.literal("unknown"),
    reference: ResourceReference.extend({ kind: z.literal("sandbox") }),
    requested: z.strictObject({ forSeconds: z.number().int().positive().safe() }),
    observation: SandboxInfoSchema.nullable(),
  }),
  z
    .strictObject({
      kind: z.literal("snapshot_capture"),
      status: z.enum(["partial", "unknown"]),
      snapshot: ResourceReference.extend({ kind: z.literal("snapshot") }).optional(),
      capture: SnapshotCaptureValue.shape.capture.optional(),
      source: SnapshotCaptureValue.shape.source.optional(),
      restart: z
        .strictObject({ status: z.enum(["failed", "uncertain", "not-submitted"]) })
        .optional(),
    })
    .refine(
      (outcome) =>
        (outcome.status !== "partial" && outcome.restart?.status !== "failed") ||
        (!!outcome.snapshot && !!outcome.capture),
      "Confirmed partial capture requires a snapshot identity and capture result",
    )
    .refine(
      (outcome) => outcome.restart?.status !== "failed" || outcome.status === "partial",
      "A definitive restart failure requires a partial capture outcome",
    ),
  z.strictObject({
    kind: z.literal("destroy"),
    status: z.literal("unknown"),
    retainedVolumes: z.array(ResourceReference.extend({ kind: z.literal("volume") })),
  }),
]);

export type OperationOutcome = z.infer<typeof OperationOutcome>;

export const SnapshotRestoreInput = z.strictObject({
  snapshot: ResourceReference.refine((ref) => ref.kind === "snapshot"),
  request: RestoreRequest,
});

export type SnapshotRestoreInput = z.infer<typeof SnapshotRestoreInput>;

/** What a fork sets beyond what it inherits from its source sandbox. */
export const ForkRequest = z.strictObject({
  labels: z.record(z.string().min(1).max(64), z.string().max(256)).optional(),
  /** The fork's lifetime, replacing the adapter setup's. */
  lifetimeSeconds: z.number().int().positive().safe().optional(),
});

export type ForkRequest = z.infer<typeof ForkRequest>;

export const SandboxForkInput = z.strictObject({
  sandbox: z.strictObject({
    id: z.string().min(1).max(512),
    reference: ResourceReference.extend({ kind: z.literal("sandbox") }),
  }),
  request: ForkRequest,
});

export type SandboxForkInput = z.infer<typeof SandboxForkInput>;

/** How a native fork copies its source; there is no snapshot-and-restore fallback. */
export const ForkCapabilities = z.strictObject({
  preserve: PreserveSchema,
  /** What the source goes through while the fork is taken; it keeps running afterwards. */
  interruption: z.enum(["none", "pause"]),
  /** `resume`: the fork continues the source's processes; `fresh`: it boots from the copied disk. */
  execution: z.enum(["fresh", "resume"]),
  /** false: the provider keeps the source until its forks are gone, so destroying it only stops it. */
  independentLifecycle: z.boolean(),
  /** Create options a fork applies; others reject before any effect. */
  options: z.strictObject({
    labels: z.boolean().optional(),
    lifetime: LifetimeLimits.optional(),
  }),
});

export type ForkCapabilities = z.infer<typeof ForkCapabilities>;

/** Why a fork request asks for an option this adapter does not apply, or null. */
export function forkOptionProblem(
  options: ForkCapabilities["options"] | undefined,
  request: ForkRequest,
): string | null {
  if (request.labels && Object.keys(request.labels).length && !options?.labels)
    return "Fork labels are unsupported by this adapter";

  if (request.lifetimeSeconds !== undefined && !options?.lifetime)
    return "A fork lifetime is unsupported by this adapter";

  return lifetimeProblem(options?.lifetime, request.lifetimeSeconds);
}

export const ArtifactDeletionResult = z.strictObject({
  deleted: z.literal(true),
  reference: ResourceReference,
});

export type ArtifactDeletionResult = z.infer<typeof ArtifactDeletionResult>;

/** A prepared image observed on the provider; the native ID is the `Image.prepared()` value. */
export const ImageInfo = z.strictObject({
  reference: ResourceReference.refine((ref) => ref.kind === "image"),
  state: z.enum(["creating", "ready", "deleting", "unknown"]),
  createdAt: z.iso.datetime().nullable(),
  /** OCI source the provider recorded for the build; null when unknown or not built from OCI. */
  source: z.strictObject({ kind: z.literal("oci"), value: z.string().min(1).max(1024) }).nullable(),
  visibility: z.enum(["private", "public", "unknown"]),
  /** Known native resources using this image; null when they could not be verified. */
  nativeDependencies: z
    .array(z.strictObject({ kind: z.string().min(1).max(128), id: z.string().min(1).max(512) }))
    .max(128)
    .nullable(),
});

export type ImageInfo = z.infer<typeof ImageInfo>;

export const MountCapabilities = z.strictObject({
  timing: z.literal("create"),
  access: z
    .array(z.enum(["read-write", "read-only"]))
    .min(1)
    .max(2),
  subpaths: z.boolean(),
  versions: z.literal(false),
  durability: z.literal("unknown"),
  compatibility: z.array(z.string()).max(32),
});

export type MountCapabilities = z.infer<typeof MountCapabilities>;

export const RestoreCapabilities = z.strictObject({
  networkPolicies: z.array(z.string()).max(32),
  resources: z.boolean(),
  mounts: z.boolean(),
  independentLifecycle: z.boolean(),
  /** Create options a restore applies; filled from the adapter's restore hook. */
  options: RestoreOptions.optional(),
});

export type RestoreCapabilities = z.infer<typeof RestoreCapabilities>;

export const VolumeCapabilities = z.strictObject({
  create: z.boolean(),
  inspect: z.boolean(),
  list: z.boolean(),
  delete: z.boolean(),
});

export type VolumeCapabilities = z.infer<typeof VolumeCapabilities>;

export const InventoryInput = z.strictObject({
  limit: z.number().int().min(1).max(100),
  cursor: z.string().max(4096).optional(),
});

export type InventoryInput = z.infer<typeof InventoryInput>;

/** Labels on a listed sandbox, with the adapter's own markers removed. */
export const ListedLabels = z
  .record(z.string().min(1).max(256), z.string().max(1024))
  .refine((labels) => Object.keys(labels).length <= 64, "At most 64 listed labels");

/**
 * The user labels in a native label or tag map: drops keys the adapter reserves for its own
 * markers, and entries outside the listing bounds, so a foreign tag never fails a whole page.
 */
export function listedLabels(
  native: Record<string, string> | undefined,
  reserved: (key: string) => boolean,
): Record<string, string> {
  const entries = Object.entries(native ?? {}).filter(
    ([key, value]) =>
      !reserved(key) && key.length >= 1 && key.length <= 256 && value.length <= 1024,
  );

  return Object.fromEntries(entries.slice(0, 64));
}

/** An ISO creation time from native milliseconds or a date, or null when it is not usable. */
export function listedTime(value: number | string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);

  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * One listed sandbox. `reference` is the same verified reference `reopen` accepts, or null when the
 * adapter cannot rebuild it from native evidence (for example, missing creation markers or no
 * reopen support). Never synthesize ownership, generation or creation correlation for a listing.
 *
 * `labels` are the user labels the provider returned (null when it records none), and `createdAt`
 * is the provider's own creation time (null when it reports none). Both come from native evidence
 * only; omitting them means the same as null.
 */
export const SandboxListItem = z.strictObject({
  id: z.string().min(1).max(512),
  state: SandboxState,
  reference: ResourceReference.extend({ kind: z.literal("sandbox") }).nullable(),
  labels: ListedLabels.nullable().optional(),
  createdAt: z.iso.datetime().nullable().optional(),
});

export type SandboxListItem = Omit<z.infer<typeof SandboxListItem>, "reference"> & {
  reference: SandboxReference | null;
};

/** A bounded page of listed sandboxes and the scope the listing covers. */
export type SandboxListPage = {
  items: SandboxListItem[];
  nextCursor?: string;
  coverage: "provider-scope" | "managed";
};

export const DestroyInput = z.strictObject({
  id: z.string().min(1).max(512),
  reference: ResourceReference.extend({ kind: z.literal("sandbox") }).optional(),
  storage: z.enum(["require-durable", "allow-unconfirmed"]).optional(),
});

export type DestroyInput = z.infer<typeof DestroyInput>;

export const MountDurability = z.strictObject({
  volume: ResourceReference,
  path: z.string(),
  status: z.enum(["durable", "unconfirmed"]),
});

export const SnapshotSupport = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("supported"),
    value: z.strictObject({
      profiles: z.array(SnapshotProfile).max(128),
      defaultProfileId: z.string().min(1).max(128),
      /** Whether capture sets user labels on the snapshot. */
      labels: z.boolean().optional(),
    }),
  }),
  ...(["unsupported", "unavailable", "unknown"] as const).map((status) =>
    z.strictObject({ status: z.literal(status), reason: z.string().min(1).max(1024) }),
  ),
]);

export type SnapshotPlan = {
  profile: SnapshotProfile;
  sourceState: SandboxState;
  retention: { minimumSeconds: number | null; cleanup: "manual" };
  restoreRestrictions: "unknown";
};

export type CreatePlan = {
  image: CreateInput["image"];
  networkPolicy: string;
  snapshot?: SnapshotPlan;
};

export type StateCapabilities = {
  lifecycle: {
    reopen: Support<{}>;
    inspect: Support<{}>;
    suspend: Support<{
      preserve: Preserve;
      processes: "terminated" | "preserved";
      connections: "dropped" | "preserved";
    }>;
    resume: Support<{ sourceStates: SandboxState[]; setsSessionTimeout: boolean }>;
    renew: Support<import("./lifecycle").RenewLimits>;
  };
  snapshots: {
    capture: Support<{ profiles: SnapshotProfile[]; defaultProfileId: string; labels?: boolean }>;
    restore: Support<RestoreCapabilities>;
    inspect: Support<{}>;
    list: Support<{ coverage: "provider-scope" | "managed" }>;
    delete: Support<{}>;
  };
  /** Inspection, inventory and deletion of prepared images on this connection. */
  imageManagement: {
    inspect: Support<{}>;
    list: Support<{ coverage: "provider-scope" | "managed" }>;
    delete: Support<{}>;
  };
  /** Native `box.fork()`; never emulated with a snapshot and restore. */
  fork: Support<ForkCapabilities>;
  volumes: Support<VolumeCapabilities>;
  mounts: Support<MountCapabilities>;
  suspension: Support<{
    preserve: Preserve;
    processes: "terminated" | "preserved";
    connections: "dropped" | "preserved";
  }>;
};

export const unsupportedState = (): Support<never> => ({
  status: "unsupported",
  reason: "Operation is not implemented",
});

function readBeforeDeadline<T>(
  read: (context: ReadContext) => Promise<T>,
  context: ReadContext,
): Promise<T> {
  const controller = new AbortController();
  const signal = AbortSignal.any([context.signal, controller.signal]);

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));

      return;
    }

    let settled = false;

    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      context.signal.removeEventListener("abort", onAbort);
      action();
    };

    const onAbort = () => finish(() => reject(signal.reason));

    const timer = setTimeout(
      () => {
        const error = new AdapterError("TIMEOUT", "Adapter capability deadline exceeded");
        controller.abort(error);
        finish(() => reject(error));
      },
      Math.max(0, context.deadline - Date.now()),
    );

    context.signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => {
        if (signal.aborted) throw signal.reason;

        return read({ ...context, signal });
      })
      .then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
  });
}

export async function stateCapabilities(
  session: RuntimeSession,
  target: { sandbox?: Sandbox; create?: CreateInput },
  context: ReadContext,
): Promise<StateCapabilities> {
  const capture: StateCapabilities["snapshots"]["capture"] =
    session.snapshotCapture && session.snapshotProfiles
      ? SnapshotSupport.parse(
          await readBeforeDeadline(
            (readContext) => session.snapshotProfiles!(structuredClone(target), readContext),
            context,
          ),
        )
      : unsupportedState();

  if (capture.status === "supported" && session.snapshotCapture?.labels)
    capture.value.labels = true;

  const resources = session.resourceCapabilities
    ? await readBeforeDeadline(
        (ctx) => session.resourceCapabilities!(structuredClone(target), ctx),
        context,
      )
    : { restore: unsupportedState(), volumes: unsupportedState(), mounts: unsupportedState() };

  const implemented = (yes: boolean): Support<{}> =>
    yes ? { status: "supported", value: {} } : unsupportedState();

  const suspension =
    session.suspend && session.suspensionCapabilities
      ? await readBeforeDeadline(
          (ctx) => session.suspensionCapabilities!(structuredClone(target), ctx),
          context,
        )
      : unsupportedState();

  return {
    lifecycle: {
      suspend: suspension,
      resume:
        session.resume && session.resumeCapabilities
          ? await readBeforeDeadline(
              (ctx) => session.resumeCapabilities!(structuredClone(target), ctx),
              context,
            )
          : unsupportedState(),
      reopen: implemented(!!session.reopen),
      inspect: implemented(!!session.inspect),
      renew:
        session.renew && session.renewCapabilities
          ? await readBeforeDeadline(
              (ctx) => session.renewCapabilities!(structuredClone(target), ctx),
              context,
            )
          : unsupportedState(),
    },
    snapshots: {
      capture,
      restore:
        session.snapshotRestore && resources.restore.status === "supported"
          ? {
              status: "supported",
              value: { ...resources.restore.value, options: session.snapshotRestore.options ?? {} },
            }
          : session.snapshotRestore
            ? resources.restore
            : unsupportedState(),
      inspect: implemented(!!session.snapshotInspect),
      list: session.snapshotList
        ? session.snapshotListCoverage
          ? { status: "supported", value: { coverage: session.snapshotListCoverage } }
          : { status: "unknown", reason: "Snapshot inventory coverage is not established" }
        : unsupportedState(),
      delete: implemented(!!session.snapshotDelete),
    },
    fork: session.sandboxFork
      ? { status: "supported", value: ForkCapabilities.parse(session.sandboxFork.capabilities) }
      : unsupportedState(),
    imageManagement: {
      inspect: implemented(!!session.imageInspect),
      list: session.imageList
        ? session.imageListCoverage
          ? { status: "supported", value: { coverage: session.imageListCoverage } }
          : { status: "unknown", reason: "Image inventory coverage is not established" }
        : unsupportedState(),
      delete: implemented(!!session.imageDelete),
    },
    volumes:
      resources.volumes.status === "supported"
        ? {
            status: "supported",
            value: {
              create: resources.volumes.value.create && !!session.volumeCreate,
              inspect: resources.volumes.value.inspect && !!session.volumeInspect,
              list: resources.volumes.value.list && !!session.volumeList,
              delete: resources.volumes.value.delete && !!session.volumeDelete,
            },
          }
        : resources.volumes,
    mounts: session.checkMounts ? resources.mounts : unsupportedState(),
    suspension,
  };
}

export function resolveSnapshot(
  support: StateCapabilities["snapshots"]["capture"],
  request: SnapshotRequest,
  state: SandboxState,
): Support<SnapshotPlan> {
  const evidence = SnapshotSupport.safeParse(support);

  if (!evidence.success)
    throw new AdapterError("INVALID_ARGUMENT", "Invalid snapshot capability evidence");
  support = evidence.data;
  const parsed = SnapshotRequest.safeParse(request);

  if (!parsed.success) throw new AdapterError("INVALID_ARGUMENT", "Invalid snapshot requirement");

  if (support.status !== "supported") return support;
  const input = parsed.data;

  if (input.labels && Object.keys(input.labels).length && !support.value.labels)
    return {
      status: "unsupported",
      reason: "Capture-time snapshot labels are unsupported by this adapter",
    };
  const interruption = ["none", "pause", "stop", "terminate"];

  const selected = support.value.profiles.find(
    (profile) => profile.id === support.value.defaultProfileId,
  );

  if (!selected)
    throw new AdapterError("INVALID_ARGUMENT", "Configured snapshot default profile is missing");
  const profile = structuredClone(selected);

  if (input.consistency === "caller-quiesced") profile.consistency = "caller-quiesced";
  const required = input.requirements;

  if (
    (required?.preserve !== undefined && profile.preserve !== required.preserve) ||
    (required?.maxInterruption !== undefined &&
      interruption.indexOf(profile.interruption) > interruption.indexOf(required.maxInterruption))
  )
    return {
      status: "unsupported",
      reason: "Configured default does not satisfy exact capture requirements",
    };

  if (required?.consistency !== undefined && profile.consistency !== required.consistency)
    return {
      status: profile.consistency === "unknown" ? "unknown" : "unsupported",
      reason: "Required capture consistency is not established",
    };

  if (state === "unknown") return { status: "unknown", reason: "Source state is unknown" };

  if (!profile.sourceStates.includes(state))
    return { status: "unavailable", reason: "Configured default cannot capture the source state" };

  if (
    required?.sourceAfter !== undefined &&
    (profile.sourceAfter === "unchanged" ? state : profile.sourceAfter) !==
      (required.sourceAfter === "unchanged" ? state : required.sourceAfter)
  )
    return {
      status: "unsupported",
      reason: "Configured default does not satisfy required source lifecycle",
    };
  const minimum = input.retention?.minimumSeconds ?? 0;

  if (minimum > 0 && profile.minimumRetentionSeconds === undefined)
    return { status: "unknown", reason: "Minimum retention is not established" };

  if (minimum > (profile.minimumRetentionSeconds ?? 0))
    return { status: "unsupported", reason: "Minimum retention cannot be satisfied" };

  return {
    status: "supported",
    value: {
      profile: structuredClone(profile),
      sourceState: state,
      retention: { minimumSeconds: profile.minimumRetentionSeconds ?? null, cleanup: "manual" },
      restoreRestrictions: "unknown",
    },
  };
}

export async function checkCreate(
  session: RuntimeSession,
  input: CreateInput,
  context: ReadContext,
): Promise<Support<CreatePlan>> {
  if (!session.supports.images.includes(input.image.kind))
    return { status: "unsupported", reason: "Requested image is unsupported" };

  if (!session.supports.network.includes(input.networkPolicy))
    return {
      status: "unsupported",
      reason: `Network policy '${input.networkPolicy}' is unsupported by this connection; supported policies: ${session.supports.network.join(", ") || "none"}. Configure a separate connection with the requested policy if the adapter supports it.`,
    };

  if (input.env && Object.keys(input.env).length && !session.supports.createEnv)
    return {
      status: "unsupported",
      reason: "Create-time environment variables are unsupported by this adapter",
    };
  const secrets = secretsProblem(session.supports.secrets, input.secrets);

  if (secrets) return { status: "unsupported", reason: secrets };

  const lifetime = lifetimeProblem(
    session.supports.lifetime,
    input.lifetimeSeconds,
    input.noExpiry,
  );

  if (lifetime) return { status: "unsupported", reason: lifetime };
  const idle = idleProblem(session.supports.idle, input.idleSeconds, input.wakeOnRequest);

  if (idle) return { status: "unsupported", reason: idle };

  // Read-only capability hooks never need (possibly secret) environment values.
  const { env: _env, secrets: _secrets, ...probe } = input;

  if (input.mounts?.length) {
    const mounts = z.array(MountSpec).max(32).parse(input.mounts);

    if (!session.checkMounts)
      return { status: "unsupported", reason: "Create-time mounts are not implemented" };

    const result = await readBeforeDeadline(
      (ctx) => session.checkMounts!({ ...probe, mounts }, ctx),
      context,
    );

    if (result.status !== "supported") return result;
  }

  let snapshot: SnapshotPlan | undefined;

  if (input.requirements?.snapshot) {
    const caps = await stateCapabilities(session, { create: probe }, context);
    const result = resolveSnapshot(caps.snapshots.capture, input.requirements.snapshot, "running");

    if (result.status !== "supported") return result;
    snapshot = result.value;
  }

  const value: CreatePlan = {
    image: structuredClone(input.image),
    networkPolicy: input.networkPolicy,
  };

  if (snapshot) value.snapshot = snapshot;

  return { status: "supported", value };
}

const AbsentSupport = z.strictObject({
  status: z.literal("unsupported"),
  reason: z.string().min(1).max(1024),
});

const supportSchema = <S extends z.ZodType>(value: S) =>
  z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("supported"), value }),
    ...(["unsupported", "unavailable", "unknown"] as const).map((status) =>
      z.strictObject({ status: z.literal(status), reason: z.string().min(1).max(1024) }),
    ),
  ]);

export const DirectCapabilities = z.strictObject({
  lifecycle: z
    .strictObject({
      renew: supportSchema(
        z.strictObject({
          minSeconds: z.number().int().positive().safe(),
          maxSeconds: z.number().int().positive().safe().optional(),
          stepSeconds: z.number().int().positive().safe(),
          scope: z.enum(["sandbox", "running-session"]),
        }),
      ),
      suspend: supportSchema(
        z.strictObject({
          preserve: PreserveSchema,
          processes: z.enum(["terminated", "preserved"]),
          connections: z.enum(["dropped", "preserved"]),
        }),
      ),
      resume: supportSchema(
        z.strictObject({ sourceStates: z.array(SandboxState), setsSessionTimeout: z.boolean() }),
      ),
      reopen: supportSchema(z.strictObject({})),
      inspect: supportSchema(z.strictObject({})),
    })
    .optional(),
  commands: z.array(z.enum(["argv", "shell"])),
  images: z.array(z.enum(["prepared", "oci"])),
  /** `images.build()` turns an OCI image into a prepared one on this connection. */
  imageBuild: z.boolean(),
  network: z.array(z.string()),
  /** `create({ env })` sets sandbox-wide environment variables on this connection. */
  createEnv: z.boolean().optional(),
  /** How `secret(value, { hosts })` is brokered on this connection; null when it cannot be. */
  secrets: z
    .strictObject({
      brokered: z
        .strictObject({
          delivery: z.enum(["placeholder", "header"]),
          basicAuth: z.boolean(),
          wildcardHosts: z.boolean(),
          maxSecrets: z.number().int().nonnegative(),
          shared: z.boolean().optional(),
        })
        .nullable(),
    })
    .optional(),
  /** Per-create `lifecycle.lifetimeSeconds` range on this connection; null when only setup sets it. */
  lifetime: LifetimeLimits.nullable().optional(),
  /** Idle sleep and wake-on-request on this connection; null when the adapter has none. */
  idle: IdleSupport.nullable().optional(),
  exec: z.boolean(),
  inspect: z.boolean(),
  inventory: z.boolean(),
  readFile: z.boolean(),
  writeFile: z.boolean(),
  maxOutputBytes: z.number().int().nonnegative(),
  maxFileBytes: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
  snapshots: z.strictObject({
    capture: SnapshotSupport,
    restore: supportSchema(RestoreCapabilities),
    inspect: supportSchema(z.strictObject({})),
    list: supportSchema(z.strictObject({ coverage: z.enum(["provider-scope", "managed"]) })),
    delete: supportSchema(z.strictObject({})),
  }),
  imageManagement: z
    .strictObject({
      inspect: supportSchema(z.strictObject({})),
      list: supportSchema(z.strictObject({ coverage: z.enum(["provider-scope", "managed"]) })),
      delete: supportSchema(z.strictObject({})),
    })
    .optional(),
  volumes: supportSchema(VolumeCapabilities),
  mounts: supportSchema(MountCapabilities).optional(),
  fork: supportSchema(ForkCapabilities).optional(),
  /** Native SSH targets from `sandbox.sshTarget()`; absent in reports from older SDKs. */
  ssh: supportSchema(SshCapabilitiesSchema).optional(),
  suspension: supportSchema(
    z.strictObject({
      preserve: PreserveSchema,
      processes: z.enum(["terminated", "preserved"]),
      connections: z.enum(["dropped", "preserved"]),
    }),
  ),
});

export type DirectCapabilities = Omit<
  z.infer<typeof DirectCapabilities>,
  "snapshots" | "volumes" | "suspension" | "imageManagement" | "ssh"
> &
  Omit<StateCapabilities, "mounts"> & {
    mounts?: Support<MountCapabilities>;
    /** Whether `sandbox.sshTarget()` returns native SSH targets on this connection. */
    ssh: Support<SshCapabilities>;
  };

export const Capabilities = z.strictObject({
  commands: z.array(z.enum(["argv", "shell"])),
  images: z.array(z.enum(["prepared", "oci"])),
  network: z.array(z.string()),
  exec: z.boolean(),
  inspect: z.boolean(),
  inventory: z.boolean(),
  readFile: z.boolean(),
  writeFile: z.boolean(),
  maxOutputBytes: z.number().int().nonnegative(),
  maxFileBytes: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
  snapshots: z.strictObject({
    capture: SnapshotSupport,
    restore: AbsentSupport,
    inspect: AbsentSupport,
    list: AbsentSupport,
    delete: AbsentSupport,
  }),
  volumes: AbsentSupport,
  suspension: AbsentSupport,
});

export type Capabilities = z.infer<typeof Capabilities>;

const SnapshotPlanSchema = z.strictObject({
  profile: SnapshotProfile,
  sourceState: SandboxState,
  retention: z.strictObject({
    minimumSeconds: z.number().int().nonnegative().nullable(),
    cleanup: z.literal("manual"),
  }),
  restoreRestrictions: z.literal("unknown"),
});

export const SnapshotCheck = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("supported"), value: SnapshotPlanSchema }),
  ...(["unsupported", "unavailable", "unknown"] as const).map((status) =>
    z.strictObject({ status: z.literal(status), reason: z.string().min(1).max(1024) }),
  ),
]);

export const CreateCheck = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("supported"),
    value: z.strictObject({
      image: z.strictObject({ kind: z.enum(["prepared", "oci"]), value: z.string() }),
      networkPolicy: z.string(),
      snapshot: SnapshotPlanSchema.optional(),
    }),
  }),
  ...(["unsupported", "unavailable", "unknown"] as const).map((status) =>
    z.strictObject({ status: z.literal(status), reason: z.string().min(1).max(1024) }),
  ),
]);

/** Current native observation; unknown deadlines never imply unlimited lifetime. */
export type SandboxReference = ResourceReference<"sandbox">;

export type Fact<T> = { status: "known"; value: T } | { status: "unknown"; reason: string };

export type Deadline =
  | {
      status: "known";
      at: string;
      action: "destroy" | "suspend";
      scope: "running-session" | "sandbox";
    }
  | { status: "none" }
  | { status: "unknown"; reason: string };

export interface SandboxInfo {
  reference: SandboxReference | null;
  state: SandboxState;
  nativeState: string | null;
  observedAt: string;
  expires: Deadline;
  idleStop: Fact<{
    seconds: number;
    action: "stop" | "suspend";
    wakesOnRequest?: boolean;
    activity?: IdleActivity[];
  } | null>;
  retention: Fact<{ autoDeleteAfterStoppedSeconds: number | null }>;
  execution: Fact<{ nativeId: string }>;
  /**
   * The native size this sandbox actually has, which may exceed the configured minimums. Optional
   * for adapters; the SDK reports it as unknown when an adapter leaves it out.
   */
  resources?: Fact<import("./sizing").SandboxResources>;
}

/** Native creation selectors only; this reference carries no past observations. */
export function sandboxReference(
  provider: string,
  scope: import("./index").Scope,
  nativeId: string,
  creation: { operation: string; submission: string },
): SandboxReference {
  if (!creation.operation || !creation.submission)
    throw new AdapterError("CONFLICT", "Native sandbox creation correlation is missing");

  return validateResourceReference({
    version: 1,
    kind: "sandbox",
    provider,
    scope,
    nativeId,
    ownership: "verified-created",
    receipt: JSON.stringify(creation),
  });
}

export function assertSandboxReference(actual: SandboxReference, expected: SandboxReference): void {
  assertResourceIdentity(actual, expected);

  if (actual.receipt !== expected.receipt || expected.history !== undefined)
    throw new AdapterError("CONFLICT", "Native sandbox creation correlation differs");
}

export function unknownSandboxFacts() {
  return {
    expires: { status: "unknown" as const, reason: "Native expiry is unavailable" },
    idleStop: { status: "unknown" as const, reason: "Native idle policy is unavailable" },
    retention: { status: "unknown" as const, reason: "Native retention is unavailable" },
    execution: { status: "unknown" as const, reason: "Native execution identity is unavailable" },
    resources: { status: "unknown" as const, reason: "Native size is unavailable" },
  };
}

export function nativeDeadline(
  at: string | null | undefined,
  scope: "running-session" | "sandbox",
): Deadline {
  return at && z.iso.datetime({ offset: true }).safeParse(at).success
    ? { status: "known", at, action: "destroy", scope }
    : { status: "unknown", reason: "Native expiry is absent or invalid" };
}
