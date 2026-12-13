import { seedTrackedSandbox, setSandboxTraceContext, syncedCreate } from "./cloud-sync";
import { freezeReference } from "./freeze-reference";
import { instrument, internalMethod, waitFor } from "./observability";
import { activeOperationContext, sandboxUsage, type SandboxUsage } from "./reporting";
import { hasUserOtelEnv, mergeTraceEnv } from "./trace";
import { type EnvValue, splitEnv } from "./secrets";
import { applySetup, prepareSetup } from "./setup-flow";
import { hasSetupKeys, splitSetup, type SetupCreateOptions } from "./setup";
import { CreateEnv } from "@beachside/adapter/portable";
import { z } from "zod";
import {
  ResourceReference,
  AdapterError,
  assertResourceScope,
  assertResourceIdentity,
  MountSpec,
  SnapshotInfo,
  SnapshotLabels,
  ImageInfo,
  VolumeInfo,
  RestoreRequest,
  restoreOptionProblem,
  VolumeCreateInput,
  InventoryInput,
  SandboxListItem,
  type ArtifactDeletionResult,
  type OperationKind,
  type SnapshotCaptureValue,
} from "@beachside/adapter";
import {
  BeachsideError,
  UnsupportedFeatureError,
  OutcomeUnknownError,
  raceAbort,
  resolveNetworkPolicy,
  validateResourceInput,
  validateSandboxName,
  type NetworkPolicy,
  type ReadOptions,
  type SandboxCreateCloudOptions,
  type SandboxHandle,
  type SnapshotHandle,
  type ImageHandle,
  type PreparedImage,
  type VolumeHandle,
  type OperationHandle,
} from "./resource";
import {
  AdapterSandbox,
  type AdapterDirectClient,
  type AdapterRecoveryReference,
} from "./adapter-direct";

async function resourceRead<T>(
  client: AdapterDirectClient,
  work: (ctx: import("@beachside/adapter").ReadContext) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  client.ensureOpen();
  const controller = new AbortController();
  const combined = AbortSignal.any([client.signal, controller.signal, ...(signal ? [signal] : [])]);

  const timer = setTimeout(
    () => controller.abort(new BeachsideError("TIMEOUT", "Resource read deadline exceeded")),
    30000,
  );

  try {
    const value = await raceAbort(
      Promise.resolve().then(() => {
        if (combined.aborted) throw combined.reason;

        return work({ signal: combined, deadline: Date.now() + 30000 });
      }),
      combined,
    );

    client.ensureOpen();

    return value;
  } finally {
    clearTimeout(timer);
  }
}

/** SDK restore input; native RestoreRequest remains fully resolved. */
export type RestoreInput = Omit<RestoreRequest, "networkPolicy" | "lifetimeSeconds" | "env"> &
  SetupCreateOptions & {
    /**
     * Optional org-unique sandbox name (`^[a-z0-9][a-z0-9-]{0,62}$`) for the restored sandbox.
     * Used as the Beachside Cloud active key; omitted auto-generates `sdk-<rand>`.
     */
    name?: string;
    /**
     * Environment for the restored sandbox. `secret(value)` applies like on create; brokered
     * `secret(value, { hosts })` values are not applied on restore and reject before any effect.
     */
    env?: Record<string, EnvValue>;
    /** Outbound network policy; omitted uses the adapter setup default. */
    network?: NetworkPolicy;
    /**
     * Lifetime for the restored sandbox only, replacing the adapter setup's. Like `env` and
     * `labels`, it rejects before any effect where the adapter cannot apply it on restore.
     */
    lifecycle?: { lifetimeSeconds?: number };
    /** @deprecated Use `network`. */
    networkPolicy?: string;
    /**
     * Controls guest OTLP trace environment injection for the restored sandbox using a fresh
     * sandbox-scoped Beachside Cloud ingest token.
     */
    trace?: boolean;
    /**
     * Per-call Beachside Cloud sync control: set `false` to skip Cloud registration/settlement for
     * this restore, or `{ fields }` to merge additional metadata onto the Cloud sandbox record.
     */
    cloud?: SandboxCreateCloudOptions;
  };

export type WaitOptions = ReadOptions & { pollMs?: number };

export type SnapshotResult = Omit<SnapshotCaptureValue, "snapshot"> & { snapshot: SnapshotHandle };

export function checkedResource(
  client: AdapterDirectClient,
  ref: ResourceReference,
  kind: "snapshot" | "volume" | "image",
): ResourceReference {
  client.ensureOpen();
  const parsed = ResourceReference.safeParse(ref);

  if (!parsed.success) throw new BeachsideError("INVALID_ARGUMENT", "Invalid resource reference");
  const checked = parsed.data;

  if (checked.kind !== kind) throw new BeachsideError("INVALID_ARGUMENT", "Wrong resource kind");

  try {
    assertResourceScope(checked, { provider: client.provider, scope: client.scope });
  } catch (error) {
    if (error instanceof AdapterError) throw new BeachsideError(error.code, error.message);
    throw error;
  }

  return structuredClone(checked);
}

/** Use the SnapshotHandle type for consumer annotations. This compatibility runtime class remains supported. */
export class AdapterSnapshot {
  readonly reference: ResourceReference;
  constructor(
    private readonly client: AdapterDirectClient,
    reference: ResourceReference,
  ) {
    this.reference = freezeReference(checkedResource(client, reference, "snapshot"));
    instrument(this, "inspect", client.telemetry, "beachside.snapshot.inspect");
    instrument(this, "submitRestore", client.telemetry, "beachside.snapshot.submit_restore", {
      effect: "possible",
    });
    instrument(this, "restore", client.telemetry, "beachside.snapshot.restore", {
      effect: "applied",
    });
    instrument(this, "submitDelete", client.telemetry, "beachside.snapshot.submit_delete", {
      effect: "possible",
    });
    instrument(this, "delete", client.telemetry, "beachside.snapshot.delete", {
      effect: "applied",
    });
  }
  get provider(): string {
    return this.reference.provider;
  }
  /** Native containing-resource ID; persist the full reference for immutable build selection. */
  get id(): string {
    return this.reference.nativeId;
  }
  async inspect(options: WaitOptions = {}): Promise<SnapshotInfo> {
    const ref = checkedResource(this.client, this.reference, "snapshot");

    if (!this.client.session.snapshotInspect)
      throw new BeachsideError("UNSUPPORTED", "Snapshot inspection is unsupported");

    const info = SnapshotInfo.parse(
      await resourceRead(
        this.client,
        (ctx) => this.client.session.snapshotInspect!(ref, ctx),
        options.signal,
      ),
    );

    this.client.ensureOpen();
    assertResourceIdentity(info.reference, ref);

    return info;
  }
  /** Restore private captured state with explicitly selected current volume data. */
  async submitRestore(
    request: RestoreInput = {},
    options: WaitOptions = {},
  ): Promise<OperationHandle<SandboxHandle<true>, OperationKind>> {
    if (hasSetupKeys(request))
      throw new BeachsideError(
        "INVALID_ARGUMENT",
        "Setup runs with snapshot.restore(); after submitRestore(), call box.runSetup()",
      );
    const ref = checkedResource(this.client, this.reference, "snapshot");
    // SDK-only deprecated empty-object alias for release R and R+1.
    const legacy = z.record(z.string(), z.unknown()).safeParse(request?.mounts);
    let normalized = request;

    if (legacy.success) {
      if (Object.keys(legacy.data).length)
        throw new BeachsideError(
          "INVALID_ARGUMENT",
          "Restore mounts now use MountSpec[]; replace legacy share/replace/omit maps with volume.at(path) descriptors",
        );
      normalized = { ...request, mounts: undefined };
    }

    if (normalized?.name !== undefined) validateSandboxName(normalized.name);

    const selection = z
      .looseObject({
        name: z.string().optional(),
        network: z.string().min(1).max(128).optional(),
        trace: z.boolean().optional(),
        cloud: z
          .union([
            z.literal(false),
            z.strictObject({
              fields: z.record(z.string(), z.json()).optional(),
            }),
          ])
          .optional(),
      })
      .safeParse(normalized);

    if (!selection.success) throw new BeachsideError("INVALID_ARGUMENT", "Invalid restore request");
    const { name: _name, network, lifecycle, trace, cloud: _cloud, ...rest } = selection.data;
    // SAFETY: splitEnv passes anything that is not a plain object through for validation below.
    const split = splitEnv(rest.env as RestoreInput["env"]);

    if (split.secrets)
      throw new UnsupportedFeatureError("snapshot restore", [
        "Brokered secrets are not applied on restore; create a new sandbox with them instead",
      ]);

    if (split.env) rest.env = split.env;
    else delete rest.env;

    // Report only the bounds; environment keys and values never enter a message.
    if (rest.env !== undefined && !CreateEnv.safeParse(rest.env).success)
      throw new BeachsideError(
        "INVALID_ARGUMENT",
        "Invalid restore env: use at most 128 names matching [A-Za-z_][A-Za-z0-9_]* with string values without NUL, 64 KiB in total",
      );

    const lifetime = z
      .strictObject({ lifetimeSeconds: z.number().int().positive().safe().optional() })
      .optional()
      .safeParse(lifecycle);

    if (!lifetime.success)
      throw new BeachsideError("INVALID_ARGUMENT", "Invalid restore lifecycle");

    if (lifetime.data?.lifetimeSeconds !== undefined)
      rest.lifetimeSeconds = lifetime.data.lifetimeSeconds;

    const checked = validateResourceInput(
      RestoreRequest.partial({ networkPolicy: true }),
      rest,
      "Invalid restore request",
    );

    const input = validateResourceInput(
      RestoreRequest,
      {
        ...checked,
        networkPolicy: resolveNetworkPolicy(
          network,
          checked.networkPolicy,
          this.client.session.defaultNetworkPolicy ?? "internet",
          this.client.session.networkPolicyAliases,
        ),
      },
      "Invalid restore request",
    );

    for (const mount of input.mounts ?? []) checkedResource(this.client, mount.volume, "volume");

    if (input.mounts?.length && this.client.session.snapshotRestore?.mountInput !== "specs")
      throw new UnsupportedFeatureError("snapshot restore", [
        "Upgrade this adapter: restore with mounts requires snapshotRestore.mountInput: specs",
      ]);

    if (!input.mounts?.length && this.client.session.snapshotRestore?.mountInput !== "specs")
      delete input.mounts;

    if (input.env && !Object.keys(input.env).length) delete input.env;

    if (input.labels && !Object.keys(input.labels).length) delete input.labels;
    const unsupported = restoreOptionProblem(this.client.session.snapshotRestore?.options, input);

    if (unsupported) throw new UnsupportedFeatureError("snapshot restore", [unsupported]);
    const info = await this.inspect(options);

    if (info.state !== "ready" || info.preserve === null)
      throw new BeachsideError("UNAVAILABLE", "Snapshot provenance or readiness is unknown");

    const unmet: string[] = [];

    if (!info.restore.networkPolicies.includes(input.networkPolicy))
      unmet.push(
        `Network policy '${input.networkPolicy}' is unsupported by this connection for restore; supported policies: ${info.restore.networkPolicies.join(", ") || "none"}. Configure a separate connection with the requested policy if the adapter supports it.`,
      );

    if (Object.keys(input.resources ?? {}).length > 0 && !info.restore.resources)
      unmet.push("Resource sizing overrides are unsupported");

    if (input.requireIndependentLifecycle !== false && !info.restore.independentLifecycle)
      unmet.push("Independent lifecycle is required but unsupported");

    if (input.mounts?.length) {
      if (!info.restore.mounts) unmet.push("This adapter does not support restore with mounts");

      if (info.preserve !== "filesystem" || info.restoreExecution !== "fresh")
        unmet.push("Restore with mounts requires filesystem preservation and fresh execution");
    }

    if (info.mountHandling !== "none")
      unmet.push(
        `Snapshot mount restore is not implemented: capture mount provenance is '${info.mountHandling}', but must be 'none'`,
      );

    if (info.mounts.length)
      unmet.push("Snapshot mount restore is not implemented: snapshot contains recorded mounts");

    if (unmet.length) throw new UnsupportedFeatureError("snapshot restore", unmet);

    if (trace === true) {
      if (this.client.session.snapshotRestore?.options?.env) {
        const traceEnv = await this.client.resolveTraceEnv(
          {
            ttlSeconds: input.lifetimeSeconds ?? this.client.defaultLifetimeSeconds,
            networkPolicy: input.networkPolicy,
            explicit: true,
            includeTraceParent: false,
          },
          options.signal,
        );

        if (traceEnv) input.env = mergeTraceEnv(input.env, traceEnv, true);
      } else {
        this.client.cloudSync?.warnTrace(
          "Tracing env skipped on restore: this provider does not support restore-time env; pass trace: true on exec() instead.",
        );
      }
    }

    return this.client.submit(
      "snapshot_restore",
      { snapshot: ref, request: input },
      (result, recovery) => {
        if (
          result.kind !== "completed" ||
          !("id" in result.value) ||
          result.value.state !== "running"
        )
          throw new OutcomeUnknownError(recovery);

        if (
          input.mounts?.length &&
          JSON.stringify(result.value.mounts) !== JSON.stringify(input.mounts)
        )
          throw new OutcomeUnknownError(recovery);

        return new AdapterSandbox(this.client, result.value.id, result.value.reference ?? null);
      },
      { ...options, resource: ref, mounts: input.mounts, networkPolicy: input.networkPolicy },
    );
  }
  /**
   * Restore requires no recorded native mounts and confirmed mountHandling: "none". Setup the
   * snapshot already holds is skipped; requested setup it lacks runs, then startup (requested,
   * or the startup the snapshot recorded).
   */
  async restore(input: RestoreInput = {}, options: WaitOptions = {}): Promise<SandboxHandle<true>> {
    const { setupOptions, rest } = splitSetup(input);
    const resolved = await prepareSetup(setupOptions);

    let observedUsage: SandboxUsage | undefined;
    const contextSandboxId = activeOperationContext()?.sandboxId;

    const box = await syncedCreate(
      this.client.cloudSync,
      rest,
      options.signal,
      async (registration) => {
        const sandboxId = registration?.id ?? contextSandboxId;
        this.client.telemetry.noteSandbox(sandboxId);

        const isPlainObject =
          rest !== undefined &&
          rest !== null &&
          Object.prototype.toString.call(rest) === "[object Object]";

        if (!isPlainObject) {
          const operation = await internalMethod(this.submitRestore)(rest, options);
          const box = await waitFor(this.client.telemetry, operation, options);

          return { box, operationReference: operation.reference };
        }

        const { trace: traceOption, ...restoreRest } = rest;
        let restoreRequest: typeof restoreRest = restoreRest;

        const explicitTrace = traceOption === true;

        const wantTrace =
          explicitTrace || (traceOption !== false && this.client.shouldAutoTraceGuest());

        if (wantTrace && (explicitTrace || !hasUserOtelEnv(restoreRest.env))) {
          if (!this.client.session.snapshotRestore?.options?.env) {
            if (explicitTrace) {
              this.client.cloudSync?.warnTrace(
                "Tracing env skipped on restore: this provider does not support restore-time env; pass trace: true on exec() instead.",
              );
            }
          } else {
            const networkPolicy = resolveNetworkPolicy(
              restoreRest.network,
              restoreRest.networkPolicy,
              this.client.defaultNetworkAllowlist !== undefined
                ? "allow"
                : (this.client.session.defaultNetworkPolicy ?? "internet"),
              this.client.session.networkPolicyAliases,
            );

            const traceEnv = await this.client.resolveTraceEnv(
              {
                sandboxId,
                ttlSeconds:
                  restoreRest.lifecycle?.lifetimeSeconds ?? this.client.defaultLifetimeSeconds,
                networkPolicy,
                explicit: explicitTrace,
                includeTraceParent: false,
              },
              options.signal,
            );

            if (traceEnv) {
              restoreRequest = {
                ...restoreRest,
                env: mergeTraceEnv(restoreRest.env, traceEnv, explicitTrace),
              };
            }
          }
        }

        const operation = await internalMethod(this.submitRestore)(restoreRequest, options);
        const box = await waitFor(this.client.telemetry, operation, options);

        return { box, operationReference: operation.reference };
      },
      "restore",
      (usage) => {
        observedUsage = usage;
      },
    );

    if (this.client.cloudSync && !this.client.cloudSync.syncEnabled && contextSandboxId) {
      seedTrackedSandbox(box, this.client.cloudSync, {
        id: contextSandboxId,
        ref: contextSandboxId,
        name: contextSandboxId,
      });
    }

    box.noteObservedUsage(
      observedUsage ??
        sandboxUsage({
          requested: this.client.defaultUsage?.resources,
          reference: box.reference,
          region: this.client.defaultUsage?.region,
        }),
    );

    if (
      rest !== undefined &&
      rest !== null &&
      Object.prototype.toString.call(rest) === "[object Object]"
    ) {
      const explicitRestoreTrace = rest.trace === true;

      const restoreNetworkPolicy = resolveNetworkPolicy(
        rest.network,
        rest.networkPolicy,
        this.client.defaultNetworkAllowlist !== undefined
          ? "allow"
          : (this.client.session.defaultNetworkPolicy ?? "internet"),
        this.client.session.networkPolicyAliases,
      );

      setSandboxTraceContext(box, {
        ...(rest.trace === false && { traceDisabled: true }),
        ...(!explicitRestoreTrace && hasUserOtelEnv(rest.env) && { customOtel: true }),
        ...(restoreNetworkPolicy && { networkPolicy: restoreNetworkPolicy }),
      });
    }

    if (!this.client.session.exec) {
      if (resolved)
        throw new BeachsideError("UNSUPPORTED", "Setup needs exec, which this adapter lacks");

      return box;
    }

    return applySetup(box, box.setupHost(), resolved, setupOptions, "restored", options.signal);
  }
  submitDelete(
    options: WaitOptions = {},
  ): Promise<OperationHandle<ArtifactDeletionResult, OperationKind>> {
    return deleteResource(this.client, this.reference, "snapshot", options);
  }
  async delete(options: WaitOptions = {}): Promise<ArtifactDeletionResult> {
    return waitFor(
      this.client.telemetry,
      await internalMethod(this.submitDelete)(options),
      options,
    );
  }
}

/** Use the ImageHandle type for consumer annotations. */
export class AdapterImage {
  readonly reference: ResourceReference;
  constructor(
    private readonly client: AdapterDirectClient,
    reference: ResourceReference,
  ) {
    this.reference = freezeReference(checkedResource(client, reference, "image"));
    instrument(this, "inspect", client.telemetry, "beachside.image.inspect");
    instrument(this, "submitDelete", client.telemetry, "beachside.image.submit_delete", {
      effect: "possible",
    });
    instrument(this, "delete", client.telemetry, "beachside.image.delete", { effect: "applied" });
  }
  get provider(): string {
    return this.reference.provider;
  }
  /** Native image ID; the value `Image.prepared()` selects. */
  get id(): string {
    return this.reference.nativeId;
  }
  /** The scoped prepared image for `Image.prepared()`. */
  get prepared(): PreparedImage {
    return {
      kind: "prepared",
      value: this.reference.nativeId,
      provider: this.reference.provider,
      scope: structuredClone(this.reference.scope),
    };
  }
  async inspect(options: WaitOptions = {}): Promise<ImageInfo> {
    const ref = checkedResource(this.client, this.reference, "image");

    if (!this.client.session.imageInspect)
      throw new UnsupportedFeatureError("image inspection", [
        "This adapter does not implement image inspection",
      ]);

    const info = ImageInfo.parse(
      await resourceRead(
        this.client,
        (ctx) => this.client.session.imageInspect!(ref, ctx),
        options.signal,
      ),
    );

    this.client.ensureOpen();
    assertResourceIdentity(info.reference, ref);

    return info;
  }
  /** Delete this image on the provider. Sandboxes and other artifacts are never deleted with it. */
  async submitDelete(
    options: WaitOptions = {},
  ): Promise<OperationHandle<ArtifactDeletionResult, OperationKind>> {
    if (!this.client.session.imageDelete)
      throw new UnsupportedFeatureError("image delete", [
        "This adapter does not implement image deletion",
      ]);

    return deleteResource(this.client, this.reference, "image", options);
  }
  async delete(options: WaitOptions = {}): Promise<ArtifactDeletionResult> {
    return waitFor(
      this.client.telemetry,
      await internalMethod(this.submitDelete)(options),
      options,
    );
  }
}

/** Use the VolumeHandle type for consumer annotations. This compatibility runtime class remains supported. */
export class AdapterVolume {
  readonly reference: ResourceReference;
  constructor(
    private readonly client: AdapterDirectClient,
    reference: ResourceReference,
  ) {
    this.reference = freezeReference(checkedResource(client, reference, "volume"));
    instrument(this, "inspect", client.telemetry, "beachside.volume.inspect");
    instrument(this, "submitDelete", client.telemetry, "beachside.volume.submit_delete", {
      effect: "possible",
    });
    instrument(this, "delete", client.telemetry, "beachside.volume.delete", { effect: "applied" });
  }
  get provider(): string {
    return this.reference.provider;
  }
  get id(): string {
    return this.reference.nativeId;
  }
  async inspect(options: WaitOptions = {}): Promise<VolumeInfo> {
    const ref = checkedResource(this.client, this.reference, "volume");

    if (!this.client.session.volumeInspect)
      throw new BeachsideError("UNSUPPORTED", "Volume inspection is unsupported");

    const info = VolumeInfo.parse(
      await resourceRead(
        this.client,
        (ctx) => this.client.session.volumeInspect!(ref, ctx),
        options.signal,
      ),
    );

    this.client.ensureOpen();
    assertResourceIdentity(info.reference, ref);

    return info;
  }
  at(
    path: string,
    options: { access?: "read-write" | "read-only"; subpath?: string } = {},
  ): MountSpec {
    return validateResourceInput(
      MountSpec,
      { volume: structuredClone(this.reference), path, ...options },
      "Invalid volume mount",
    );
  }
  submitDelete(
    options: WaitOptions = {},
  ): Promise<OperationHandle<ArtifactDeletionResult, OperationKind>> {
    return deleteResource(this.client, this.reference, "volume", options);
  }
  async delete(options: WaitOptions = {}): Promise<ArtifactDeletionResult> {
    return waitFor(
      this.client.telemetry,
      await internalMethod(this.submitDelete)(options),
      options,
    );
  }
}

const deleteKinds = {
  snapshot: "snapshot_delete",
  volume: "volume_delete",
  image: "image_delete",
} as const;

function deleteResource(
  client: AdapterDirectClient,
  reference: ResourceReference,
  kind: "snapshot" | "volume" | "image",
  options: WaitOptions,
): Promise<OperationHandle<ArtifactDeletionResult, OperationKind>> {
  const ref = checkedResource(client, reference, kind);

  return client.submit(
    deleteKinds[kind],
    ref,
    (result, recovery) => {
      if (result.kind !== "completed" || !("deleted" in result.value))
        throw new OutcomeUnknownError(recovery);
      assertResourceIdentity(result.value.reference, ref);

      return result.value;
    },
    { ...options, resource: ref },
  );
}

export function resourceManagers(client: AdapterDirectClient) {
  const snapshots = {
    async get(ref: ResourceReference): Promise<SnapshotHandle> {
      const reference = checkedResource(client, ref, "snapshot");

      if (!client.session.snapshotInspect)
        throw new BeachsideError("UNSUPPORTED", "Snapshot inspection is unsupported");

      const info = SnapshotInfo.parse(
        await resourceRead(client, (ctx) => client.session.snapshotInspect!(reference, ctx)),
      );

      checkedResource(client, info.reference, "snapshot");

      if (
        info.reference.nativeId !== reference.nativeId ||
        (reference.generation !== undefined && info.reference.generation !== reference.generation)
      )
        throw new BeachsideError("CONFLICT", "Snapshot identity or generation differs");

      return new AdapterSnapshot(client, info.reference);
    },
    async list(input: SnapshotListInput = {}) {
      client.ensureOpen();

      const { labels: wanted, ...request } = validateResourceInput(
        SnapshotPageInput,
        input,
        "Invalid snapshot inventory request",
      );

      if (!client.session.snapshotList)
        throw new BeachsideError("UNSUPPORTED", "Snapshot inventory is unsupported");

      const page = await resourceRead(client, (ctx) => client.session.snapshotList!(request, ctx));

      client.ensureOpen();

      const checked = z
        .strictObject({
          items: z.array(SnapshotInfo).max(request.limit),
          nextCursor: z.string().max(4096).optional(),
          coverage: z.enum(["provider-scope", "managed"]),
        })
        .parse(page);

      checked.items.forEach((info) => checkedResource(client, info.reference, "snapshot"));

      if (wanted)
        checked.items = checked.items.filter((info) =>
          Object.entries(wanted).every(([key, value]) => info.labels?.[key] === value),
        );

      return checked;
    },
    delete(ref: ResourceReference, options: WaitOptions = {}) {
      return new AdapterSnapshot(client, ref).delete(options);
    },
  };

  instrument(snapshots, "get", client.telemetry, "beachside.snapshot.get");
  instrument(snapshots, "list", client.telemetry, "beachside.snapshot.list");

  const volumes = {
    async get(ref: ResourceReference): Promise<VolumeHandle> {
      const handle = new AdapterVolume(client, ref);
      await internalMethod(handle.inspect)();

      return handle;
    },
    async submitCreate(
      input: VolumeCreateInput,
      options: WaitOptions = {},
    ): Promise<OperationHandle<VolumeHandle, OperationKind>> {
      return client.submit(
        "volume_create",
        validateResourceInput(VolumeCreateInput, input, "Invalid volume create request"),
        (result, recovery) => {
          if (result.kind !== "completed" || !("filesystem" in result.value))
            throw new OutcomeUnknownError(recovery);

          return new AdapterVolume(client, result.value.reference);
        },
        options,
      );
    },
    async create(input: VolumeCreateInput, options: WaitOptions = {}): Promise<VolumeHandle> {
      return waitFor(
        client.telemetry,
        await internalMethod(volumes.submitCreate)(input, options),
        options,
      );
    },
    async list(input: SandboxListInput = {}) {
      client.ensureOpen();

      const request = validateResourceInput(PageInput, input, "Invalid volume inventory request");

      if (!client.session.volumeList)
        throw new BeachsideError("UNSUPPORTED", "Volume inventory is unsupported");

      const page = await resourceRead(client, (ctx) => client.session.volumeList!(request, ctx));

      client.ensureOpen();

      const checked = z
        .strictObject({
          items: z.array(VolumeInfo).max(request.limit),
          nextCursor: z.string().max(4096).optional(),
          coverage: z.enum(["provider-scope", "managed"]),
        })
        .parse(page);

      checked.items.forEach((info) => checkedResource(client, info.reference, "volume"));

      return checked;
    },
    delete(ref: ResourceReference, options: WaitOptions = {}) {
      return new AdapterVolume(client, ref).delete(options);
    },
  };

  instrument(volumes, "get", client.telemetry, "beachside.volume.get");
  instrument(volumes, "list", client.telemetry, "beachside.volume.list");
  instrument(volumes, "submitCreate", client.telemetry, "beachside.volume.submit_create", {
    effect: "possible",
  });
  instrument(volumes, "create", client.telemetry, "beachside.volume.create", {
    effect: "applied",
  });

  const images = {
    /** Inspect a saved image reference and return a handle bound to this connection. */
    async get(ref: ResourceReference): Promise<ImageHandle> {
      const handle = new AdapterImage(client, ref);
      const info = await internalMethod(handle.inspect)();

      return new AdapterImage(client, info.reference);
    },
    async list(input: SandboxListInput = {}) {
      client.ensureOpen();

      const request = validateResourceInput(PageInput, input, "Invalid image inventory request");

      if (!client.session.imageList)
        throw new UnsupportedFeatureError("image inventory", [
          "This adapter does not implement image inventory",
        ]);

      const page = await resourceRead(client, (ctx) => client.session.imageList!(request, ctx));

      client.ensureOpen();

      const checked = z
        .strictObject({
          items: z.array(ImageInfo).max(request.limit),
          nextCursor: z.string().max(4096).optional(),
          coverage: z.enum(["provider-scope", "managed"]),
        })
        .parse(page);

      checked.items.forEach((info) => checkedResource(client, info.reference, "image"));

      return checked;
    },
    async submitDelete(ref: ResourceReference, options: WaitOptions = {}) {
      return new AdapterImage(client, ref).submitDelete(options);
    },
    async delete(ref: ResourceReference, options: WaitOptions = {}) {
      return new AdapterImage(client, ref).delete(options);
    },
  };

  instrument(images, "get", client.telemetry, "beachside.image.get");
  instrument(images, "list", client.telemetry, "beachside.image.list");

  return { snapshots, volumes, images };
}

/** Page size used by `list()` calls when `limit` is omitted. */
export const DEFAULT_SANDBOX_LIST_LIMIT = 50;

/** Inventory page selection with the default page size applied. */
const PageInput = InventoryInput.extend({
  limit: InventoryInput.shape.limit.default(DEFAULT_SANDBOX_LIST_LIMIT),
});

const SnapshotPageInput = PageInput.extend({ labels: SnapshotLabels.optional() });

/** Optional page selection for `list()` calls; `limit` is 1-100 and defaults to 50. */
export type SandboxListInput = { cursor?: string; limit?: number };

/**
 * `snapshots.list()` input. `labels` keeps only snapshots carrying every given label, on this
 * page: a filtered page can be short, so follow `nextCursor` until it is absent.
 */
export type SnapshotListInput = SandboxListInput & { labels?: Record<string, string> };

/**
 * One listed sandbox; `reference` is null when the adapter cannot verify a reopenable identity.
 * `labels` holds the labels set at create (null when the provider records none) and `createdAt`
 * the provider's creation time (null when it reports none).
 */
export type SandboxListEntry = {
  id: string;
  state: import("@beachside/adapter").SandboxState;
  reference: import("@beachside/adapter").SandboxReference | null;
  labels: Record<string, string> | null;
  createdAt: string | null;
};

/** A bounded page of sandboxes and whether it covers the provider scope or only Beachside-created ones. */
export type SandboxList = {
  items: SandboxListEntry[];
  nextCursor?: string;
  coverage: "provider-scope" | "managed";
};

const SandboxListPage = z.strictObject({
  items: z.array(SandboxListItem).max(100),
  nextCursor: z.string().max(4096).optional(),
  coverage: z.enum(["provider-scope", "managed"]),
});

export async function listSandboxes(
  client: AdapterDirectClient,
  input: SandboxListInput = {},
): Promise<SandboxList> {
  client.ensureOpen();

  const request = validateResourceInput(
    InventoryInput,
    { cursor: input.cursor, limit: input.limit ?? DEFAULT_SANDBOX_LIST_LIMIT },
    "Invalid sandbox list request",
  );

  const list = client.session.sandboxList?.bind(client.session);

  if (!list) throw new BeachsideError("UNSUPPORTED", "Sandbox listing is unsupported");

  let page: Awaited<ReturnType<typeof list>>;

  try {
    page = await resourceRead(client, (ctx) => list(request, ctx));
  } catch (error) {
    if (error instanceof AdapterError) throw new BeachsideError(error.code, error.message);
    throw error;
  }

  client.ensureOpen();
  const parsed = SandboxListPage.safeParse(page);

  if (!parsed.success || parsed.data.items.length > request.limit)
    throw new BeachsideError("INVALID_RESPONSE", "Provider returned an invalid sandbox list");

  for (const item of parsed.data.items) {
    if (!item.reference) continue;

    if (item.reference.nativeId !== item.id || item.reference.history !== undefined)
      throw new BeachsideError(
        "INVALID_RESPONSE",
        "Provider listed an inconsistent sandbox reference",
      );

    try {
      assertResourceScope(item.reference, { provider: client.provider, scope: client.scope });
    } catch (error) {
      if (error instanceof AdapterError)
        throw new BeachsideError(
          "INVALID_RESPONSE",
          "Provider listed a sandbox outside this scope",
        );
      throw error;
    }
  }

  return {
    ...structuredClone(parsed.data),
    items: parsed.data.items.map((item) => ({
      ...structuredClone(item),
      labels: item.labels ? { ...item.labels } : null,
      createdAt: item.createdAt ?? null,
    })),
  };
}

export function decodeCapture(
  client: AdapterDirectClient,
  value: SnapshotCaptureValue,
  ref: AdapterRecoveryReference,
): SnapshotResult {
  const expected = ref.capture;

  if (!expected || !ref.sandboxId) throw new OutcomeUnknownError(ref);
  checkedResource(client, value.snapshot.reference, "snapshot");

  if (
    value.capture.preserve !== expected.profile.preserve ||
    value.capture.interruption !== expected.profile.interruption ||
    value.capture.restoreExecution !== expected.profile.restoreExecution ||
    value.snapshot.restoreExecution !== expected.profile.restoreExecution ||
    value.snapshot.consistency !== expected.profile.consistency ||
    value.snapshot.preserve !== expected.profile.preserve ||
    value.snapshot.source?.id !== ref.sandboxId ||
    value.snapshot.mountHandling !== expected.profile.mountHandling ||
    value.source.state !==
      (expected.profile.sourceAfter === "unchanged"
        ? expected.sourceState
        : expected.profile.sourceAfter) ||
    value.source.connections !== expected.profile.connections
  )
    throw new OutcomeUnknownError(ref);

  for (const retained of value.retainedResources)
    assertResourceScope(retained, { provider: client.provider, scope: client.scope });

  return { ...value, snapshot: new AdapterSnapshot(client, value.snapshot.reference) };
}

export function decodeResourceResult(
  client: AdapterDirectClient,
  result: import("@beachside/adapter").RuntimeResult,
  ref: AdapterRecoveryReference,
) {
  if (result.kind !== "completed") throw new OutcomeUnknownError(ref);
  const value = result.value;

  if (ref.kind === "snapshot_capture" && "snapshot" in value) {
    return decodeCapture(client, value, ref);
  }

  if (
    (ref.kind === "snapshot_restore" || ref.kind === "sandbox_fork") &&
    "id" in value &&
    value.state === "running"
  )
    return new AdapterSandbox(client, value.id, value.reference ?? null);

  if (ref.kind === "volume_create" && "filesystem" in value)
    return new AdapterVolume(client, value.reference);

  if (
    (ref.kind === "volume_delete" ||
      ref.kind === "snapshot_delete" ||
      ref.kind === "image_delete") &&
    "deleted" in value
  ) {
    if (!ref.resource) throw new OutcomeUnknownError(ref);
    assertResourceIdentity(value.reference, ref.resource);

    return value;
  }

  throw new OutcomeUnknownError(ref);
}
