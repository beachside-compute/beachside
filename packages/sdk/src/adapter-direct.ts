import {
  cleanupOwnedSandbox,
  withSandbox,
  SandboxCleanupError,
  type SandboxScopeOptions,
} from "./scoped-sandbox";
import {
  acquireSandboxCredentials,
  commandEnvironment,
  destroyRevocation,
  hasSandboxCredentials,
  releaseCredentialState,
  renewSandboxGrant,
  revokeSandboxCredentials,
  SandboxCredentialRevocationError,
  sandboxGrantStatus,
  type SandboxCredentials,
  type SandboxGrantStatus,
} from "./sandbox-credentials";
import {
  applySetup,
  prepareSetup,
  runOptions,
  runSetupOn,
  setupReportOf,
  startupAfterResume,
  wantsSetup,
  type RunSetupOptions,
  validateSetupEnv,
  type SetupHost,
} from "./setup-flow";
import {
  hasSetupKeys,
  splitSetup,
  validateSetupOptions,
  type SetupCreateOptions,
  type SetupReport,
  type SetupRunOptions,
  type SetupTarget,
} from "./setup";
import { connectionBudget, type ConnectionWaitOptions, type CloseOptions } from "./connection-wait";
import {
  adapterFileLimit,
  bufferedLimit,
  byteLimit,
  streamFile,
  writeStream,
  filesystemError,
  FilesystemError,
  type FileReadOptions,
  type FileWriteOptions,
  type FileStreamOptions,
  type FileStreamWriteOptions,
  type TransferPolicy,
} from "./file-transfer";
import { FileMutationIntent, type FileEntry } from "@beachside/adapter";
import {
  directoryEntries,
  directoryRead,
  directoryListingRead,
  directoryResult,
} from "./directory-read";
import { readFileBytes } from "./file-read";
import {
  walkFiles,
  readTextLines,
  type WalkFilesOptions,
  type WalkFileEntry,
  type ReadTextLinesOptions,
} from "./filesystem-extensions";
import { freezeReference } from "./freeze-reference";
import {
  cloudSync,
  getSandboxTraceContext,
  markSandboxUntracked,
  precheckSandboxCloud,
  readCliCloudSession,
  RequestedConfig,
  resolveTrackedSandbox,
  sandboxLifecycle,
  seedTrackedSandbox,
  setSandboxTraceContext,
  syncedCreate,
  trackedSandboxRef,
  untrackSandbox,
  type CloudSync,
  type CloudSyncOptions,
  type SandboxCloudHint,
} from "./cloud-sync";
import {
  buildTraceEnv,
  cloudReportingDisabledReason,
  disableTraceEnv,
  generateTraceParent,
  hasUserOtelEnv,
  mergeTraceEnv,
  resolveTraceEndpoints,
  resolveTracePolicy,
  restrictedNetworkWarning,
  type TraceEnv,
} from "./trace";
import {
  startProcess,
  reopenProcess,
  terminalHandle,
  type ProcessReference,
  type StartTerminalInput,
  type TerminalHandle,
  callbackExec,
  type ExecOptions,
  type StartProcessInput,
  type ProcessHandle,
  type ProcessOutputFormat,
} from "./processes";
import { certifyRecoveryReference, certifyOperationReference } from "./recovery-diagnostics";
import {
  ReferenceSchema,
  CaptureExpectation,
  type AdapterRecoveryReference as RecoveryReference,
} from "./adapter-reference";
import {
  Telemetry,
  instrument,
  internalMethod,
  waitFor,
  noteOperation,
  noteRetainedResources,
  activeTraceId,
  activeTraceParent,
  parseTraceParent,
  recordedTraceId,
  type ObservabilityOptions,
  type OperationMetadata,
} from "./observability";
import { resolveBuiltInTracer, type BuiltInTracer } from "./builtin-tracer";
import {
  OperationSummaryBatcher,
  activeOperationContext,
  isOperationSummariesEnabled,
  sandboxUsage,
  type SandboxUsage,
} from "./reporting";
import {
  SandboxInfoSchema,
  LifecycleInput,
  ResolvedLifecycleInput,
  SuspendResult,
  ResumeResult,
  type LifecycleIntent,
  PreviewResult,
  PreviewPort,
  type Preview,
  SshPublicKey,
  SshTargetResult,
  type SshTarget,
  type SshCapabilities,
  RenewRequest,
  RenewResult,
  ResolvedRenewInput,
  unknownSandboxFacts,
  validateResourceReference,
  assertSandboxReference,
  sandboxReference,
  type SandboxReference,
  type SandboxInfo as AdapterSandboxInfo,
  type Fact,
  type SandboxResources,
  stateCapabilities,
  resolveSnapshot,
  checkCreate,
  type Support,
  SnapshotRequest,
  ForkRequest,
  forkOptionProblem,
  type ForkCapabilities,
  type SnapshotPlan,
  type CreatePlan,
  type DirectCapabilities,
} from "@beachside/adapter";
import { z } from "zod";
import {
  AdapterVolume,
  resourceManagers,
  decodeCapture,
  listSandboxes,
  type SandboxList,
  type SandboxListInput,
  type SnapshotResult,
  type WaitOptions,
} from "./resources";
import {
  ResourceReference,
  MountSpec as importMountSpec,
  assertResourceScope,
  assertResourceIdentity,
  type ArtifactDeletionResult,
  type DestroyValue,
  type OperationInput,
} from "@beachside/adapter";
import {
  AdapterError,
  AdapterCheckpointError,
  OperationOutcome,
  connectAdapter,
  observeOperation,
  prepareOperation,
  submitOperation,
  continueOperation,
  type AdapterConnection,
  type AdapterDefinition,
  type RuntimeSession,
  type CreateInput as AdapterCreateInput,
  type ImageBuildInput,
  type Json,
  type OperationKind,
  type PreparedOperation,
  type RuntimeResult,
  type Scope,
  type Sandbox,
} from "@beachside/adapter";
import {
  NonzeroExitError,
  NoExitCodeError,
  OutcomeUnknownError,
  WaitAbortedError,
  BeachsideError,
  UnsupportedFeatureError,
  checkExec,
  execOutput,
  newInvocationKey,
  raceAbort,
  resolveNetworkPolicy,
  validateCreate,
  stdinNeedsStream,
  validateExec,
  validateFilePath,
  type ReadOptions,
  type BeachsideClient,
  type SandboxHandle,
  type VolumeHandle,
  type OperationHandle,
  validateResourceInput,
  waitDelay,
  type CreateInput,
  type ExecInput,
  type ExecOutput,
  type ImageBuildResult,
} from "./resource";
import type { BoundAdapter } from "./bound";

/** A sandbox observation; `resources` is always present, as unknown when the adapter can't read it. */
export type SandboxInfo = AdapterSandboxInfo & { resources: Fact<SandboxResources> };

export { Image, outputText } from "./resource";

export type { AdapterRecoveryReference } from "./adapter-reference";

function directoryPath(path: string): string {
  validateFilePath(path);

  return "/" + path.split("/").filter(Boolean).join("/");
}

function canonicalScope(scope: Scope): string {
  return JSON.stringify({
    authority: scope.authority,
    partition: Object.fromEntries(
      Object.entries(scope.partition).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  });
}

function sealedReference(value: RecoveryReference): RecoveryReference {
  const parsed = ReferenceSchema.parse(value);

  if (new TextEncoder().encode(JSON.stringify(parsed)).length > 16_384)
    throw new BeachsideError("INVALID_ARGUMENT", "Recovery reference exceeds 16384 bytes");
  const copy = structuredClone(parsed);

  freezeReference(copy);

  const createsSandbox = ["create", "snapshot_restore", "sandbox_fork"].includes(copy.kind);

  const forbidsSandbox = [
    "image_build",
    "volume_create",
    "snapshot_delete",
    "volume_delete",
    "image_delete",
  ].includes(copy.kind);

  const boundSandbox =
    (forbidsSandbox ? !copy.sandboxId : createsSandbox ? true : !!copy.sandboxId) &&
    (!copy.sandboxReference ||
      (copy.sandboxReference.nativeId === copy.sandboxId &&
        copy.sandboxReference.provider === copy.provider &&
        canonicalScope(copy.sandboxReference.scope) === canonicalScope(copy.scope)));

  const boundResource = ["snapshot_restore", "snapshot_delete"].includes(copy.kind)
    ? copy.resource?.kind === "snapshot"
    : copy.kind === "sandbox_fork"
      ? copy.resource?.kind === "sandbox"
      : copy.kind === "volume_delete"
        ? copy.resource?.kind === "volume"
        : copy.kind === "image_delete"
          ? copy.resource?.kind === "image"
          : !copy.resource;

  const boundLifecycle =
    ["sandbox_suspend", "sandbox_resume"].includes(copy.kind) === !!copy.lifecycle &&
    (!copy.lifecycle ||
      (copy.kind === `sandbox_${copy.lifecycle.action}` && !!copy.sandboxReference));

  const boundRenewal =
    (copy.kind === "sandbox_renew") === !!copy.renewal &&
    (copy.kind !== "sandbox_renew" || !!copy.sandboxReference);

  const boundCapture = (copy.kind === "snapshot_capture") === !!copy.capture;

  return boundSandbox &&
    boundResource &&
    boundCapture &&
    boundLifecycle &&
    boundRenewal &&
    ["file_mkdir", "file_remove"].includes(copy.kind) === !!copy.fileMutation &&
    (copy.kind === "file_write") === !!copy.file
    ? certifyRecoveryReference(copy)
    : copy;
}

function assertRecoveryResourceKind(kind: string, resource?: ResourceReference): void {
  const expected = ["snapshot_restore", "snapshot_delete"].includes(kind)
    ? "snapshot"
    : kind === "sandbox_fork"
      ? "sandbox"
      : kind === "volume_delete"
        ? "volume"
        : kind === "image_delete"
          ? "image"
          : null;

  if (expected && resource?.kind !== expected)
    throw new BeachsideError("INVALID_ARGUMENT", "Recovery resource kind differs from operation");
}

function identity() {
  const id = () => `sdk_${crypto.randomUUID().replaceAll("-", "")}`;

  return { operationId: id(), submissionId: id(), invocationKey: newInvocationKey() };
}

function asUnknown(
  ref: RecoveryReference,
  reason?: string,
  outcome?: import("@beachside/adapter").OperationOutcome,
): OutcomeUnknownError<RecoveryReference> {
  return new OutcomeUnknownError(ref, reason, outcome);
}

function acknowledgedLifecycleOutcome(
  ref: RecoveryReference,
): import("@beachside/adapter").OperationOutcome | undefined {
  if (!ref.sandboxReference || !ref.lifecycle) return undefined;

  const token = z
    .object({
      acknowledged: z.literal(true),
      preserve: z.enum(["filesystem", "filesystem+memory"]).optional(),
      processes: z.enum(["terminated", "preserved"]).optional(),
      connections: z.enum(["dropped", "preserved"]).optional(),
      completed: z.record(z.string(), z.json()).optional(),
    })
    .safeParse(ref.token);

  if (!token.success) return undefined;
  const completed = token.data.completed;

  const rawObservation = completed
    ? z.record(z.string(), z.json()).safeParse(completed.observation)
    : undefined;

  const observation = rawObservation?.success
    ? SandboxInfoSchema.safeParse({ ...rawObservation.data, reference: ref.sandboxReference })
    : undefined;

  const value = OperationOutcome.safeParse({
    kind: ref.kind,
    status: observation?.success ? "completed" : "partial",
    reference: ref.sandboxReference,
    acknowledged: true,
    ...(ref.kind === "sandbox_suspend"
      ? {
          preserve: completed?.preserve ?? token.data.preserve,
          processes: completed?.processes ?? token.data.processes,
          connections: completed?.connections ?? token.data.connections,
        }
      : completed
        ? {
            execution: completed.execution,
            executionIdentity: completed.executionIdentity,
            connections: completed.connections,
          }
        : {}),
    observation: observation?.success ? observation.data : null,
  });

  return value.success ? value.data : undefined;
}

/** Derive legacy inventory items from a listing when an adapter only implements `sandboxList`. */
async function inventoryFromList(page: Promise<import("@beachside/adapter").SandboxListPage>) {
  const { items, nextCursor } = await page;

  return {
    items: items.map((item) => ({
      id: item.id,
      state:
        item.state === "running" || item.state === "destroyed" ? item.state : ("unknown" as const),
    })),
    nextCursor,
  };
}

/** A target must carry what its adapter's capabilities promise, and nothing they rule out. */
function sshTargetMatches(target: SshTarget, supports: SshCapabilities): boolean {
  return (
    target.auth.method === supports.auth &&
    (supports.proxy === "tls") === !!target.proxy &&
    (!supports.hostKeys || !!target.hostKeys) &&
    (!supports.expires || !!target.expiresAt)
  );
}

/**
 * When a caller (such as the CLI) already passed a `TRACEPARENT` from an enclosing span on the
 * same trace, re-parent it to the active SDK span (e.g. `beachside.exec` or `beachside.process.start`)
 * so guest spans render as children of the SDK execution span rather than siblings.
 */
function refreshActiveTraceParent(
  env: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const existing = env?.TRACEPARENT;

  if (!existing) return env;

  const active = activeTraceParent();

  if (!active || active === existing) return env;

  const existingParsed = parseTraceParent(existing);
  const activeParsed = parseTraceParent(active);

  if (!existingParsed || !activeParsed || existingParsed.traceId !== activeParsed.traceId) {
    return env;
  }

  return { ...env, TRACEPARENT: active };
}

function unsupported(feature: string): never {
  throw new BeachsideError("UNSUPPORTED", `${feature} is unsupported`);
}

function fileOptions(options: {
  signal?: AbortSignal;
  overwrite?: boolean;
  followSymlinks?: boolean;
}): void {
  assertSignal(options.signal);

  if (
    !z
      .object({ overwrite: z.boolean().optional(), followSymlinks: z.boolean().optional() })
      .safeParse(options).success
  )
    throw new BeachsideError("INVALID_ARGUMENT", "Invalid filesystem options");
}

function fileReadLimit(maxBytes: number): number {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new BeachsideError("INVALID_ARGUMENT", "Adapter file limit is invalid", "none");

  return maxBytes;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- AbortSignal.reason may be any JavaScript value and is preserved in WaitAbortedError.
function abortWaiting(
  ref: RecoveryReference,
  reason: AbortSignal["reason"],
  outcome?: import("@beachside/adapter").OperationOutcome,
  destroyOutcome?: DestroyValue,
): never {
  throw new WaitAbortedError(
    ref,
    reason,
    outcome ?? acknowledgedLifecycleOutcome(ref),
    destroyOutcome,
  );
}

async function waitForSubmission<T>(
  work: Promise<T>,
  signal: AbortSignal,
  closed: AbortSignal,
  finalizeDeletion: boolean,
): Promise<T> {
  if (!finalizeDeletion) return raceAbort(work, signal);
  const finalization = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const abort = () => {
    signal.removeEventListener("abort", abort);

    if (timer !== undefined) return;
    timer = setTimeout(() => finalization.abort(signal.reason), 1000);
  };

  signal.addEventListener("abort", abort, { once: true });

  if (signal.aborted) abort();

  try {
    return await raceAbort(work, AbortSignal.any([closed, finalization.signal]));
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(timer);
  }
}

function assertSignal(signal?: AbortSignal) {
  if (signal?.aborted)
    throw new BeachsideError("WAIT_ABORTED", "Waiting stopped before submission", "none");
}

async function readWhileOpen<T>(client: AdapterDirectClient, work: Promise<T>): Promise<T> {
  try {
    const value = await raceAbort(work, client.signal);
    client.ensureOpen();

    return value;
  } catch (error) {
    client.ensureOpen();
    throw error;
  }
}

export type AdapterCapabilities = DirectCapabilities;

export type RecoveredOperation =
  | OperationHandle<SandboxHandle<true>, "create" | "snapshot_restore" | "sandbox_fork">
  | OperationHandle<SuspendResult, "sandbox_suspend">
  | OperationHandle<ResumeResult, "sandbox_resume">
  | OperationHandle<RenewResult, "sandbox_renew">
  | OperationHandle<SnapshotResult, "snapshot_capture">
  | OperationHandle<VolumeHandle, "volume_create">
  | OperationHandle<ArtifactDeletionResult, "snapshot_delete" | "volume_delete" | "image_delete">
  | OperationHandle<ImageBuildResult, "image_build">
  | OperationHandle<ExecOutput, "exec">
  | OperationHandle<DestroyValue, "destroy">
  | OperationHandle<void, "file_write" | "file_mkdir" | "file_remove">;

function decodeSuspend(result: RuntimeResult, ref: RecoveryReference): SuspendResult {
  if (result.kind !== "completed" || !ref.sandboxReference || ref.lifecycle?.action !== "suspend")
    throw asUnknown(ref);
  const value = SuspendResult.parse(result.value);
  assertSandboxReference(value.reference, ref.sandboxReference);

  if (
    value.preserve !== ref.lifecycle.preserve ||
    !["stopped", "suspended"].includes(value.observation.state)
  )
    throw asUnknown(ref, "Suspension evidence differs");

  if (value.observation.reference)
    assertSandboxReference(value.observation.reference, ref.sandboxReference);

  return value;
}

function decodeResume(result: RuntimeResult, ref: RecoveryReference): ResumeResult {
  if (result.kind !== "completed" || !ref.sandboxReference || ref.lifecycle?.action !== "resume")
    throw asUnknown(ref);
  const value = ResumeResult.parse(result.value);
  assertSandboxReference(value.reference, ref.sandboxReference);

  if (value.observation.state !== "running") throw asUnknown(ref, "Resume evidence differs");

  if (value.observation.reference)
    assertSandboxReference(value.observation.reference, ref.sandboxReference);

  return value;
}

function decodeRenew(result: RuntimeResult, ref: RecoveryReference): RenewResult {
  if (
    result.kind !== "completed" ||
    !("acknowledged" in result.value) ||
    !ref.sandboxReference ||
    !ref.renewal
  )
    throw asUnknown(ref);
  const value = RenewResult.parse(result.value);
  assertSandboxReference(value.reference, ref.sandboxReference);

  if (value.requested.forSeconds !== ref.renewal.forSeconds)
    throw asUnknown(ref, "Resolved renewal window differs");

  if (value.observation?.reference)
    assertSandboxReference(value.observation.reference, ref.sandboxReference);

  return value;
}

function sandboxInput(id: string, reference?: SandboxReference | null) {
  return reference ? { id, reference } : { id };
}

const credentialCleanup = new WeakMap<object, Promise<BeachsideError | undefined>>();

/** Use the OperationHandle type for consumer annotations. This compatibility runtime class remains supported. */
export class AdapterOperation<T, K extends OperationKind = OperationKind> {
  readonly durability = "process" as const;
  private first: RuntimeResult | undefined;
  #reference: RecoveryReference;
  get reference(): RecoveryReference {
    return this.#reference;
  }
  private continuing = false;
  private revision = 0;
  private persistence: Promise<void> = Promise.resolve();
  private persistedReference?: RecoveryReference;
  private terminal?: { value: T } | { error: Error };
  private pendingAt: number | null = null;
  private nextPollAt = 0;
  constructor(
    private readonly client: AdapterDirectClient,
    reference: RecoveryReference,
    private readonly decode: (value: RuntimeResult, ref: RecoveryReference) => T,
    first?: RuntimeResult,
    // SAFETY: default K is OperationKind; internal narrowed constructors pass a validated kind.
    readonly kind: K = reference.kind as K,
  ) {
    this.#reference = reference;
    certifyOperationReference(this, () => this.#reference);
    this.first = first;

    if (first?.kind === "pending")
      this.#reference = sealedReference({
        ...reference,
        token: first.token,
        tokenVersion: first.version,
      });

    // Submitted pending references were saved before constructing the handle; recovered
    // references are the caller's saved input. Later local revisions must be saved here.
    this.persistedReference = this.reference;

    if (first)
      noteOperation(
        this,
        first.kind,
        first.kind === "completed" ? "applied" : first.kind === "rejected" ? "none" : "possible",
      );
    instrument(this, "observe", client.telemetry, "beachside.operation.observe", {
      identity: this,
      origin: first ? activeTraceParent() : undefined,
    });
    instrument(this, "wait", client.telemetry, "beachside.operation.wait", {
      identity: this,
      effect: "applied",
      origin: first ? activeTraceParent() : undefined,
    });
    instrument(this, "continue", client.telemetry, "beachside.operation.continue", {
      identity: this,
      effect: "possible",
    });
  }
  /** Advance proven unsubmitted stages. Applications serialize continuation across processes. */
  async continue(options: { signal?: AbortSignal } = {}): Promise<this> {
    this.client.ensureOpen();

    if (this.continuing)
      throw new BeachsideError("CONFLICT", "Operation continuation is already active");
    assertSignal(options.signal);

    const signal = options.signal
      ? AbortSignal.any([this.client.signal, options.signal])
      : this.client.signal;

    this.continuing = true;
    this.revision++;
    this.first = undefined;
    this.terminal = undefined;
    this.pendingAt = null;
    this.nextPollAt = 0;

    try {
      await this.persistence;

      if (this.persistedReference !== this.reference) await this.persistReference();
      this.#reference = (await this.client.recover(this.reference)).reference;
      this.first = await continueOperation(
        this.client.session,
        this.reference.kind,
        {
          operationId: this.reference.operationId,
          submissionId: this.reference.submissionId,
          sandbox:
            this.reference.sandboxId &&
            !["create", "snapshot_restore", "sandbox_fork"].includes(this.reference.kind)
              ? sandboxInput(this.reference.sandboxId, this.reference.sandboxReference)
              : undefined,
          resource: this.reference.resource,
          mounts: this.reference.mounts,
          capture: this.reference.capture,
          token: this.reference.token,
          version: this.reference.tokenVersion,
        },
        this.reference,
        signal,
        async (token, tokenVersion) => {
          this.#reference = sealedReference({ ...this.reference, token, tokenVersion });
          await this.persistReference();
        },
      );

      if (this.first.kind === "pending") {
        this.#reference = sealedReference({
          ...this.reference,
          token: this.first.token,
          tokenVersion: this.first.version,
        });
        await this.persistReference();
      }

      return this;
    } catch (error) {
      if (error instanceof AdapterCheckpointError && error.outcome)
        throw new BeachsideError(
          "REFERENCE_SAVE_FAILED",
          error.message,
          "possible",
          this.client.checkedOutcome(this.reference, error.outcome),
          this.reference,
        );

      if (error instanceof AdapterError && error.code === "UNSUPPORTED")
        throw new UnsupportedFeatureError("operation continuation", [error.message]);
      throw asUnknown(
        this.reference,
        "Continuation could not finish; persist the latest operation reference",
      );
    } finally {
      this.continuing = false;
    }
  }

  private persistReference(): Promise<void> {
    const reference = this.reference;
    const saved = this.persistence.then(() => this.client.persistReference(reference));
    this.persistence = saved.then(
      () => {
        this.persistedReference = reference;
      },
      () => undefined,
    );

    return saved;
  }
  async observe(): Promise<T | null> {
    return this.observeWithSignal(this.client.signal);
  }
  private async observeWithSignal(signal: AbortSignal): Promise<T | null> {
    const revocation = credentialCleanup.get(this);

    if (!revocation) return this.observeResult(signal);

    const id = this.reference.sandboxId!;
    const ref = this.reference.sandboxReference ?? null;
    let value: T | null;

    try {
      value = await this.observeResult(signal);
    } catch (destroyError) {
      if (signal.aborted) throw destroyError;
      const failure = await raceAbort(revocation, signal).catch(() => undefined);

      if (failure)
        throw new SandboxCredentialRevocationError(
          failure,
          id,
          ref,
          undefined,
          destroyError,
          this.reference,
        );
      throw destroyError;
    }

    if (value === null) return null;

    // SAFETY: Only destroy operations populate the revocation map, after validating the provider result.
    const destroyOutcome = value as DestroyValue;

    const finalization = revocation.then((failure) => {
      if (!failure) releaseCredentialState(this.client, id, ref, revocation);

      return failure;
    });

    const failure = await raceAbort(finalization, signal).catch(() =>
      abortWaiting(this.reference, signal.reason, undefined, destroyOutcome),
    );

    if (failure)
      throw new SandboxCredentialRevocationError(
        failure,
        id,
        ref,
        destroyOutcome,
        undefined,
        this.reference,
      );

    return value;
  }
  private confirmedCredentialedDestroy(): DestroyValue | undefined {
    if (!credentialCleanup.has(this) || !this.terminal || !("value" in this.terminal)) return;

    // SAFETY: The revocation map only tracks destroy operations, and terminal values are decoded.
    return this.terminal.value as DestroyValue;
  }
  private async observeResult(signal: AbortSignal): Promise<T | null> {
    if (this.continuing)
      throw new BeachsideError("CONFLICT", "Operation continuation is already active");

    if (signal.aborted)
      abortWaiting(
        this.reference,
        signal.reason,
        this.first?.kind === "unknown"
          ? this.client.checkedOutcome(this.reference, this.first.outcome)
          : undefined,
        this.confirmedCredentialedDestroy(),
      );
    const revision = this.revision;

    if (this.terminal) {
      if ("error" in this.terminal) throw this.terminal.error;

      return this.terminal.value;
    }

    let result = this.first;
    const wasFirst = result !== undefined;
    this.first = undefined;

    if (result?.kind === "pending") {
      if (revision !== this.revision) return null;
      this.pendingAt = Date.now();
      this.nextPollAt = this.pendingAt + result.pollAfterMs;
      this.revision++;
      this.#reference = sealedReference({
        ...this.reference,
        token: result.token,
        tokenVersion: result.version,
      });
      await this.persistReference();

      return null;
    }

    if (!result) {
      let locallyValidated = false;

      const observed = await raceAbort(
        observeOperation(
          this.client.session,
          this.reference.kind,
          {
            operationId: this.reference.operationId,
            submissionId: this.reference.submissionId,
            sandbox:
              this.reference.sandboxId &&
              !["create", "snapshot_restore", "sandbox_fork"].includes(this.reference.kind)
                ? sandboxInput(this.reference.sandboxId, this.reference.sandboxReference)
                : undefined,
            resource: this.reference.resource,
            mounts: this.reference.mounts,
            lifecycle: this.reference.lifecycle,
            renewal: this.reference.renewal,
            capture: this.reference.capture,
            token: this.reference.token,
            version: this.reference.tokenVersion,
          },
          signal,
          this.reference.maxOutputBytes,
          () => {
            locallyValidated = true;
          },
        ),
        signal,
      ).catch((error) => {
        if (signal.aborted) abortWaiting(this.reference, signal.reason);

        if (
          !locallyValidated &&
          error instanceof AdapterError &&
          (error.code === "CONFLICT" || error.code === "INVALID_ARGUMENT")
        )
          throw new BeachsideError(error.code, error.message);

        return null;
      });

      if (revision !== this.revision) return null;

      if (!observed)
        throw asUnknown(this.reference, "No correlated provider observation is available");
      result = observed;
    }

    if (signal.aborted)
      abortWaiting(
        this.reference,
        signal.reason,
        result.kind === "unknown"
          ? this.client.checkedOutcome(this.reference, result.outcome)
          : undefined,
      );

    if (revision !== this.revision) return null;

    if (result.kind === "pending") {
      this.pendingAt = Date.now();
      this.nextPollAt = this.pendingAt + result.pollAfterMs;
      this.revision++;
      this.#reference = sealedReference({
        ...this.reference,
        token: result.token,
        tokenVersion: result.version,
      });
      await this.persistReference();

      return null;
    }

    if (result.kind === "unknown") {
      const outcome = this.client.checkedOutcome(this.reference, result.outcome);

      if (outcome?.kind === "snapshot_capture" && outcome.restart?.status === "failed")
        throw new BeachsideError("SOURCE_RESTART_FAILED", result.reason, "partial", outcome);
      throw asUnknown(this.reference, result.reason, outcome);
    }

    this.pendingAt = null;
    this.nextPollAt = 0;

    if (result.kind === "rejected") {
      // Only a submission response may certify no effect.
      if (!wasFirst) throw asUnknown(this.reference, "Observation cannot certify rejection");

      const error =
        result.code === "UNSUPPORTED"
          ? new UnsupportedFeatureError(this.reference.kind, [result.message])
          : new BeachsideError(result.code, result.message, "none");

      this.terminal = { error };
      throw error;
    }

    if ("retainedResources" in result.value) {
      noteRetainedResources(this, result.value.retainedResources.length);
      this.client.telemetry.correlate(this);
    }

    try {
      const value = this.decode(result, this.reference);
      this.terminal = { value };

      return value;
    } catch (error) {
      if (error instanceof OutcomeUnknownError) throw error;

      if (error instanceof NonzeroExitError || error instanceof NoExitCodeError) {
        this.terminal = { error };
        throw error;
      }

      throw asUnknown(this.reference, "Provider completion failed validation");
    }
  }
  async wait(options: { signal?: AbortSignal; pollMs?: number } = {}): Promise<T> {
    const pollMs = options.pollMs ?? 500;

    const signal = options.signal
      ? AbortSignal.any([this.client.signal, options.signal])
      : this.client.signal;

    if (!Number.isSafeInteger(pollMs) || pollMs < 50 || pollMs > 60_000)
      throw new BeachsideError("INVALID_ARGUMENT", "Invalid polling interval");

    while (true) {
      if (this.client.isClosed())
        abortWaiting(
          this.reference,
          this.client.signal.reason,
          this.first?.kind === "unknown"
            ? this.client.checkedOutcome(this.reference, this.first.outcome)
            : undefined,
          this.confirmedCredentialedDestroy(),
        );

      const confirmedRejection =
        this.first?.kind === "rejected" ||
        (this.terminal &&
          "error" in this.terminal &&
          this.terminal.error instanceof BeachsideError &&
          this.terminal.error.effect === "none");

      if (options.signal?.aborted && !confirmedRejection)
        abortWaiting(
          this.reference,
          options.signal.reason,
          this.first?.kind === "unknown"
            ? this.client.checkedOutcome(this.reference, this.first.outcome)
            : undefined,
          this.confirmedCredentialedDestroy(),
        );

      if (this.pendingAt !== null) {
        const eligibleAt = Math.max(this.nextPollAt, this.pendingAt + pollMs);
        const delay = Math.max(0, eligibleAt - Date.now());

        if (delay > 0)
          await waitDelay(delay, signal).catch((error) => abortWaiting(this.reference, error));
      }

      const value = await this.observeWithSignal(
        confirmedRejection ? this.client.signal : signal,
      ).catch((error) => {
        this.client.telemetry.poll(
          error instanceof BeachsideError && error.effect === "applied"
            ? "completed"
            : this.terminal &&
                "error" in this.terminal &&
                error instanceof BeachsideError &&
                error.effect === "none"
              ? "rejected"
              : "unknown",
        );

        throw error;
      });

      this.client.telemetry.poll(value === null ? "pending" : "completed");

      if (value !== null) return value;
    }
  }
}

// Shared only within one client/scope, never native execution-generation proof.
const processControls = new WeakMap<AdapterDirectClient, Map<string, { active: boolean }>>();

function processControl(client: AdapterDirectClient, sandboxId: string): { active: boolean } {
  let controls = processControls.get(client);

  if (!controls) {
    controls = new Map();
    processControls.set(client, controls);
  }

  let control = controls.get(sandboxId);

  if (!control) {
    control = { active: true };
    controls.set(sandboxId, control);
  }

  return control;
}

/** Use the SandboxHandle type for consumer annotations. This compatibility runtime class remains supported. */
export class AdapterSandbox {
  private invalidateProcessControl(): void {
    const controls = processControls.get(this.client);
    const control = controls?.get(this.id);

    if (control) control.active = false;
    controls?.delete(this.id);
  }
  #reference: SandboxReference | null;
  #observedUsage?: SandboxUsage;
  get reference(): SandboxReference | null {
    return this.#reference;
  }
  /** Record observed or resolved sandbox sizing/region onto this handle and any active telemetry call. */
  noteObservedUsage(usage: SandboxUsage): void {
    const nextRegion = usage.region ?? this.#observedUsage?.region;
    const nextResources = usage.resources ?? this.#observedUsage?.resources;

    if (nextRegion !== undefined || nextResources !== undefined) {
      this.#observedUsage = {
        ...(nextRegion !== undefined && { region: nextRegion }),
        ...(nextResources !== undefined && { resources: nextResources }),
      };
    }

    this.client.telemetry.noteMetadata({
      ...(nextRegion !== undefined && { region: nextRegion }),
      ...(nextResources !== undefined && {
        vcpus: nextResources.vcpus,
        memoryMiB: nextResources.memoryMiB,
      }),
    });
  }
  private operationMetadata(): OperationMetadata {
    const partition = this.#reference?.scope?.partition;

    const region =
      this.#observedUsage?.region ??
      partition?.region ??
      partition?.zone ??
      this.client.defaultUsage?.region;

    const resources = this.#observedUsage?.resources ?? this.client.defaultUsage?.resources;

    return {
      ...(region !== undefined && { region }),
      ...(resources?.vcpus !== undefined && { vcpus: resources.vcpus }),
      ...(resources?.memoryMiB !== undefined && { memoryMiB: resources.memoryMiB }),
    };
  }
  constructor(
    private readonly client: AdapterDirectClient,
    readonly id: string,
    reference: SandboxReference | null = null,
  ) {
    if (reference) {
      reference = validateResourceReference(reference);
      assertResourceScope(reference, { provider: client.provider, scope: client.scope });

      if (reference.kind !== "sandbox" || reference.nativeId !== id)
        throw new BeachsideError("INVALID_RESPONSE", "Sandbox identity differs");
    }

    this.#reference = reference ? freezeReference(reference) : null;
    const sandboxId = () => trackedSandboxRef(this);
    const metadata = () => this.operationMetadata();

    instrument(this, "capabilities", client.telemetry, "beachside.capabilities", {
      sandboxId,
      metadata,
    });
    instrument(this, "checkSnapshot", client.telemetry, "beachside.snapshot.check", {
      sandboxId,
      metadata,
    });
    instrument(this, "checkFork", client.telemetry, "beachside.sandbox.fork.check", {
      sandboxId,
      metadata,
    });

    instrument(this, "preview", client.telemetry, "beachside.sandbox.preview", {
      sandboxId,
      metadata,
    });
    instrument(this, "sshTarget", client.telemetry, "beachside.sandbox.ssh_target", {
      sandboxId,
      metadata,
    });
    instrument(this, "inspect", client.telemetry, "beachside.sandbox.inspect", {
      sandboxId,
      metadata,
    });
    instrument(this, "submitExec", client.telemetry, "beachside.exec.submit", {
      effect: "possible",
      sandboxId,
      metadata,
    });
    instrument(this, "exec", client.telemetry, "beachside.exec", {
      effect: "applied",
      sandboxId,
      metadata,
    });
    instrument(this, "listFiles", client.telemetry, "beachside.file.list", {
      sandboxId,
      metadata,
    });
    instrument(this, "fileExists", client.telemetry, "beachside.file.exists", {
      sandboxId,
      metadata,
    });
    instrument(this, "makeDirectory", client.telemetry, "beachside.file.mkdir", {
      effect: "applied",
      sandboxId,
      metadata,
    });
    instrument(this, "removeFile", client.telemetry, "beachside.file.remove", {
      effect: "applied",
      sandboxId,
      metadata,
    });
    instrument(this, "readDirectory", client.telemetry, "beachside.file.read_directory", {
      sandboxId,
      metadata,
    });
    instrument(this, "statFile", client.telemetry, "beachside.file.stat", { sandboxId, metadata });
    instrument(this, "copyFile", client.telemetry, "beachside.file.copy", {
      effect: "applied",
      sandboxId,
      metadata,
    });
    instrument(this, "moveFile", client.telemetry, "beachside.file.move", {
      effect: "applied",
      sandboxId,
      metadata,
    });
    instrument(this, "writeFileStream", client.telemetry, "beachside.file.write_stream", {
      effect: "applied",
      sandboxId,
      metadata,
    });
    instrument(this, "readFile", client.telemetry, "beachside.file.read", { sandboxId, metadata });
    instrument(this, "writeFile", client.telemetry, "beachside.file.write", {
      effect: "applied",
      sandboxId,
      metadata,
    });
    instrument(this, "submitDestroy", client.telemetry, "beachside.sandbox.submit_destroy", {
      effect: "possible",
      sandboxId,
      metadata,
    });
    instrument(this, "destroy", client.telemetry, "beachside.sandbox.destroy", {
      effect: "applied",
      sandboxId,
      metadata,
    });

    for (const [method, name] of [
      ["Suspend", "suspend"],
      ["Resume", "resume"],
      ["Renew", "renew"],
      ["Snapshot", "snapshot"],
      ["Fork", "fork"],
    ] as const) {
      instrument(this, `submit${method}`, client.telemetry, `beachside.sandbox.submit_${name}`, {
        effect: "possible",
        sandboxId,
        metadata,
      });
      instrument(this, name, client.telemetry, `beachside.sandbox.${name}`, {
        effect: "applied",
        sandboxId,
        metadata,
      });
    }

    instrument(this.processes, "reopen", client.telemetry, "beachside.process.reopen", {
      sandboxId,
      metadata,
    });
    instrument(this.terminals, "start", client.telemetry, "beachside.terminal.start", {
      effect: "possible",
      sandboxId,
      metadata,
    });
    instrument(this.terminals, "reopen", client.telemetry, "beachside.terminal.reopen", {
      sandboxId,
      metadata,
    });
    instrument(this.processes, "start", client.telemetry, "beachside.process.start", {
      effect: "possible",
      sandboxId,
      metadata,
    });
    instrument(this, "runSetup", client.telemetry, "beachside.sandbox.run_setup", {
      effect: "possible",
      sandboxId,
      metadata,
    });
  }
  /** Active or originating W3C trace ID for this sandbox, when tracing is enabled. */
  get traceId(): string | undefined {
    return activeTraceId() ?? recordedTraceId(this);
  }
  /** Owning client's CloudSync, used to isolate tracked sandbox records per client. */
  get syncClient(): CloudSync | null {
    return this.client.cloudSync;
  }
  private instrumentProcess(handle: ProcessHandle<ProcessOutputFormat>): void {
    const sandboxId = () => trackedSandboxRef(this);
    const metadata = () => this.operationMetadata();
    let exited = false;
    const originalWait = handle.wait.bind(handle);

    handle.wait = (options) => {
      if (exited) return originalWait(options);

      return this.client.telemetry.run(
        "beachside.process.wait",
        async () => {
          const result = await originalWait(options);

          exited = true;

          return result;
        },
        { sandboxId, metadata },
      );
    };

    instrument(handle, "terminate", this.client.telemetry, "beachside.process.terminate", {
      effect: "possible",
      sandboxId,
      metadata,
    });
    instrument(handle, "signal", this.client.telemetry, "beachside.process.signal", {
      effect: "possible",
      sandboxId,
      metadata,
    });
    instrument(handle, "status", this.client.telemetry, "beachside.process.status", {
      sandboxId,
      metadata,
    });
    instrument(handle, "disconnect", this.client.telemetry, "beachside.process.disconnect", {
      sandboxId,
      metadata,
    });
  }
  private instrumentTerminal(handle: TerminalHandle): void {
    const sandboxId = () => trackedSandboxRef(this);
    const metadata = () => this.operationMetadata();
    let exited = false;
    const originalWait = handle.wait.bind(handle);

    handle.wait = (options) => {
      if (exited) return originalWait(options);

      return this.client.telemetry.run(
        "beachside.terminal.wait",
        async () => {
          const result = await originalWait(options);

          exited = true;

          return result;
        },
        { sandboxId, metadata },
      );
    };

    instrument(handle, "terminate", this.client.telemetry, "beachside.terminal.terminate", {
      effect: "possible",
      sandboxId,
      metadata,
    });
    instrument(handle, "signal", this.client.telemetry, "beachside.terminal.signal", {
      effect: "possible",
      sandboxId,
      metadata,
    });
    instrument(handle, "status", this.client.telemetry, "beachside.terminal.status", {
      sandboxId,
      metadata,
    });
    instrument(handle, "disconnect", this.client.telemetry, "beachside.terminal.disconnect", {
      sandboxId,
      metadata,
    });
  }
  readonly terminals = {
    start: (input: StartTerminalInput, options: WaitOptions = {}): Promise<TerminalHandle> => {
      this.client.ensureOpen();
      const control = processControl(this.client, this.id);

      const launch = (tracedEnv: Record<string, string> | undefined) =>
        startProcess(
          this.client,
          sandboxInput(this.id, this.reference),
          {
            command: input.command,
            cwd: input.cwd,
            env: commandEnvironment(this.client, this, refreshActiveTraceParent(tracedEnv)),
            stdin: "pipe",
            output: { mode: "stream", format: "bytes" },
          },
          options,
          () => control.active,
          undefined,
          { columns: input.columns, rows: input.rows },
        ).then((process) => {
          const handle = terminalHandle(process);

          this.instrumentTerminal(handle);

          return handle;
        });

      if (input.trace === false) return launch(disableTraceEnv(input.env));

      if (input.trace !== true && this.shouldSkipImplicitCommandTrace(input.env))
        return launch(input.env);

      return this.resolveCommandTraceEnv(input.env, input.trace, options.signal).then(launch);
    },
    reopen: (
      reference: ProcessReference<"bytes">,
      options: WaitOptions = {},
    ): Promise<TerminalHandle> => {
      this.client.ensureOpen();

      if (reference?.profile !== "terminal")
        throw new BeachsideError("INVALID_ARGUMENT", "Expected terminal reference");
      const control = processControl(this.client, this.id);

      return reopenProcess(
        this.client,
        sandboxInput(this.id, this.reference),
        reference,
        options,
        () => control.active,
      ).then((process) => {
        const handle = terminalHandle(process);

        this.instrumentTerminal(handle);

        return handle;
      });
    },
  };
  readonly processes = {
    reopen: <F extends ProcessOutputFormat>(
      reference: ProcessReference<F>,
      options: WaitOptions = {},
    ): Promise<ProcessHandle<F>> => {
      this.client.ensureOpen();

      if (reference?.profile !== "process")
        throw new BeachsideError("INVALID_ARGUMENT", "Expected process reference");
      const control = processControl(this.client, this.id);

      return reopenProcess(
        this.client,
        sandboxInput(this.id, this.reference),
        reference,
        options,
        () => control.active,
      ).then((handle) => {
        this.instrumentProcess(handle);

        return handle;
      });
    },
    start: <F extends ProcessOutputFormat = "text">(
      input: StartProcessInput<F>,
      options: WaitOptions = {},
    ): Promise<ProcessHandle<F>> => {
      this.client.ensureOpen();

      const control = processControl(this.client, this.id);

      const launch = (tracedEnv: Record<string, string> | undefined) => {
        const refreshedEnv = refreshActiveTraceParent(tracedEnv);
        const hasEnv = refreshedEnv !== undefined || hasSandboxCredentials(this.client, this);

        return startProcess(
          this.client,
          sandboxInput(this.id, this.reference),
          hasEnv ? { ...input, env: commandEnvironment(this.client, this, refreshedEnv) } : input,
          options,
          () => control.active,
        ).then((handle) => {
          this.instrumentProcess(handle);

          return handle;
        });
      };

      if (input.trace === false) return launch(disableTraceEnv(input.env));

      if (input.trace !== true && this.shouldSkipImplicitCommandTrace(input.env))
        return launch(input.env);

      return this.resolveCommandTraceEnv(input.env, input.trace, options.signal).then(launch);
    },
  };
  async submitSuspend(
    options: WaitOptions = {},
  ): Promise<OperationHandle<SuspendResult, "sandbox_suspend">> {
    this.client.ensureOpen();
    assertSignal(options.signal);

    if (!this.reference) unsupported("Suspension without a verified sandbox reference");
    this.invalidateProcessControl();

    return this.client.submit(
      "sandbox_suspend",
      { sandbox: { id: this.id, reference: this.reference } },
      decodeSuspend,
      { ...options, sandboxId: this.id, sandboxReference: this.reference },
    );
  }
  async suspend(options: WaitOptions = {}): Promise<SuspendResult> {
    this.client.ensureOpen();
    assertSignal(options.signal);

    if (!this.reference) unsupported("Suspension without a verified sandbox reference");

    const precheck = await precheckSandboxCloud(this, "suspend", options.signal);

    const operation = await internalMethod(this.submitSuspend)(options);
    const result = await waitFor(this.client.telemetry, operation, options);

    await sandboxLifecycle(this, "suspended", precheck, operation.reference);

    return result;
  }
  async submitResume(
    options: WaitOptions = {},
  ): Promise<OperationHandle<ResumeResult, "sandbox_resume">> {
    this.client.ensureOpen();
    assertSignal(options.signal);

    if (!this.reference) unsupported("Resumption without a verified sandbox reference");
    this.invalidateProcessControl();

    return this.client.submit(
      "sandbox_resume",
      { sandbox: { id: this.id, reference: this.reference } },
      decodeResume,
      { ...options, sandboxId: this.id, sandboxReference: this.reference },
    );
  }
  /**
   * Resume a suspended sandbox. When it comes back without its processes (`execution: "fresh"`),
   * the startup steps recorded by setup run again; pass `recordedStartup: "skip"` to leave them.
   */
  async resume(
    options: WaitOptions & SetupRunOptions & { recordedStartup?: "run" | "skip" } = {},
  ): Promise<ResumeResult> {
    const { onSetupOutput, onSetupStep, setupTimeoutSeconds, recordedStartup, ...wait } = options;

    const setupOptions = runOptions({ onSetupOutput, onSetupStep, setupTimeoutSeconds });

    validateSetupOptions(setupOptions);
    this.client.ensureOpen();
    assertSignal(wait.signal);

    if (!this.reference) unsupported("Resumption without a verified sandbox reference");

    const precheck = await precheckSandboxCloud(this, "resume", wait.signal);

    const operation = await internalMethod(this.submitResume)(wait);
    const result = await waitFor(this.client.telemetry, operation, wait);

    await sandboxLifecycle(this, "created", precheck, operation.reference);

    if (result.execution === "fresh" && recordedStartup !== "skip" && this.client.session.exec)
      await startupAfterResume(this, this.setupHost(), setupOptions, wait.signal);

    return result;
  }
  /** What setup did on this handle during create, restore, resume or `runSetup`, or null. */
  get setupReport(): SetupReport | null {
    return setupReportOf(this);
  }
  /**
   * Run setup steps on this sandbox. Steps the sandbox already recorded, in the same order, are
   * skipped unless `force`. A failure throws `SetupFailedError` and keeps the sandbox.
   */
  async runSetup(
    input: Pick<SetupCreateOptions, "setup" | "startup"> & SetupRunOptions & RunSetupOptions,
    options: { signal?: AbortSignal } = {},
  ): Promise<SetupReport> {
    this.client.ensureOpen();

    const { force, recordedStartup, record, env, runStartup, trace, ...rest } = input;

    validateSetupOptions(rest);

    const extra: RunSetupOptions = { force: force ?? false };

    if (env !== undefined) {
      validateSetupEnv(env);
      extra.env = { ...env };
    }

    if (recordedStartup !== undefined) extra.recordedStartup = recordedStartup;

    if (record !== undefined) extra.record = record;

    if (runStartup === false) extra.runStartup = false;

    if (trace !== undefined) extra.trace = trace;

    return runSetupOn(this, this.setupHost(), { ...rest, ...extra }, options.signal);
  }
  /** @internal How setup reaches this sandbox. */
  setupHost(): SetupHost {
    const session = this.client.session;

    return {
      streams: session.processes?.supports?.execCapture === "bytes" && !!session.processes.start,
      target: (box, hostOptions) => {
        const trace = hostOptions?.trace;

        const target: SetupTarget = {
          exec: (input, options) =>
            box.exec(trace !== undefined ? { ...input, trace } : input, options),
        };

        if (session.files?.write)
          target.writeFile = (path, bytes, options) => box.writeFile(path, bytes, options);

        return target;
      },
    };
  }
  async submitRenew(
    input?: RenewRequest,
    options: WaitOptions = {},
  ): Promise<OperationHandle<RenewResult, "sandbox_renew">> {
    this.client.ensureOpen();
    assertSignal(options.signal);

    const request =
      input === undefined
        ? undefined
        : validateResourceInput(RenewRequest, input, "Invalid renewal window");

    if (!this.reference) unsupported("Lifetime renewal without a verified sandbox reference");

    return this.client.submit(
      "sandbox_renew",
      { sandbox: { id: this.id, reference: this.reference }, ...request },
      decodeRenew,
      { ...options, sandboxId: this.id, sandboxReference: this.reference },
    );
  }
  async renew(input?: RenewRequest, options: WaitOptions = {}): Promise<RenewResult> {
    return waitFor(
      this.client.telemetry,
      await internalMethod(this.submitRenew)(input, options),
      options,
    );
  }
  async submitSnapshot(
    request: SnapshotRequest = {},
    options: WaitOptions = {},
  ): Promise<OperationHandle<SnapshotResult, OperationKind>> {
    this.client.ensureOpen();
    assertSignal(options.signal);
    request = validateResourceInput(SnapshotRequest, request, "Invalid snapshot request");

    const signal = AbortSignal.any([
      this.client.signal,
      ...(options.signal ? [options.signal] : []),
    ]);

    const plan = await this.checkSnapshotWithSignal(request, signal);

    if (plan.status === "unsupported") throw new UnsupportedFeatureError("snapshot", [plan.reason]);

    if (plan.status !== "supported") throw new BeachsideError("UNAVAILABLE", plan.reason, "none");

    assertSignal(signal);
    this.invalidateProcessControl();

    return this.client.submit(
      "snapshot_capture",
      {
        sandbox: sandboxInput(this.id, this.reference),
        request,
        expectation: { profile: plan.value.profile, sourceState: plan.value.sourceState },
      },
      (result, ref) => {
        if (result.kind !== "completed" || !("snapshot" in result.value)) throw asUnknown(ref);

        return decodeCapture(this.client, result.value, ref);
      },
      {
        ...options,
        sandboxId: this.id,
        sandboxReference: this.reference ?? undefined,
        capture: { profile: plan.value.profile, sourceState: plan.value.sourceState },
      },
    );
  }
  async snapshot(
    request: SnapshotRequest = {},
    options: WaitOptions = {},
  ): Promise<SnapshotResult> {
    return waitFor(
      this.client.telemetry,
      await internalMethod(this.submitSnapshot)(request, options),
      options,
    );
  }
  /**
   * Fork this sandbox with the provider's native fork. The fork is a new sandbox that inherits
   * the source's files (and, where the provider copies memory, its processes) and network
   * policy. Providers without a native fork reject with UNSUPPORTED; Beachside never emulates a
   * fork with a snapshot and restore.
   */
  async submitFork(
    request: ForkRequest = {},
    options: WaitOptions = {},
  ): Promise<OperationHandle<SandboxHandle<true>, "sandbox_fork">> {
    this.client.ensureOpen();
    assertSignal(options.signal);
    request = validateResourceInput(ForkRequest, request, "Invalid fork request");

    const signal = AbortSignal.any([
      this.client.signal,
      ...(options.signal ? [options.signal] : []),
    ]);

    const plan = await this.checkForkWithSignal(request, signal);

    if (plan.status === "unsupported") throw new UnsupportedFeatureError("fork", [plan.reason]);

    if (plan.status !== "supported") throw new BeachsideError("UNAVAILABLE", plan.reason, "none");

    // checkForkWithSignal reports a missing reference as unsupported.
    const reference = this.reference!;
    assertSignal(signal);

    return this.client.submit(
      "sandbox_fork",
      { sandbox: { id: this.id, reference }, request },
      (result, recovery) => {
        if (
          result.kind !== "completed" ||
          !("id" in result.value) ||
          result.value.state !== "running"
        )
          throw new OutcomeUnknownError(recovery);

        return new AdapterSandbox(this.client, result.value.id, result.value.reference ?? null);
      },
      { ...options, resource: reference },
    );
  }
  async fork(
    request: ForkRequest & { name?: string; trace?: boolean } = {},
    options: WaitOptions = {},
  ): Promise<SandboxHandle<true>> {
    const { name, trace: traceOption, ...forkRequest } = request;

    if (traceOption === true) {
      this.client.cloudSync?.warnTrace(
        "Tracing env skipped on fork: fork cannot replace sandbox-wide env; pass trace: true on exec() instead.",
      );
    }

    let observedUsage: SandboxUsage | undefined;

    const forked = await syncedCreate(
      this.client.cloudSync,
      { ...forkRequest, ...(name !== undefined && { name }) },
      options.signal,
      async (registration) => {
        this.client.telemetry.noteSandbox(registration?.id);

        const operation = await internalMethod(this.submitFork)(forkRequest, options);
        const box = await waitFor(this.client.telemetry, operation, options);

        return { box, operationReference: operation.reference };
      },
      "fork",
      (usage) => {
        observedUsage = usage;
      },
    );

    forked.noteObservedUsage(
      observedUsage ??
        sandboxUsage({
          requested: this.client.defaultUsage?.resources,
          reference: forked.reference,
          region: this.client.defaultUsage?.region,
        }),
    );

    const parentCtx = getSandboxTraceContext(this);

    const networkPolicy =
      parentCtx?.networkPolicy ??
      (this.client.defaultNetworkAllowlist !== undefined
        ? "allow"
        : this.client.session.defaultNetworkPolicy);

    const traceDisabled =
      traceOption === false || (traceOption !== true && parentCtx?.traceDisabled);

    setSandboxTraceContext(forked, {
      ...(traceDisabled && { traceDisabled: true }),
      ...(parentCtx?.customOtel && { customOtel: true }),
      ...(networkPolicy && { networkPolicy }),
    });

    return forked;
  }
  /**
   * Whether this sandbox can fork natively with these options, without any effect. Beyond the
   * declared options it runs the adapter's read-only fork checks against this source (its state,
   * mounts, egress, merged labels), so `supported` means `fork()` would be sent.
   */
  async checkFork(request: ForkRequest = {}): Promise<Support<ForkCapabilities>> {
    const signal = this.client.signal;
    const plan = await this.checkForkWithSignal(request, signal);

    if (plan.status !== "supported") return plan;

    try {
      await raceAbort(
        prepareOperation(
          this.client.session,
          "sandbox_fork",
          { sandbox: { id: this.id, reference: this.reference! }, request },
          signal,
        ),
        signal,
      );
    } catch (error) {
      if (!(error instanceof AdapterError)) throw error;

      if (error.code === "UNSUPPORTED" || error.code === "INVALID_ARGUMENT")
        return { status: "unsupported", reason: error.message };

      if (["CONFLICT", "UNAVAILABLE", "CAPACITY"].includes(error.code))
        return { status: "unavailable", reason: error.message };

      throw new BeachsideError(error.code, error.message);
    }

    return plan;
  }
  private async checkForkWithSignal(
    request: ForkRequest,
    signal: AbortSignal,
  ): Promise<Support<ForkCapabilities>> {
    assertSignal(signal);
    request = validateResourceInput(ForkRequest, request, "Invalid fork request");

    if (hasSandboxCredentials(this.client, this))
      return { status: "unsupported", reason: "Sandbox credentials cannot be carried into a fork" };

    if (!this.reference)
      return { status: "unsupported", reason: "Fork needs a verified sandbox reference" };

    const caps = await internalMethod(this.client.capabilities)(
      { sandbox: sandboxInput(this.id, this.reference) },
      { signal },
    );

    if (caps.fork.status !== "supported") return caps.fork;

    const problem = forkOptionProblem(caps.fork.value.options, request);

    return problem ? { status: "unsupported", reason: problem } : caps.fork;
  }
  async capabilities(): Promise<AdapterCapabilities> {
    const capabilities = await internalMethod(this.client.capabilities)({
      sandbox: sandboxInput(this.id, this.reference),
    });

    if (!hasSandboxCredentials(this.client, this)) return capabilities;

    return {
      ...capabilities,
      fork: { status: "unsupported", reason: "Sandbox credentials cannot be carried into a fork" },
      snapshots: {
        ...capabilities.snapshots,
        capture: {
          status: "unsupported",
          reason: "Sandbox credentials cannot be carried into a snapshot",
        },
      },
    };
  }
  async checkSnapshot(request: SnapshotRequest = {}): Promise<Support<SnapshotPlan>> {
    return this.checkSnapshotWithSignal(request, this.client.signal);
  }
  private async checkSnapshotWithSignal(
    request: SnapshotRequest,
    signal: AbortSignal,
  ): Promise<Support<SnapshotPlan>> {
    assertSignal(signal);
    request = validateResourceInput(SnapshotRequest, request, "Invalid snapshot request");

    if (hasSandboxCredentials(this.client, this))
      return {
        status: "unsupported",
        reason: "Sandbox credentials cannot be carried into a snapshot",
      };

    const caps = await internalMethod(this.client.capabilities)(
      { sandbox: sandboxInput(this.id, this.reference) },
      { signal },
    );

    if (caps.snapshots.capture.status !== "supported")
      return resolveSnapshot(caps.snapshots.capture, request, "unknown");

    const state = this.client.session.inspect
      ? (await internalMethod(this.inspect)({ signal })).state
      : "unknown";

    return resolveSnapshot(caps.snapshots.capture, request, state);
  }
  supports(
    feature:
      | "inspect"
      | "exec"
      | "readFile"
      | "writeFile"
      | "destroy"
      | "readDirectory"
      | "walkFiles"
      | "readTextLines"
      | "statFile"
      | "readFileStream"
      | "writeFileStream"
      | "copyFile"
      | "moveFile"
      | "listFiles"
      | "fileExists"
      | "makeDirectory"
      | "removeFile",
  ): boolean {
    if (feature === "inspect") return !!this.client.session.inspect;

    if (feature === "exec")
      return !!this.client.session.exec && !!this.client.session.supports.exec;

    if (feature === "readFile") return !!this.client.session.files?.read;

    if (feature === "writeFile") return !!this.client.session.files?.write;

    if (feature === "readDirectory") return !!this.client.session.files?.readDirectory;

    if (feature === "walkFiles") return !!this.client.session.files?.readDirectory;

    if (feature === "readTextLines") return !!this.client.session.files?.readStream;

    if (feature === "statFile") return !!this.client.session.files?.stat;

    if (feature === "readFileStream") return !!this.client.session.files?.readStream;

    if (feature === "writeFileStream") return !!this.client.session.files?.writeStream;

    if (feature === "copyFile") return !!this.client.session.files?.copy;

    if (feature === "moveFile") return !!this.client.session.files?.move;

    if (feature === "listFiles") return !!this.client.session.files?.list;

    if (feature === "fileExists") return !!this.client.session.files?.exists;

    if (feature === "makeDirectory") return !!this.client.session.files?.makeDirectory;

    if (feature === "removeFile") return !!this.client.session.files?.remove;

    return true;
  }
  async inspect(options: WaitOptions = {}): Promise<SandboxInfo> {
    this.client.ensureOpen();

    if (!this.client.session.inspect) unsupported("inspect");

    assertSignal(options.signal);

    const timeout = AbortSignal.timeout(30000);

    const signal = AbortSignal.any([
      this.client.signal,
      ...(options.signal ? [options.signal] : []),
      timeout,
    ]);

    try {
      const result = await readWhileOpen(
        this.client,
        raceAbort(
          this.client.session.inspect(sandboxInput(this.id, this.reference), {
            signal,
            deadline: Date.now() + 30000,
          }),
          signal,
        ),
      );

      if (!result) throw new BeachsideError("NOT_FOUND", "Sandbox is missing, expired, or deleted");

      if (result.id !== this.id)
        throw new BeachsideError(
          "INVALID_RESPONSE",
          "Provider returned another sandbox",
          "unknown",
        );

      const { id: _id, ...facts } = result;

      const parsed = SandboxInfoSchema.safeParse({
        ...unknownSandboxFacts(),
        reference: this.reference,
        nativeState: null,
        ...facts,
        observedAt: new Date().toISOString(),
      });

      if (!parsed.success)
        throw new BeachsideError("INVALID_RESPONSE", "Invalid sandbox inspection");

      const info = {
        ...parsed.data,
        resources: parsed.data.resources ?? unknownSandboxFacts().resources,
      };

      if (info.reference) {
        if (info.reference.nativeId !== this.id)
          throw new BeachsideError("INVALID_RESPONSE", "Provider sandbox identity differs");
        assertResourceScope(info.reference, {
          provider: this.client.provider,
          scope: this.client.scope,
        });

        if (this.reference) assertSandboxReference(info.reference, this.reference);
      }

      if (info.resources.status === "known") {
        this.noteObservedUsage(
          sandboxUsage({
            observed: info.resources,
            reference: info.reference ?? this.reference,
            region: this.client.defaultUsage?.region,
          }),
        );
      }

      return info;
    } catch (error) {
      assertSignal(options.signal);

      if (timeout.aborted) throw new BeachsideError("TIMEOUT", "Sandbox inspection timed out");

      if (error instanceof AdapterError) throw new BeachsideError(error.code, error.message);
      throw error;
    }
  }
  /** Resolve access to an existing running sandbox; URL availability is not readiness. */
  async preview(port: number, options: { signal?: AbortSignal } = {}): Promise<Preview> {
    this.client.ensureOpen();

    if (!PreviewPort.safeParse(port).success)
      throw new BeachsideError(
        "INVALID_ARGUMENT",
        "Preview port must be an integer from 1 through 65535",
      );

    if (!this.client.session.preview) unsupported("preview");
    assertSignal(options.signal);
    const timeout = AbortSignal.timeout(30000);

    const signal = AbortSignal.any([
      this.client.signal,
      ...(options.signal ? [options.signal] : []),
      timeout,
    ]);

    try {
      const result = await readWhileOpen(
        this.client,
        raceAbort(
          this.client.session.preview(
            { sandbox: sandboxInput(this.id, this.reference), port },
            { signal, deadline: Date.now() + 30000 },
          ),
          signal,
        ),
      );

      const parsed = PreviewResult.safeParse(result);

      if (!parsed.success)
        throw new BeachsideError("INVALID_RESPONSE", "Invalid preview access response");

      return parsed.data;
    } catch (error) {
      assertSignal(options.signal);

      if (timeout.aborted) throw new BeachsideError("TIMEOUT", "Preview access timed out");

      if (error instanceof AdapterError) throw new BeachsideError(error.code, error.message);

      if (error instanceof BeachsideError) throw error;
      throw new BeachsideError("UNAVAILABLE", "Preview access is unavailable");
    }
  }
  /**
   * The grant this handle carries: status, integrations, variable names and expiry, never the
   * token. `none` for a sandbox created without a grant, or reopened through another connection,
   * since grants stay in the process that created the sandbox.
   */
  grant(): SandboxGrantStatus {
    return sandboxGrantStatus(this.client, this);
  }
  /**
   * Extend this sandbox's grant to `ttlSeconds` from now (the credential broker allows up to 7
   * days). Commands keep the same token, so running processes need no restart.
   */
  async renewGrant(options: {
    ttlSeconds: number;
    signal?: AbortSignal;
  }): Promise<SandboxGrantStatus> {
    this.client.ensureOpen();

    return renewSandboxGrant(this.client, this, options.ttlSeconds, options.signal);
  }
  /**
   * A destination a standard SSH client can open on this running sandbox, resolved by the
   * adapter's provider-native SSH service. With `publicKey`, adapters whose targets authenticate
   * by the caller's key authorize it first. The target can carry credentials: keep it in memory.
   */
  async sshTarget(options: { publicKey?: string; signal?: AbortSignal } = {}): Promise<SshTarget> {
    this.client.ensureOpen();
    const ssh = this.client.session.ssh;

    if (!ssh) unsupported("SSH target");
    let publicKey: string | undefined;

    if (options.publicKey !== undefined) {
      const parsed = SshPublicKey.safeParse(options.publicKey);

      if (!parsed.success)
        throw new BeachsideError(
          "INVALID_ARGUMENT",
          "publicKey must be an OpenSSH public key line such as ssh-ed25519 AAAA...",
        );

      if (ssh.supports.publicKey !== "unused") publicKey = parsed.data;
    } else if (ssh.supports.publicKey === "required")
      throw new BeachsideError("INVALID_ARGUMENT", "This adapter's SSH targets need publicKey");

    assertSignal(options.signal);
    const timeout = AbortSignal.timeout(30000);

    const signal = AbortSignal.any([
      this.client.signal,
      ...(options.signal ? [options.signal] : []),
      timeout,
    ]);

    const request: Parameters<typeof ssh.target>[0] = {
      sandbox: sandboxInput(this.id, this.reference),
    };

    if (publicKey) request.publicKey = publicKey;

    try {
      const result = await readWhileOpen(
        this.client,
        raceAbort(ssh.target(request, { signal, deadline: Date.now() + 30000 }), signal),
      );

      const parsed = SshTargetResult.safeParse(result);

      if (!parsed.success || !sshTargetMatches(parsed.data, ssh.supports))
        throw new BeachsideError("INVALID_RESPONSE", "Invalid SSH target response");

      return parsed.data;
    } catch (error) {
      assertSignal(options.signal);

      if (timeout.aborted) throw new BeachsideError("TIMEOUT", "SSH target timed out");

      if (error instanceof AdapterError) throw new BeachsideError(error.code, error.message);

      if (error instanceof BeachsideError) throw error;
      throw new BeachsideError("UNAVAILABLE", "SSH target is unavailable");
    }
  }
  private shouldSkipImplicitCommandTrace(env: Record<string, string> | undefined): boolean {
    if (!this.client.shouldAutoTraceGuest() || hasUserOtelEnv(env)) return true;
    const ctx = getSandboxTraceContext(this);

    return Boolean(ctx?.traceDisabled || ctx?.customOtel);
  }
  private async resolveCommandTraceEnv(
    env: Record<string, string> | undefined,
    traceOption: boolean | undefined,
    signal?: AbortSignal,
  ): Promise<Record<string, string> | undefined> {
    if (traceOption === false) return disableTraceEnv(env);

    const explicit = traceOption === true;

    if (!explicit && this.shouldSkipImplicitCommandTrace(env)) return env;

    const ctx = getSandboxTraceContext(this);

    const networkPolicy =
      ctx?.networkPolicy ??
      (this.client.defaultNetworkAllowlist !== undefined
        ? "allow"
        : this.client.session.defaultNetworkPolicy);

    const traceEnv = await this.client.resolveTraceEnv(
      {
        sandboxId: trackedSandboxRef(this) ?? activeOperationContext()?.sandboxId,
        networkPolicy,
        explicit,
      },
      signal,
    );

    if (!traceEnv) return env;

    return mergeTraceEnv(env, traceEnv, explicit);
  }
  private async withTraceExec(
    input: ExecInput | readonly string[],
    signal?: AbortSignal,
  ): Promise<ExecInput | readonly string[]> {
    if (Array.isArray(input) || !("command" in input)) {
      const tracedEnv = await this.resolveCommandTraceEnv(undefined, undefined, signal);

      return tracedEnv ? { command: { kind: "argv", argv: [...input] }, env: tracedEnv } : input;
    }

    const { trace: traceOption, ...rest } = input;
    const tracedEnv = await this.resolveCommandTraceEnv(rest.env, traceOption, signal);

    return tracedEnv !== undefined ? { ...rest, env: tracedEnv } : rest;
  }
  async submitExec(
    input: ExecInput | readonly string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<OperationHandle<ExecOutput, OperationKind>> {
    if (!this.supports("exec")) unsupported("exec");
    // Validate and snapshot finite stdin synchronously before any async trace token mint.
    const request = validateExec(input);
    const max = this.client.session.supports.exec!.maxOutputBytes;

    if (request.maxOutputBytes > max) unsupported("requested output limit");

    const traceOption = !Array.isArray(input) && "command" in input ? input.trace : undefined;

    const env = refreshActiveTraceParent(
      await this.resolveCommandTraceEnv(request.env, traceOption, options.signal),
    );

    return this.client.submit(
      "exec",
      {
        sandbox: sandboxInput(this.id, this.reference),
        command: request.command,
        cwd: request.cwd,
        env: commandEnvironment(this.client, this, env),
        stdin: request.stdin,
        deadlineSeconds: request.deadlineSeconds,
        maxOutputBytes: request.maxOutputBytes,
      },
      (result, ref) => {
        if (result.kind !== "completed" || !("stdout" in result.value)) throw asUnknown(ref);
        const output = result.value;

        if (!(output.stdout instanceof Uint8Array) || !(output.stderr instanceof Uint8Array))
          throw asUnknown(ref);

        return checkExec(
          execOutput(output.exitCode, output.stdout, output.stderr, output.truncated),
        );
      },
      {
        ...options,
        sandboxId: this.id,
        sandboxReference: this.reference ?? undefined,
        maxOutputBytes: request.maxOutputBytes,
      },
    );
  }
  async exec(input: ExecInput | readonly string[], options: ExecOptions = {}): Promise<ExecOutput> {
    const streamed = !Array.isArray(input) && "command" in input && stdinNeedsStream(input.stdin);

    // Streamed input runs on the process transport; without a callback, output is only captured.
    if (options.onOutput !== undefined || streamed) {
      this.client.ensureOpen();
      const control = processControl(this.client, this.id);

      let execution =
        (!Array.isArray(input) && "command" in input && input.trace !== undefined) ||
        this.client.shouldAutoTraceGuest()
          ? await this.withTraceExec(input, options.signal)
          : input;

      if (!Array.isArray(execution) && "command" in execution && execution.env?.TRACEPARENT) {
        const refreshed = refreshActiveTraceParent(execution.env);

        if (refreshed !== execution.env) execution = { ...execution, env: refreshed };
      }

      if (hasSandboxCredentials(this.client, this)) {
        const request: ExecInput =
          "command" in execution ? execution : { command: { kind: "argv", argv: [...execution] } };

        execution = { ...request, env: commandEnvironment(this.client, this, request.env) };
      }

      return callbackExec(
        this.client,
        sandboxInput(this.id, this.reference),
        () => control.active,
        execution,
        options.onOutput ? options : { ...options, onOutput: () => undefined },
      );
    }

    return waitFor(
      this.client.telemetry,
      await internalMethod(this.submitExec)(input, options),
      options,
    );
  }
  /** Decode the complete bounded file as UTF-8, replacing malformed sequences and consuming its BOM. */
  async readTextFile(path: string, options: FileReadOptions = {}): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path, options));
  }
  /** Encode UTF-8 using the byte write's limits, cancellation and no-clobber default. */
  async writeTextFile(path: string, text: string, options: FileWriteOptions = {}): Promise<void> {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- JavaScript callers must not silently coerce non-text input during UTF-8 encoding.
    if (typeof text !== "string")
      throw new BeachsideError("INVALID_ARGUMENT", "Expected text string");

    await this.writeFile(path, new TextEncoder().encode(text), options);
  }
  async readDirectory(
    path: string,
    options: ReadOptions = {},
  ): Promise<import("@beachside/adapter").DirectoryResult> {
    this.client.ensureOpen();
    fileOptions(options);
    path = directoryPath(path);
    const files = this.client.session.files;

    if (!files?.readDirectory) unsupported("readDirectory");

    const result = await directoryListingRead(
      (ctx) => files.readDirectory!({ sandbox: sandboxInput(this.id, this.reference), path }, ctx),
      this.client.signal,
      options,
    );

    return directoryResult(result);
  }
  /** Depth-first traversal, with complete listings and no descent into links or unknown entries. */
  walkFiles(path: string, options: WalkFilesOptions = {}): AsyncIterable<WalkFileEntry> {
    this.client.ensureOpen();
    fileOptions(options);
    path = directoryPath(path);

    return walkFiles(
      path,
      (child) => this.readDirectory(child, options),
      () => {
        this.client.ensureOpen();

        if (options.signal?.aborted)
          throw new BeachsideError("WAIT_ABORTED", "Traversal cancelled");
      },
      options,
    );
  }
  /** Incrementally decode UTF-8 lines, removing LF/CRLF delimiters and bounding each line. */
  readTextLines(path: string, options: ReadTextLinesOptions = {}): AsyncIterable<string> {
    return readTextLines(
      this.readFileStream(path, options),
      () => {
        this.client.ensureOpen();

        if (options.signal?.aborted)
          throw new BeachsideError("WAIT_ABORTED", "Text read cancelled");
      },
      options,
    );
  }
  async statFile(
    path: string,
    options: ReadOptions & { followSymlinks?: boolean } = {},
  ): Promise<import("@beachside/adapter").FileStat> {
    this.client.ensureOpen();
    fileOptions(options);
    path = directoryPath(path);
    const files = this.client.session.files;

    if (!files?.stat) unsupported("statFile");

    const result = await directoryRead(
      (ctx) =>
        files.stat!(
          {
            sandbox: sandboxInput(this.id, this.reference),
            path,
            followSymlinks: options.followSymlinks ?? false,
          },
          ctx,
        ),
      this.client.signal,
      options,
    );

    const parsed = z
      .strictObject({
        type: z.enum(["file", "directory", "symlink", "unknown"]),
        sizeBytes: z.number().int().nonnegative().safe().optional(),
        modifiedAt: z.iso.datetime({ offset: true }).optional(),
        mode: z.number().int().nonnegative().optional(),
      })
      .safeParse(result);

    if (!parsed.success) throw new BeachsideError("INVALID_RESPONSE", "Invalid file metadata");

    return parsed.data;
  }
  readFileStream(path: string, options: FileStreamOptions = {}): AsyncIterable<Uint8Array> {
    return this.client.telemetry.iterate(
      "beachside.file.read_stream",
      this.#streamFile(path, options),
      options.signal ? AbortSignal.any([options.signal, this.client.signal]) : this.client.signal,
      () => trackedSandboxRef(this),
      () => this.operationMetadata(),
    );
  }
  /** The uninstrumented stream, for calls such as a large `readFile` that own the telemetry. */
  #streamFile(path: string, options: FileStreamOptions): AsyncIterable<Uint8Array> {
    this.client.ensureOpen();
    fileOptions(options);
    validateFilePath(path);
    const files = this.client.session.files;

    if (!files?.readStream) unsupported("readFileStream");

    return streamFile(
      (ctx) => files.readStream!({ sandbox: sandboxInput(this.id, this.reference), path }, ctx),
      this.client.signal,
      options,
      this.client.transferPolicy,
    );
  }
  async writeFileStream(
    path: string,
    bytes: AsyncIterable<Uint8Array>,
    options: FileStreamWriteOptions = {},
  ): Promise<number> {
    this.client.ensureOpen();
    fileOptions(options);
    validateFilePath(path);
    const files = this.client.session.files;

    if (!files?.writeStream) unsupported("writeFileStream");

    if (options.signal?.aborted)
      throw new BeachsideError("WAIT_ABORTED", "File transfer cancelled");

    const retained: Parameters<
      NonNullable<import("@beachside/adapter").FileTransferContext["retain"]>
    >[0] = {};

    try {
      return await writeStream(
        (input, ctx) =>
          files.writeStream!(
            {
              sandbox: sandboxInput(this.id, this.reference),
              path,
              bytes: input,
              overwrite: options.overwrite ?? false,
            },
            ctx,
          ),
        bytes,
        this.client.signal,
        options,
        this.client.transferPolicy,
        (details) =>
          Object.assign(
            retained,
            details,
            retained.effect === "applied" ? { effect: "applied" } : {},
          ),
      );
    } catch (error) {
      if (
        !(error instanceof FilesystemError) &&
        ((error instanceof BeachsideError &&
          ["WAIT_ABORTED", "CLIENT_CLOSED", "TIMEOUT", "INVALID_RESPONSE"].includes(error.code)) ||
          !!retained.temporaryPaths?.length)
      ) {
        const failure = new FilesystemError(
          error instanceof BeachsideError ? error.code : "UNAVAILABLE",
          error instanceof BeachsideError ? error.message : "File input stream failed",
          {
            destination: path,
            ...retained,
            effect:
              retained.effect ??
              (options.signal?.aborted && !this.client.signal.aborted ? "possible" : "unknown"),
          },
        );

        failure.cause = error;
        throw failure;
      }

      throw error;
    }
  }
  async copyFile(
    source: string,
    destination: string,
    options: { overwrite?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    return this.transferFile("copy", source, destination, options);
  }
  async moveFile(
    source: string,
    destination: string,
    options: { overwrite?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    return this.transferFile("move", source, destination, options);
  }
  private async transferFile(
    kind: "copy" | "move",
    source: string,
    destination: string,
    options: { overwrite?: boolean; signal?: AbortSignal },
  ): Promise<void> {
    this.client.ensureOpen();
    fileOptions(options);
    source = directoryPath(source);
    destination = directoryPath(destination);

    if (source === destination || source === "/" || destination === "/")
      throw new BeachsideError("INVALID_ARGUMENT", "Invalid filesystem source or destination");
    const files = this.client.session.files;
    const operation = files?.[kind]?.bind(files);

    if (!operation) unsupported(kind + "File");

    if (options.signal?.aborted)
      throw new BeachsideError("WAIT_ABORTED", "Filesystem operation cancelled");

    const retained: Parameters<
      NonNullable<import("@beachside/adapter").FileTransferContext["retain"]>
    >[0] = {};

    try {
      const result = await directoryRead(
        (ctx) =>
          operation(
            {
              sandbox: sandboxInput(this.id, this.reference),
              source,
              destination,
              overwrite: options.overwrite ?? false,
            },
            {
              ...ctx,
              retain: (details) =>
                Object.assign(
                  retained,
                  details,
                  retained.effect === "applied" ? { effect: "applied" } : {},
                ),
            },
          ),
        this.client.signal,
        options,
      );

      if (result.acknowledged !== true)
        throw new BeachsideError(
          "INVALID_RESPONSE",
          "Filesystem completion was not confirmed",
          "unknown",
        );
    } catch (error) {
      if (
        error instanceof BeachsideError &&
        !(error instanceof FilesystemError) &&
        ["WAIT_ABORTED", "CLIENT_CLOSED", "TIMEOUT", "INVALID_RESPONSE"].includes(error.code)
      )
        throw new FilesystemError(error.code, error.message, {
          source,
          destination,
          ...retained,
          effect: retained.effect ?? "possible",
        });
      throw filesystemError(error);
    }
  }
  async listFiles(path: string, options: ReadOptions = {}): Promise<FileEntry[]> {
    this.client.ensureOpen();
    path = directoryPath(path);
    const files = this.client.session.files;

    if (!files?.list) unsupported("listFiles");
    const list = files.list.bind(files);

    return directoryEntries(
      await directoryListingRead(
        (ctx) => list({ sandbox: sandboxInput(this.id, this.reference), path }, ctx),
        this.client.signal,
        options,
      ),
    );
  }
  async fileExists(path: string, options: ReadOptions = {}): Promise<boolean> {
    this.client.ensureOpen();
    path = directoryPath(path);
    const files = this.client.session.files;

    if (!files?.exists) unsupported("fileExists");
    const exists = files.exists.bind(files);

    const value = await directoryRead(
      (ctx) => exists({ sandbox: sandboxInput(this.id, this.reference), path }, ctx),
      this.client.signal,
      options,
    );

    if (value !== true && value !== false)
      throw new BeachsideError("INVALID_RESPONSE", "Invalid entry existence result");

    return value;
  }
  async makeDirectory(
    path: string,
    options: { recursive?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    await this.fileMutation("file_mkdir", path, options);
  }
  async removeFile(
    path: string,
    options: { recursive?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    await this.fileMutation("file_remove", path, options);
  }
  private async fileMutation(
    kind: "file_mkdir" | "file_remove",
    path: string,
    options: { recursive?: boolean; signal?: AbortSignal },
  ): Promise<void> {
    this.client.ensureOpen();
    path = directoryPath(path);

    if (kind === "file_remove" && path === "/")
      throw new BeachsideError("INVALID_ARGUMENT", "Cannot remove sandbox root");

    const intent = validateResourceInput(
      FileMutationIntent,
      { path, recursive: options.recursive ?? false },
      "Invalid filesystem request",
    );

    const op = await this.client.submit(
      kind,
      { sandbox: sandboxInput(this.id, this.reference), ...intent },
      (result, ref) => {
        if (
          result.kind !== "completed" ||
          !("acknowledged" in result.value) ||
          result.value.acknowledged !== true
        )
          throw asUnknown(ref);
      },
      {
        signal: options.signal,
        sandboxId: this.id,
        sandboxReference: this.reference ?? undefined,
        fileMutation: intent,
      },
    );

    await waitFor(this.client.telemetry, op, options);
  }
  async readFile(path: string, options: FileReadOptions = {}): Promise<Uint8Array> {
    this.client.ensureOpen();

    const files = this.client.session.files;

    if (!files?.read) unsupported("readFile");
    validateFilePath(path);
    const guard = byteLimit(options.maxBytes);
    const maxBytes = bufferedLimit(guard, files.maxBytes);

    const read = files.read.bind(files);

    try {
      return await readFileBytes(
        (context) =>
          read({ sandbox: sandboxInput(this.id, this.reference), path, maxBytes }, context),
        maxBytes,
        this.client.signal,
        options,
      );
    } catch (error) {
      // Only the adapter's buffered limit was hit: read the whole file through its stream.
      const adapterBound = guard === undefined || guard > files.maxBytes;

      if (!(error instanceof BeachsideError) || error.code !== "OUTPUT_CAPACITY" || !adapterBound)
        throw error;

      if (!files.readStream) throw adapterFileLimit(files.maxBytes, "OUTPUT_CAPACITY");
    }

    const chunks: Uint8Array[] = [];
    let total = 0;

    // One caller-visible read: the stream fallback must not add a second public call.
    for await (const chunk of this.#streamFile(path, {
      signal: options.signal,
      maxBytes: guard,
    })) {
      chunks.push(chunk);
      total += chunk.byteLength;
    }

    const bytes = new Uint8Array(total);
    let offset = 0;

    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return bytes;
  }
  async writeFile(path: string, bytes: Uint8Array, options: FileWriteOptions = {}): Promise<void> {
    if (!this.supports("writeFile")) unsupported("writeFile");
    validateFilePath(path);

    if (!(bytes instanceof Uint8Array))
      throw new BeachsideError("INVALID_ARGUMENT", "Expected byte buffer");
    const files = this.client.session.files!;
    const guard = byteLimit(options.maxBytes);

    if (guard !== undefined && bytes.length > guard)
      throw new BeachsideError("CAPACITY", "File exceeds byte limit");

    if (bytes.length > files.maxBytes && !files.writeStream)
      throw adapterFileLimit(files.maxBytes, "CAPACITY");

    // Large files travel through the adapter's stream, so the buffered limit never applies.
    if ((bytes.length > 1_048_576 || bytes.length > files.maxBytes) && files.writeStream) {
      const payload = Uint8Array.from(bytes);

      async function* chunks() {
        yield payload;
      }

      await internalMethod(this.writeFileStream)(path, chunks(), options);

      return;
    }

    const payload = Uint8Array.from(bytes);

    const op = await this.client.submit(
      "file_write",
      {
        sandbox: sandboxInput(this.id, this.reference),
        path,
        bytes: payload,
        overwrite: options.overwrite ?? false,
      },
      (result, ref) => {
        if (
          result.kind !== "completed" ||
          !("bytesWritten" in result.value) ||
          result.value.bytesWritten !== payload.length
        )
          throw asUnknown(ref);
      },
      {
        ...options,
        sandboxId: this.id,
        sandboxReference: this.reference ?? undefined,
        file: { path, bytes: payload.length },
      },
    );

    await waitFor(this.client.telemetry, op, options);
  }
  async submitDestroy(
    options: { signal?: AbortSignal; storage?: "require-durable" | "allow-unconfirmed" } = {},
  ): Promise<OperationHandle<import("@beachside/adapter").DestroyValue, OperationKind>> {
    this.client.ensureOpen();
    assertSignal(options.signal);
    this.invalidateProcessControl();

    const revocation = revokeSandboxCredentials(this.client, this);

    try {
      const op = await this.client.submit<DestroyValue>(
        "destroy",
        {
          ...sandboxInput(this.id, this.reference),
          storage: options.storage === undefined ? this.client.cleanupStorage : options.storage,
        },
        (result, ref) => {
          if (
            result.kind !== "completed" ||
            !("computeStopped" in result.value) ||
            !result.value.computeStopped
          )
            throw asUnknown(ref, "Compute termination was not confirmed");

          return result.value;
        },
        { ...options, sandboxId: this.id, sandboxReference: this.reference ?? undefined },
      );

      if (revocation) credentialCleanup.set(op, revocation);

      return op;
    } catch (destroyError) {
      if (!revocation || options.signal?.aborted || this.client.signal.aborted) throw destroyError;

      const signal = options.signal
        ? AbortSignal.any([options.signal, this.client.signal])
        : this.client.signal;

      const failure = await raceAbort(revocation, signal).catch(() => undefined);

      if (failure)
        throw new SandboxCredentialRevocationError(
          failure,
          this.id,
          this.reference,
          undefined,
          destroyError,
        );
      throw destroyError;
    }
  }
  async destroy(
    options: { signal?: AbortSignal; storage?: "require-durable" | "allow-unconfirmed" } = {},
  ): Promise<import("@beachside/adapter").DestroyValue> {
    this.client.ensureOpen();
    assertSignal(options.signal);

    const precheck = await precheckSandboxCloud(this, "destroy", options.signal);

    const operation = await internalMethod(this.submitDestroy)(options);
    const destroyed = await waitFor(this.client.telemetry, operation, options);

    await untrackSandbox(this, precheck, operation.reference);

    return destroyed;
  }
}

/** Optional lifecycle API for applications with their own durable operation ledger. */
export const ADAPTER_CONTRACT_VERSION = 1 as const;

export type AdvancedOperationResult = RuntimeResult;

export type AdvancedOperationKind = OperationKind;

export type AdvancedIdentity = { operationId: string; submissionId: string; invocationKey: string };

export type AdvancedObservation = {
  lifecycle?: LifecycleIntent;
  renewal?: RenewRequest;
  capture?: RecoveryReference["capture"];
  scope: Scope;
  kind: OperationKind;
  operationId: string;
  submissionId: string;
  sandboxId?: string;
  sandboxReference?: SandboxReference;
  resource?: ResourceReference;
  mounts?: import("@beachside/adapter").MountSpec[];
  token?: Json;
  tokenVersion?: number;
};

const AdvancedIdentitySchema = z.strictObject({
  operationId: z.string().min(1).max(128),
  submissionId: z.string().min(1).max(128),
  invocationKey: z.string().min(1).max(128),
});

class BeforeSubmitError extends Error {
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- The reference callback may reject with any JavaScript value; preserve its cause.
  constructor(readonly original: unknown) {
    super("Submission barrier failed");
  }
}

const preparedLifecycles = new WeakMap<PreparedAdapterAttempt, LifecycleIntent>();

const preparedRenewals = new WeakMap<PreparedAdapterAttempt, RenewRequest>();

const dispatchedLifecycles = new WeakSet<PreparedAdapterAttempt>();

export class PreparedAdapterAttempt {
  private used = false;
  constructor(
    private readonly client: AdapterDirectClient,
    private readonly prepared: PreparedOperation,
    private readonly kind: OperationKind,
    private readonly maxOutputBytes?: number,
  ) {
    if (["sandbox_suspend", "sandbox_resume"].includes(kind))
      preparedLifecycles.set(this, ResolvedLifecycleInput.parse(prepared.input).intent);

    if (kind === "sandbox_renew")
      preparedRenewals.set(this, {
        forSeconds: ResolvedRenewInput.parse(prepared.input).forSeconds,
      });
  }
  get lifecycle(): Readonly<LifecycleIntent> | undefined {
    const intent = preparedLifecycles.get(this);

    return intent ? { ...intent } : undefined;
  }
  /** Resolved renewal intent to persist in beforeSubmit and supply to operations.observe. */
  get renewal(): Readonly<RenewRequest> | undefined {
    const renewal = preparedRenewals.get(this);

    return renewal ? { ...renewal } : undefined;
  }
  /** The callback must durably record the submission marker; false cancels dispatch. */
  async submit(
    identity: AdvancedIdentity,
    options: {
      beforeSubmit: () => Promise<boolean>;
      signal?: AbortSignal;
      onCheckpoint?: (token: Json, version: number) => Promise<void>;
    },
  ): Promise<AdvancedOperationResult | null> {
    if (this.used) throw new BeachsideError("CONFLICT", "Prepared attempt was already used");
    this.used = true;
    this.client.ensureOpen();
    assertSignal(options.signal);
    const checked = AdvancedIdentitySchema.parse(identity);

    const signal = options.signal
      ? AbortSignal.any([this.client.signal, options.signal])
      : this.client.signal;

    let permitted: boolean;

    if (this.prepared.revalidate) {
      let rejected: RuntimeResult | null;

      try {
        rejected = await raceAbort(this.prepared.revalidate(signal), signal);
      } catch (error) {
        this.client.ensureOpen();
        assertSignal(options.signal);

        if (error instanceof AdapterError && error.code === "TIMEOUT")
          throw new BeachsideError(error.code, error.message);
        throw error;
      }

      if (rejected) return rejected;
    }

    try {
      permitted = await raceAbort(options.beforeSubmit(), signal);
    } catch (error) {
      this.client.ensureOpen();
      assertSignal(options.signal);
      throw new BeforeSubmitError(error);
    }

    this.client.ensureOpen();
    assertSignal(options.signal);

    if (!permitted) return null;

    if (["sandbox_renew", "sandbox_suspend", "sandbox_resume"].includes(this.kind))
      dispatchedLifecycles.add(this);
    this.client.telemetry.submitted();

    const submissionWaitSignal =
      this.kind === "snapshot_capture"
        ? AbortSignal.any([this.client.signal, AbortSignal.timeout(85000)])
        : signal;

    try {
      return await waitForSubmission(
        // Requirements were checked before the durable marker; no read hook may run after it.
        this.client.telemetry.run(
          "beachside.submit",
          () =>
            waitForSubmission(
              submitOperation(
                { ...this.prepared, revalidate: undefined },
                checked,
                signal,
                this.kind === "exec" ? this.maxOutputBytes : undefined,
                async (token, version) => {
                  if (!options.onCheckpoint)
                    throw new BeachsideError(
                      "INVALID_ARGUMENT",
                      "Checkpointing submissions require onCheckpoint persistence",
                    );

                  await options.onCheckpoint(token, version);
                },
              ),
              submissionWaitSignal,
              this.client.signal,
              ["snapshot_delete", "volume_delete", "image_delete"].includes(this.kind),
            ),
          {
            phase: true,
            operationType: this.kind,
            effect: "possible",
            identity: { reference: { mode: "direct", ...checked } },
            signal,
          },
        ),
        submissionWaitSignal,
        this.client.signal,
        ["snapshot_delete", "volume_delete", "image_delete"].includes(this.kind),
      );
    } catch (error) {
      if (error instanceof AdapterCheckpointError && error.outcome) throw error;

      if (signal.aborted)
        return {
          kind: "unknown",
          reason: "Provider submission outcome is unknown after cancellation",
        };

      return {
        kind: "unknown",
        reason: "Provider submission outcome is unknown after failure",
      };
    }
  }
}

/** Use the BeachsideClient type for consumer annotations. This compatibility runtime class remains supported. */
export class AdapterDirectClient {
  private closed = false;
  private closePromise?: Promise<void>;
  /** @deprecated Advanced compatibility access; prefer documented SDK operations. */
  readonly telemetry: Telemetry;
  /** @deprecated Advanced compatibility access; prefer documented SDK operations. */
  readonly session: RuntimeSession;
  /** @deprecated Advanced compatibility access; prefer documented SDK operations. */
  readonly scope: Scope;
  readonly operations: {
    inventory: (input: { cursor?: string; limit: number }) => Promise<{
      items: { id: string; state: "running" | "destroyed" | "unknown" }[];
      nextCursor?: string;
    }>;
    prepare: (
      kind: OperationKind,
      input: OperationInput,
      options?: { signal?: AbortSignal; maxOutputBytes?: number },
    ) => Promise<PreparedAdapterAttempt>;
    observe: (
      input: AdvancedObservation,
      options?: { signal?: AbortSignal },
    ) => Promise<AdvancedOperationResult | null>;
  };
  readonly signal: AbortSignal;
  readonly sandboxes: {
    with: <T>(
      input: CreateInput | undefined,
      callback: (sandbox: SandboxHandle<true>) => T | Promise<T>,
      options?: SandboxScopeOptions,
    ) => Promise<T>;
    get: (reference: SandboxReference, options?: SandboxGetOptions) => Promise<SandboxHandle<true>>;
    /** List a bounded page of sandboxes; listed references reopen with `get`. */
    list: (input?: SandboxListInput) => Promise<SandboxList>;
    checkCreate: (input?: CreateInput) => Promise<Support<CreatePlan>>;
    create: (
      input?: CreateInput,
      options?: { signal?: AbortSignal },
    ) => Promise<SandboxHandle<true>>;
    submitCreate: (
      input?: CreateInput,
      options?: { signal?: AbortSignal },
    ) => Promise<OperationHandle<SandboxHandle<true>, OperationKind>>;
  };
  readonly snapshots: ReturnType<typeof resourceManagers>["snapshots"];
  readonly volumes: ReturnType<typeof resourceManagers>["volumes"];
  readonly images: ReturnType<typeof resourceManagers>["images"] & {
    build: (
      input: ImageBuildInput,
      options?: { signal?: AbortSignal },
    ) => Promise<ImageBuildResult>;
    submitBuild: (
      input: ImageBuildInput,
      options?: { signal?: AbortSignal },
    ) => Promise<OperationHandle<ImageBuildResult, OperationKind>>;
  };
  constructor(
    readonly provider: string,
    private readonly connection: AdapterConnection<RuntimeSession>,
    private readonly onReference?: (reference: RecoveryReference) => void | Promise<void>,
    observability: ObservabilityOptions = {},
    readonly cleanupStorage: "require-durable" | "allow-unconfirmed" = "require-durable",
    readonly transferPolicy: TransferPolicy = {},
    /** Beachside Cloud sync for this connection's creates, forks and destroys; null when off. */
    readonly cloudSync: CloudSync | null = null,
    builtInTracer: BuiltInTracer | null = null,
    telemetry?: Telemetry,
    /** Adapter setup default sandbox lifetime, if configured. */
    readonly defaultLifetimeSeconds?: number,
    /** Adapter setup egress allowlist, if configured. */
    readonly defaultNetworkAllowlist?: readonly string[],
    /** Adapter setup requested resources/region, if configured. */
    readonly defaultUsage?: { region?: string; resources?: { vcpus?: number; memoryMiB?: number } },
  ) {
    this.telemetry = telemetry ?? new Telemetry(observability, "direct", provider, builtInTracer);
    const managers = resourceManagers(this);
    this.snapshots = managers.snapshots;
    this.volumes = managers.volumes;
    this.session = connection.session;
    this.scope = connection.scope;
    this.signal = connection.signal;
    this.operations = {
      inventory: async (input) => {
        this.ensureOpen();

        if (!this.session.inventory && !this.session.sandboxList) unsupported("inventory");

        const checked = z
          .strictObject({
            cursor: z.string().max(4096).optional(),
            limit: z.number().int().min(1).max(100),
          })
          .parse(input);

        const ctx = { signal: this.signal, deadline: Date.now() + 30_000 };

        const result = await readWhileOpen(
          this,
          this.session.inventory
            ? this.session.inventory(checked, ctx)
            : inventoryFromList(this.session.sandboxList!(checked, ctx)),
        );

        return z
          .strictObject({
            items: z
              .array(
                z.strictObject({
                  id: z.string().min(1).max(512),
                  state: z.enum(["running", "destroyed", "unknown"]),
                }),
              )
              .max(100),
            nextCursor: z.string().max(4096).optional(),
          })
          .parse(result);
      },
      prepare: async (kind, input, options = {}) => {
        this.ensureOpen();
        assertSignal(options.signal);

        const signal = options.signal
          ? AbortSignal.any([this.signal, options.signal])
          : this.signal;

        if (["sandbox_renew", "sandbox_suspend", "sandbox_resume"].includes(kind)) {
          const parsed = (
            kind === "sandbox_renew"
              ? ResolvedRenewInput.partial({ forSeconds: true })
              : LifecycleInput
          ).safeParse(input);

          if (!parsed.success)
            throw new BeachsideError("INVALID_ARGUMENT", "Invalid lifecycle mutation input");
          const renewal = parsed.data;
          assertResourceScope(renewal.sandbox.reference, {
            provider: this.provider,
            scope: this.scope,
          });
        }

        if ("snapshot" in input)
          assertResourceScope(ResourceReference.parse(input.snapshot), {
            provider: this.provider,
            scope: this.scope,
          });

        if ("kind" in input && ["snapshot", "volume", "image"].includes(input.kind))
          assertResourceScope(ResourceReference.parse(input), {
            provider: this.provider,
            scope: this.scope,
          });

        if ("mounts" in input)
          for (const mount of input.mounts ?? [])
            assertResourceScope(mount.volume, { provider: this.provider, scope: this.scope });
        let prepared: PreparedOperation;

        try {
          prepared = await raceAbort(prepareOperation(this.session, kind, input, signal), signal);
        } catch (error) {
          this.ensureOpen();
          assertSignal(options.signal);

          if (error instanceof AdapterError && error.code === "UNSUPPORTED")
            throw new UnsupportedFeatureError(kind, [error.message]);

          if (error instanceof AdapterError) throw new BeachsideError(error.code, error.message);
          throw error;
        }

        this.ensureOpen();
        assertSignal(options.signal);

        return new PreparedAdapterAttempt(this, prepared, kind, options.maxOutputBytes);
      },
      observe: async (input, options = {}) => {
        this.ensureOpen();
        assertSignal(options.signal);

        const signal = options.signal
          ? AbortSignal.any([this.signal, options.signal])
          : this.signal;

        const checked = z
          .strictObject({
            scope: ReferenceSchema.shape.scope,
            kind: z.enum([
              "create",
              "destroy",
              "exec",
              "file_write",
              "file_mkdir",
              "file_remove",
              "image_build",
              "image_delete",
              "sandbox_suspend",
              "sandbox_resume",
              "sandbox_renew",
              "snapshot_capture",
              "snapshot_restore",
              "sandbox_fork",
              "snapshot_delete",
              "volume_create",
              "volume_delete",
            ]),
            operationId: z.string().min(1).max(128),
            submissionId: z.string().min(1).max(128),
            sandboxId: z.string().min(1).max(512).optional(),
            sandboxReference: ReferenceSchema.shape.sandboxReference,
            resource: ResourceReference.optional(),
            lifecycle: ReferenceSchema.shape.lifecycle,
            renewal: ReferenceSchema.shape.renewal,
            capture: CaptureExpectation.optional(),
            mounts: z.array(importMountSpec).max(32).optional(),
            token: z.json().optional(),
            tokenVersion: z.number().int().positive().optional(),
          })
          .parse(input);

        if (canonicalScope(checked.scope) !== canonicalScope(this.scope))
          throw new BeachsideError(
            "FORBIDDEN",
            "Observation scope differs from the verified connection",
          );

        if (checked.kind === "sandbox_renew" && (!checked.renewal || !checked.sandboxReference))
          throw new BeachsideError(
            "INVALID_ARGUMENT",
            "Renewal observation requires saved intent and identity",
          );

        if (
          ["sandbox_suspend", "sandbox_resume"].includes(checked.kind) &&
          (!checked.lifecycle ||
            checked.kind !== `sandbox_${checked.lifecycle.action}` ||
            !checked.sandboxReference)
        )
          throw new BeachsideError(
            "INVALID_ARGUMENT",
            "Lifecycle observation requires saved intent and identity",
          );
        this.assertRecoverySandbox(checked);
        assertRecoveryResourceKind(checked.kind, checked.resource);

        if (checked.resource)
          assertResourceScope(checked.resource, { provider: this.provider, scope: this.scope });

        for (const mount of checked.mounts ?? [])
          assertResourceScope(mount.volume, { provider: this.provider, scope: this.scope });

        if (
          ([
            "image_build",
            "volume_create",
            "snapshot_delete",
            "volume_delete",
            "image_delete",
          ].includes(checked.kind) &&
            checked.sandboxId) ||
          ([
            "destroy",
            "exec",
            "file_write",
            "file_mkdir",
            "file_remove",
            "snapshot_capture",
            "sandbox_suspend",
            "sandbox_resume",
            "sandbox_renew",
          ].includes(checked.kind) &&
            !checked.sandboxId) ||
          ([
            "snapshot_restore",
            "sandbox_fork",
            "snapshot_delete",
            "volume_delete",
            "image_delete",
          ].includes(checked.kind) &&
            !checked.resource)
        )
          throw new BeachsideError("INVALID_ARGUMENT", "Observation sandbox binding is invalid");

        if (checked.kind === "snapshot_capture" && !checked.capture)
          throw new BeachsideError(
            "INVALID_ARGUMENT",
            "Capture observation requires saved expectations",
          );

        let locallyValidated = false;

        try {
          return await raceAbort(
            observeOperation(
              this.session,
              checked.kind,
              {
                operationId: checked.operationId,
                submissionId: checked.submissionId,
                sandbox:
                  checked.sandboxId &&
                  !["create", "snapshot_restore", "sandbox_fork"].includes(checked.kind)
                    ? sandboxInput(checked.sandboxId, checked.sandboxReference)
                    : undefined,
                resource: checked.resource,
                lifecycle: checked.lifecycle,
                renewal: checked.renewal,
                capture: checked.capture,
                mounts: checked.mounts,
                token: checked.token,
                version: checked.tokenVersion,
              },
              signal,
              undefined,
              () => {
                locallyValidated = true;
              },
            ),
            signal,
          );
        } catch (error) {
          if (signal.aborted)
            return {
              kind: "unknown",
              reason: "Provider observation outcome is unknown after cancellation",
            };

          if (locallyValidated)
            return {
              kind: "unknown",
              reason: "Provider observation failed; submission outcome remains unknown",
            };
          throw error;
        }
      },
    };
    this.sandboxes = {
      with: (input, callback, options) => withSandbox(this, input, callback, options),
      get: (reference, options = {}) => this.reopenSandbox(reference, options),
      list: (input) => listSandboxes(this, input),
      checkCreate: (input) => this.checkCreate(input),
      create: async (input, options = {}) => {
        const { setupOptions, rest } = splitSetup(input);
        const { credentials, request } = this.splitCredentials(rest);
        const problem = credentials && this.credentialProblem(request);

        if (problem) throw new UnsupportedFeatureError("sandbox credentials", [problem]);

        if (wantsSetup(setupOptions) && !this.session.exec)
          throw new BeachsideError("UNSUPPORTED", "Setup needs exec, which this adapter lacks");
        const resolved = await prepareSetup(setupOptions);

        let observedUsage: SandboxUsage | undefined;

        const contextSandboxId = activeOperationContext()?.sandboxId;

        const box = await syncedCreate(
          this.cloudSync,
          request,
          options.signal,
          async (registration) => {
            const sandboxId = registration?.id ?? contextSandboxId;
            this.telemetry.noteSandbox(sandboxId);
            let createRequest = request;

            const explicitTrace = request?.trace === true;

            const wantTrace =
              explicitTrace || (request?.trace !== false && this.shouldAutoTraceGuest());

            if (wantTrace && (explicitTrace || !hasUserOtelEnv(request?.env))) {
              if (!this.session.supports.createEnv) {
                if (explicitTrace) {
                  this.cloudSync?.warnTrace(
                    "Tracing skipped on create: this provider does not support sandbox-wide env; pass trace: true on exec() instead.",
                  );
                }
              } else {
                const networkPolicy = resolveNetworkPolicy(
                  request?.network,
                  request?.networkPolicy,
                  this.defaultNetworkAllowlist !== undefined
                    ? "allow"
                    : (this.session.defaultNetworkPolicy ?? "internet"),
                  this.session.networkPolicyAliases,
                );

                const traceEnv = await this.resolveTraceEnv(
                  {
                    sandboxId,
                    ttlSeconds: request?.lifecycle?.lifetimeSeconds ?? this.defaultLifetimeSeconds,
                    networkPolicy,
                    explicit: explicitTrace,
                    includeTraceParent: false,
                  },
                  options.signal,
                );

                if (traceEnv) {
                  createRequest = {
                    ...request,
                    env: mergeTraceEnv(request?.env, traceEnv, explicitTrace),
                  };
                }
              }
            }

            const operation = await internalMethod(this.submitCreate)(createRequest, options);
            const box = await waitFor(this.telemetry, operation, options);

            return { box, operationReference: operation.reference };
          },
          "create",
          (usage) => {
            observedUsage = usage;
          },
        );

        if (this.cloudSync && !this.cloudSync.syncEnabled && contextSandboxId) {
          seedTrackedSandbox(box, this.cloudSync, {
            id: contextSandboxId,
            ref: request?.name ?? contextSandboxId,
            name: request?.name ?? contextSandboxId,
          });
        }

        box.noteObservedUsage(
          observedUsage ??
            sandboxUsage({
              requested: this.defaultUsage?.resources,
              reference: box.reference,
              region: this.defaultUsage?.region,
            }),
        );

        const explicitCreateTrace = request?.trace === true;

        const createNetworkPolicy = resolveNetworkPolicy(
          request?.network,
          request?.networkPolicy,
          this.defaultNetworkAllowlist !== undefined
            ? "allow"
            : (this.session.defaultNetworkPolicy ?? "internet"),
          this.session.networkPolicyAliases,
        );

        setSandboxTraceContext(box, {
          ...(request?.trace === false && { traceDisabled: true }),
          ...(!explicitCreateTrace && hasUserOtelEnv(request?.env) && { customOtel: true }),
          ...(createNetworkPolicy && { networkPolicy: createNetworkPolicy }),
        });

        if (credentials)
          return this.configureCredentialedSandbox(
            box,
            credentials,
            resolved,
            setupOptions,
            options.signal,
          );

        if (!wantsSetup(setupOptions)) return box;

        return applySetup(box, box.setupHost(), resolved, setupOptions, "created", options.signal);
      },
      submitCreate: (input, options = {}) => this.submitCreate(input, options),
    };
    this.images = {
      ...managers.images,
      build: async (input, options = {}) =>
        waitFor(this.telemetry, await internalMethod(this.submitBuild)(input, options), options),
      submitBuild: (input, options = {}) => this.submitBuild(input, options),
    };
    instrument(this, "capabilities", this.telemetry, "beachside.capabilities");
    instrument(this, "checkCreate", this.telemetry, "beachside.sandbox.check_create");
    instrument(this, "submitCreate", this.telemetry, "beachside.sandbox.submit_create", {
      effect: "possible",
    });
    instrument(this, "submitBuild", this.telemetry, "beachside.image.submit_build", {
      effect: "possible",
    });
    instrument(this, "recover", this.telemetry, "beachside.operation.recover", {
      effect: "possible",
    });
    instrument(this, "close", this.telemetry, "beachside.close", {
      omitRootOnSuccess: true,
      afterEnd: () => this.telemetry.dispose(),
    });
    instrument(this.sandboxes, "with", this.telemetry, "beachside.sandbox.with", {
      effect: "applied",
    });
    instrument(this.sandboxes, "create", this.telemetry, "beachside.sandbox.create", {
      effect: "applied",
    });
    instrument(this.images, "build", this.telemetry, "beachside.image.build", {
      effect: "applied",
    });
    instrument(this.operations, "inventory", this.telemetry, "beachside.sandbox.inventory");
    instrument(this.sandboxes, "list", this.telemetry, "beachside.sandbox.list");
    instrument(this.sandboxes, "get", this.telemetry, "beachside.sandbox.get");
    instrument(this.operations, "prepare", this.telemetry, "beachside.prepare", { phase: true });
    instrument(this.operations, "observe", this.telemetry, "beachside.observe", { phase: true });
  }
  isClosed() {
    return this.closed || this.signal.aborted;
  }
  ensureOpen() {
    if (this.isClosed()) throw new BeachsideError("CLIENT_CLOSED", "Client is closed");
  }
  /** Whether default-on Beachside Cloud tracing should automatically inject guest trace env. */
  shouldAutoTraceGuest(): boolean {
    return Boolean(
      this.cloudSync && this.cloudSync.autoGuestTrace && this.telemetry.usesBuiltInTracer,
    );
  }
  /** Mint an ingest token and build trace env vars, warning and falling back untraced on failure. */
  async resolveTraceEnv(
    input: {
      sandboxId?: string;
      ttlSeconds?: number;
      networkPolicy?: string;
      explicit?: boolean;
      includeTraceParent?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<TraceEnv | null> {
    // SAFETY: `process` is absent outside Node-like runtimes, so it is read as optional.
    const processEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process?.env;

    if (this.cloudSync?.reportingDisabled || cloudReportingDisabledReason(processEnv)) return null;

    const explicit = input.explicit ?? true;

    const endpoints = this.cloudSync
      ? resolveTraceEndpoints({
          tracesUrl: this.cloudSync.tracesUrl,
          cloudUrl: this.cloudSync.cloudUrl,
        })
      : null;

    const networkWarning = restrictedNetworkWarning(input.networkPolicy, {
      allowlist: this.defaultNetworkAllowlist,
      tracesUrl: endpoints?.baseEndpoint ?? this.cloudSync?.tracesUrl,
    });

    if (networkWarning) {
      if (!explicit) return null;
      this.cloudSync?.warnTrace(networkWarning);
    }

    if (!this.cloudSync) return null;

    if (explicit && this.telemetry.hasExternalTracerProvider) {
      this.telemetry.noteExternalOtelWarning(true);
    }

    if (!explicit && !(await this.cloudSync.isOrgTracingEnabled(signal))) return null;

    if (!endpoints) {
      if (explicit) {
        this.cloudSync.warnTrace(
          "Tracing skipped: set cloud.tracesUrl or BEACHSIDE_TRACES_URL when using a custom cloud.url; running untraced.",
        );
      }

      return null;
    }

    try {
      const minted = await this.cloudSync.mintTraceToken(
        { sandboxId: input.sandboxId, ttlSeconds: input.ttlSeconds, quiet: !explicit },
        signal,
      );

      if (!minted) {
        if (explicit) {
          this.cloudSync.warnTrace(
            "Tracing skipped: Beachside Cloud is not authenticated; running untraced.",
          );
        }

        return null;
      }

      return buildTraceEnv(
        minted.token,
        input.includeTraceParent === false ? undefined : generateTraceParent(activeTraceParent()),
        endpoints.baseEndpoint,
        undefined,
        input.sandboxId ?? minted.sandboxId ?? undefined,
      );
    } catch (cause) {
      if (explicit) {
        this.cloudSync.warnTrace(
          `Tracing skipped: could not mint trace ingest token (${cause instanceof Error ? cause.message : String(cause)}); running untraced.`,
        );
      }

      return null;
    }
  }
  async capabilities(
    target: { sandbox?: Sandbox; create?: AdapterCreateInput } = {},
    options: WaitOptions = {},
  ): Promise<AdapterCapabilities> {
    this.ensureOpen();
    assertSignal(options.signal);
    const support = this.session.supports;
    const signal = AbortSignal.any([this.signal, ...(options.signal ? [options.signal] : [])]);

    let state: Awaited<ReturnType<typeof stateCapabilities>>;

    try {
      state = await readWhileOpen(
        this,
        raceAbort(
          stateCapabilities(this.session, target, {
            signal,
            deadline: Date.now() + 30000,
          }),
          signal,
        ),
      );
    } catch (error) {
      assertSignal(options.signal);

      if (error instanceof AdapterError) throw new BeachsideError(error.code, error.message);
      throw error;
    }

    return structuredClone({
      ...state,
      observedAt: new Date().toISOString(),
      commands: [...(support.exec?.commands ?? [])],
      images: [...support.images],
      imageBuild: !!this.session.imageBuild,
      createEnv: !!support.createEnv,
      secrets: { brokered: support.secrets ? { ...support.secrets } : null },
      lifetime: support.lifetime ? { ...support.lifetime } : null,
      idle: support.idle ? structuredClone(support.idle) : null,
      network: [...support.network],
      exec: !!this.session.exec && !!support.exec,
      inspect: !!this.session.inspect,
      inventory: !!this.session.inventory || !!this.session.sandboxList,
      readFile: !!this.session.files?.read,
      writeFile: !!this.session.files?.write,
      maxOutputBytes: support.exec?.maxOutputBytes ?? 0,
      maxFileBytes: this.session.files ? fileReadLimit(this.session.files.maxBytes) : 0,
      ssh: this.session.ssh
        ? { status: "supported", value: { ...this.session.ssh.supports } }
        : { status: "unsupported", reason: "This adapter does not provide SSH targets" },
    });
  }
  async checkCreate(input?: CreateInput): Promise<Support<CreatePlan>> {
    // Setup and credentials are local to the SDK.
    const { credentials, request } = this.splitCredentials(splitSetup(input).rest);
    const problem = credentials && this.credentialProblem(request);

    if (problem) return { status: "unsupported", reason: problem };

    return this.checkCreateWithSignal(request, this.signal);
  }
  private splitCredentials(input: CreateInput | undefined) {
    if (!input || !z.record(z.string(), z.unknown()).safeParse(input).success)
      return { request: input };
    const { credentials: legacy, grant, ...request } = input;

    if (legacy !== undefined && grant !== undefined)
      throw new BeachsideError(
        "INVALID_ARGUMENT",
        "Pass `grant` or the deprecated `credentials`, not both",
      );
    const credentials = grant ?? legacy;

    if (
      credentials !== undefined &&
      !z.object({ acquire: z.function() }).safeParse(credentials).success
    )
      throw new BeachsideError(
        "INVALID_ARGUMENT",
        "Invalid sandbox grant. Pass a credential source such as broker.sandbox({ ... })",
      );

    return { credentials, request };
  }
  private credentialProblem(input: CreateInput | undefined): string | undefined {
    const checked = validateCreate(
      input,
      this.session.defaultImage,
      this.session.defaultNetworkPolicy,
      this.session.networkPolicyAliases,
    );

    if (!this.session.exec || !this.session.supports.exec)
      return "Sandbox grants require command execution";

    if (checked.networkPolicy === "blocked")
      return 'Sandbox grants need outbound access to the credential broker. Use network: "internet"';

    if (checked.requirements?.snapshot)
      return "Snapshot requirements are unavailable with sandbox grants";
  }
  private async configureCredentialedSandbox(
    box: AdapterSandbox,
    credentials: SandboxCredentials,
    setup: Awaited<ReturnType<typeof prepareSetup>>,
    options: SetupCreateOptions,
    signal?: AbortSignal,
  ): Promise<AdapterSandbox> {
    try {
      await acquireSandboxCredentials(this, box, credentials, signal);
    } catch (error) {
      await cleanupOwnedSandbox(
        box,
        { status: "failed", error },
        undefined,
        undefined,
        this.telemetry,
      );
      throw error;
    }

    if (!wantsSetup(options)) return box;

    try {
      // Keep ownership here so cancellation cannot cancel grant revocation or destruction.
      return await applySetup(
        box,
        box.setupHost(),
        setup,
        { ...options, onSetupFailure: "keep" },
        "created",
        signal,
      );
    } catch (error) {
      if (options.onSetupFailure === "keep") {
        const failure = await revokeSandboxCredentials(this, box);

        if (failure)
          throw new SandboxCleanupError(
            box,
            { status: "failed", error },
            new SandboxCredentialRevocationError(failure, box.id, box.reference),
          );
      } else {
        await cleanupOwnedSandbox(
          box,
          { status: "failed", error },
          undefined,
          undefined,
          this.telemetry,
        );
      }

      throw error;
    }
  }
  private async checkCreateWithSignal(
    input: CreateInput | undefined,
    signal: AbortSignal,
  ): Promise<Support<CreatePlan>> {
    this.ensureOpen();

    const request = validateCreate(
      input,
      this.session.defaultImage,
      this.session.defaultNetworkPolicy,
      this.session.networkPolicyAliases,
    );

    this.checkImageBinding(request);

    for (const mount of request.mounts ?? [])
      assertResourceScope(mount.volume, { provider: this.provider, scope: this.scope });

    if (request.mounts?.length)
      sealedReference({
        version: 2,
        mode: "direct",
        kind: "create",
        provider: this.provider,
        scope: this.connection.scope,
        ...identity(),
        mounts: request.mounts,
      });

    return readWhileOpen(
      this,
      checkCreate(
        this.session,
        {
          image: { kind: request.environment.kind, value: request.environment.value },
          networkPolicy: request.networkPolicy,
          region: request.region,
          labels: request.labels,
          requirements: request.requirements,
          mounts: request.mounts,
          env: request.env,
          secrets: request.secrets,
          lifetimeSeconds: request.lifecycle?.lifetimeSeconds ?? undefined,
          noExpiry: request.lifecycle?.lifetimeSeconds === null ? true : undefined,
          idleSeconds: request.lifecycle?.idleSeconds,
          wakeOnRequest: request.lifecycle?.wakeOnRequest,
        },
        { signal, deadline: Date.now() + 30_000 },
      ),
    );
  }
  private checkImageBinding(
    request: CreateInput & { environment: import("./resource").ImageInput },
  ): void {
    if (
      request.environment.kind === "prepared" &&
      request.environment.binding &&
      (request.environment.binding.provider !== this.provider ||
        canonicalScope(request.environment.binding.scope) !== canonicalScope(this.scope))
    )
      throw new BeachsideError("FORBIDDEN", "Prepared image scope differs from this connection");
  }
  async submitCreate(
    input?: CreateInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<OperationHandle<SandboxHandle<true>, OperationKind>> {
    if (hasSetupKeys(input))
      throw new BeachsideError(
        "INVALID_ARGUMENT",
        "Setup runs with sandboxes.create() or sandboxes.with(); after submitCreate(), call box.runSetup()",
      );

    if (input?.credentials !== undefined || input?.grant !== undefined)
      throw new UnsupportedFeatureError("submitCreate grant", [
        "Request a grant through sandboxes.create() or sandboxes.with()",
      ]);

    const request = validateCreate(
      input,
      this.session.defaultImage,
      this.session.defaultNetworkPolicy,
      this.session.networkPolicyAliases,
    );

    this.checkImageBinding(request);

    for (const mount of request.mounts ?? [])
      assertResourceScope(mount.volume, { provider: this.provider, scope: this.scope });
    this.ensureOpen();
    assertSignal(options.signal);
    const signal = options.signal ? AbortSignal.any([this.signal, options.signal]) : this.signal;
    let evaluation: Support<CreatePlan>;

    try {
      evaluation = await raceAbort(this.checkCreateWithSignal(request, signal), signal);
    } catch (error) {
      this.ensureOpen();
      assertSignal(options.signal);

      if (error instanceof AdapterError && error.code === "TIMEOUT")
        throw new BeachsideError(error.code, error.message);
      throw error;
    }

    this.ensureOpen();
    assertSignal(options.signal);

    if (evaluation.status === "unsupported")
      throw new UnsupportedFeatureError("create", [evaluation.reason]);

    if (evaluation.status !== "supported")
      throw new BeachsideError("UNAVAILABLE", evaluation.reason);

    return this.submit(
      "create",
      {
        image: { kind: request.environment.kind, value: request.environment.value },
        networkPolicy: request.networkPolicy,
        region: request.region,
        labels: request.labels,
        requirements: request.requirements,
        mounts: request.mounts,
        env: request.env,
        secrets: request.secrets,
        lifetimeSeconds: request.lifecycle?.lifetimeSeconds ?? undefined,
        noExpiry: request.lifecycle?.lifetimeSeconds === null ? true : undefined,
        idleSeconds: request.lifecycle?.idleSeconds,
        wakeOnRequest: request.lifecycle?.wakeOnRequest,
      },
      (result, ref) => {
        if (result.kind !== "completed" || !("id" in result.value)) throw asUnknown(ref);

        if (
          request.mounts?.length &&
          (result.value.state !== "running" ||
            JSON.stringify(result.value.mounts) !== JSON.stringify(request.mounts))
        )
          throw asUnknown(ref, "Requested native mounts are not confirmed ready");

        return new AdapterSandbox(this, result.value.id, result.value.reference ?? null);
      },
      { ...options, mounts: request.mounts, networkPolicy: request.networkPolicy },
    );
  }
  private async reopenSandbox(
    reference: SandboxReference,
    options: SandboxGetOptions,
  ): Promise<SandboxHandle<true>> {
    this.ensureOpen();

    try {
      reference = validateResourceReference(reference);

      if (reference.kind !== "sandbox")
        throw new BeachsideError("INVALID_ARGUMENT", "Expected sandbox reference");
      assertResourceScope(reference, { provider: this.provider, scope: this.scope });
    } catch (error) {
      if (error instanceof AdapterError) throw new BeachsideError(error.code, error.message);
      throw error;
    }

    if (!this.session.reopen) unsupported("reopen");
    assertSignal(options.signal);

    const timeout = AbortSignal.timeout(30000);

    const signal = AbortSignal.any([
      this.signal,
      ...(options.signal ? [options.signal] : []),
      timeout,
    ]);

    let info: AdapterSandboxInfo;

    try {
      info = await readWhileOpen(
        this,
        raceAbort(this.session.reopen(reference, { signal, deadline: Date.now() + 30000 }), signal),
      );
    } catch (error) {
      assertSignal(options.signal);

      if (timeout.aborted) throw new BeachsideError("TIMEOUT", "Sandbox reopen timed out");

      if (error instanceof AdapterError) throw new BeachsideError(error.code, error.message);
      throw error;
    }

    if (!info.reference)
      throw new BeachsideError("INVALID_RESPONSE", "Provider did not verify sandbox identity");
    assertSandboxReference(info.reference, reference);

    if (info.state === "destroyed") throw new BeachsideError("NOT_FOUND", "Sandbox is destroyed");

    const box = new AdapterSandbox(this, reference.nativeId, reference);

    if (options.cloud === false) {
      // Caller explicitly indicated no Cloud lookup or tracking is needed.
      markSandboxUntracked(box);
    } else if (options.cloud) {
      if (this.cloudSync && options.cloud.id) {
        seedTrackedSandbox(box, this.cloudSync, {
          id: options.cloud.id,
          ref: options.cloud.ref ?? options.cloud.name ?? options.cloud.id,
          name: options.cloud.name ?? options.cloud.id,
        });
      }

      if (
        options.cloud.customOtel !== undefined ||
        options.cloud.traceDisabled !== undefined ||
        options.cloud.networkPolicy !== undefined
      ) {
        setSandboxTraceContext(box, {
          ...(options.cloud.customOtel && { customOtel: true }),
          ...(options.cloud.traceDisabled && { traceDisabled: true }),
          ...(options.cloud.networkPolicy && { networkPolicy: options.cloud.networkPolicy }),
        });
      }
    } else if (this.cloudSync && !trackedSandboxRef(box)) {
      await resolveTrackedSandbox(box, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    }

    this.telemetry.noteSandbox(trackedSandboxRef(box));

    return box;
  }
  async submitBuild(
    input: ImageBuildInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<OperationHandle<ImageBuildResult, OperationKind>> {
    if (!this.session.imageBuild) unsupported("image build");

    return this.submit(
      "image_build",
      input,
      (result, ref) => {
        if (result.kind !== "completed" || !("preparedId" in result.value)) throw asUnknown(ref);

        return this.builtImage(result.value, ref);
      },
      options,
    );
  }
  /** Decode a confirmed build; a missing adapter reference is never promoted to verified. */
  private builtImage(
    value: import("@beachside/adapter").ImageBuildValue,
    ref: RecoveryReference,
  ): ImageBuildResult {
    // The runtime parsed adapter references with a literal "image" kind.
    const reference: ResourceReference<"image"> = value.image
      ? { ...structuredClone(value.image), kind: "image" }
      : {
          version: 1,
          kind: "image",
          provider: this.provider,
          scope: structuredClone(this.scope),
          nativeId: value.preparedId,
          ownership: "unknown",
        };

    try {
      assertResourceScope(reference, { provider: this.provider, scope: this.scope });
    } catch {
      throw asUnknown(ref, "Built image reference differs from the verified connection");
    }

    if (reference.nativeId !== value.preparedId)
      throw asUnknown(ref, "Built image reference differs from the prepared image");

    return {
      prepared: {
        kind: "prepared",
        value: value.preparedId,
        provider: this.provider,
        scope: structuredClone(this.scope),
      },
      retainedResources: value.retainedResources,
      reference: freezeReference(reference),
    };
  }
  async submit<T, K extends OperationKind = OperationKind>(
    kind: K,
    input: OperationInput,
    decode: (result: RuntimeResult, ref: RecoveryReference) => T,
    options: {
      signal?: AbortSignal;
      sandboxId?: string;
      sandboxReference?: SandboxReference;
      resource?: ResourceReference;
      capture?: z.infer<typeof CaptureExpectation>;
      mounts?: import("@beachside/adapter").MountSpec[];
      networkPolicy?: string;
      file?: { path: string; bytes: number };
      fileMutation?: RecoveryReference["fileMutation"];
      maxOutputBytes?: number;
    } = {},
  ): Promise<OperationHandle<T, K>> {
    this.ensureOpen();
    assertSignal(options.signal);
    const prepared = await this.operations.prepare(kind, input, options);
    this.ensureOpen();
    assertSignal(options.signal);
    const ids = identity();

    let reference = sealedReference({
      version: 2,
      mode: "direct",
      provider: this.provider,
      kind,
      scope: this.connection.scope,
      ...ids,
      sandboxId: options.sandboxId,
      sandboxReference: options.sandboxReference,
      resource: options.resource,
      lifecycle: preparedLifecycles.get(prepared),
      renewal: preparedRenewals.get(prepared),
      capture: options.capture,
      mounts: options.mounts,
      networkPolicy: options.networkPolicy,
      file: options.file,
      fileMutation: options.fileMutation,
      maxOutputBytes: options.maxOutputBytes,
    });

    this.telemetry.correlate({ reference });
    let first: RuntimeResult;
    let barrierStarted = false;
    const signals = options.signal ? [this.signal, options.signal] : [this.signal];
    const waiting = AbortSignal.any(signals);

    try {
      first = await waitForSubmission(
        prepared
          .submit(ids, {
            beforeSubmit: async () => {
              barrierStarted = true;
              await this.onReference?.(reference);

              return true;
            },
            signal: waiting,
            onCheckpoint: async (token, tokenVersion) => {
              reference = sealedReference({ ...reference, token, tokenVersion });
              await this.onReference?.(reference);
            },
          })
          .then((value) => {
            if (!value) throw new BeachsideError("CONFLICT", "Submission was cancelled");

            return value;
          }),
        kind === "snapshot_capture" ? this.signal : waiting,
        this.signal,
        ["snapshot_delete", "volume_delete", "image_delete"].includes(kind),
      );

      if (first.kind === "pending") {
        reference = sealedReference({
          ...reference,
          token: first.token,
          tokenVersion: first.version,
        });
        await this.onReference?.(reference);
      }
    } catch (error) {
      if (!barrierStarted) {
        this.ensureOpen();
        assertSignal(options.signal);
        throw error;
      }

      if (error instanceof BeforeSubmitError) throw error.original;

      if (error instanceof AdapterCheckpointError && error.outcome)
        throw new BeachsideError(
          "REFERENCE_SAVE_FAILED",
          error.message,
          "possible",
          this.checkedOutcome(reference, error.outcome),
          reference,
        );

      if (
        waiting.aborted &&
        ["sandbox_renew", "sandbox_suspend", "sandbox_resume"].includes(kind) &&
        !dispatchedLifecycles.has(prepared)
      ) {
        throw new BeachsideError(
          "WAIT_ABORTED",
          "Waiting stopped before lifecycle dispatch",
          "none",
        );
      }

      if (waiting.aborted) abortWaiting(reference, waiting.reason);
      throw asUnknown(reference, "Provider submission outcome is unknown");
    }

    return new AdapterOperation(this, reference, decode, first, kind);
  }
  checkedOutcome(
    reference: RecoveryReference,
    outcome?: import("@beachside/adapter").OperationOutcome,
  ): import("@beachside/adapter").OperationOutcome | undefined {
    if (!outcome) return undefined;
    const parsed = OperationOutcome.safeParse(outcome);

    if (!parsed.success) throw asUnknown(reference, "Provider partial result failed validation");
    const checked = parsed.data;

    if (checked.kind !== reference.kind)
      throw asUnknown(reference, "Provider partial result does not match operation");

    if (checked.kind === "sandbox_suspend" || checked.kind === "sandbox_resume") {
      if (!reference.sandboxReference || !reference.lifecycle)
        throw asUnknown(reference, "Saved lifecycle intent is missing");
      assertSandboxReference(checked.reference, reference.sandboxReference);

      if (checked.observation?.reference)
        assertSandboxReference(checked.observation.reference, reference.sandboxReference);

      if (
        checked.kind === "sandbox_suspend" &&
        checked.acknowledged &&
        (reference.lifecycle.action !== "suspend" ||
          checked.preserve !== reference.lifecycle.preserve)
      )
        throw asUnknown(reference, "Suspension profile differs");

      return checked;
    }

    if (checked.kind === "sandbox_renew") {
      if (!reference.sandboxReference || !reference.renewal)
        throw asUnknown(reference, "Saved renewal intent is missing");
      assertSandboxReference(checked.reference, reference.sandboxReference);

      if (checked.requested.forSeconds !== reference.renewal.forSeconds)
        throw asUnknown(reference, "Observed renewal intent differs");

      if (checked.observation?.reference)
        assertSandboxReference(checked.observation.reference, reference.sandboxReference);

      return checked;
    }

    if (checked.kind === "create") {
      assertSandboxReference(
        checked.sandbox,
        sandboxReference(this.provider, this.scope, checked.sandbox.nativeId, {
          operation: reference.operationId,
          submission: reference.submissionId,
        }),
      );

      return checked;
    }

    if (checked.kind === "sandbox_fork") {
      if (checked.sandbox)
        assertSandboxReference(
          checked.sandbox,
          sandboxReference(this.provider, this.scope, checked.sandbox.nativeId, {
            operation: reference.operationId,
            submission: reference.submissionId,
          }),
        );

      return checked;
    }

    if (checked.kind === "snapshot_restore") {
      if (JSON.stringify(checked.mounts) !== JSON.stringify(reference.mounts ?? []))
        throw asUnknown(reference, "Provider partial restore selections differ");

      if (checked.sandbox)
        assertSandboxReference(
          checked.sandbox,
          sandboxReference(this.provider, this.scope, checked.sandbox.nativeId, {
            operation: reference.operationId,
            submission: reference.submissionId,
          }),
        );

      for (const mount of checked.mounts)
        assertResourceScope(mount.volume, { provider: this.provider, scope: this.scope });

      return checked;
    }

    const resources =
      checked.kind === "snapshot_capture"
        ? checked.snapshot
          ? [checked.snapshot]
          : []
        : checked.retainedVolumes;

    try {
      for (const resource of resources)
        assertResourceScope(resource, { provider: this.provider, scope: this.scope });
    } catch {
      throw asUnknown(reference, "Provider partial result scope differs");
    }

    if (checked.kind === "snapshot_capture" && checked.capture && reference.capture) {
      const expected = reference.capture.profile;

      if (
        checked.capture.preserve !== expected.preserve ||
        checked.capture.interruption !== expected.interruption ||
        checked.capture.restoreExecution !== expected.restoreExecution
      )
        throw asUnknown(reference, "Provider partial capture guarantees differ");
    }

    return checked;
  }
  async persistReference(reference: RecoveryReference): Promise<void> {
    try {
      await this.onReference?.(reference);
    } catch {
      throw asUnknown(
        reference,
        "Operation reference persistence failed after submission",
        acknowledgedLifecycleOutcome(reference),
      );
    }
  }

  private assertRecoverySandbox(reference: {
    sandboxId?: string;
    sandboxReference?: SandboxReference;
  }): void {
    if (!reference.sandboxReference) return;

    if (reference.sandboxReference.nativeId !== reference.sandboxId)
      throw new BeachsideError("INVALID_ARGUMENT", "Recovery sandbox identity differs");

    try {
      assertResourceScope(reference.sandboxReference, {
        provider: this.provider,
        scope: this.scope,
      });
    } catch (error) {
      if (error instanceof AdapterError) throw new BeachsideError(error.code, error.message);
      throw error;
    }
  }

  async recover(reference: RecoveryReference): Promise<RecoveredOperation> {
    this.ensureOpen();
    reference = sealedReference(reference);

    if (
      reference.provider !== this.provider ||
      canonicalScope(reference.scope) !== canonicalScope(this.connection.scope)
    )
      throw new BeachsideError(
        "FORBIDDEN",
        "Recovery scope does not match the verified connection",
      );

    if (
      [
        "snapshot_restore",
        "sandbox_fork",
        "snapshot_delete",
        "volume_delete",
        "image_delete",
      ].includes(reference.kind) &&
      !reference.resource
    )
      throw new BeachsideError("INVALID_ARGUMENT", "Recovery resource is missing");

    if (reference.kind === "snapshot_capture" && !reference.capture)
      throw new BeachsideError("INVALID_ARGUMENT", "Recovery capture expectations are missing");

    if (reference.kind === "sandbox_renew" && (!reference.renewal || !reference.sandboxReference))
      throw new BeachsideError(
        "INVALID_ARGUMENT",
        "Recovery renewal intent and identity are missing",
      );

    if (
      ["sandbox_suspend", "sandbox_resume"].includes(reference.kind) &&
      (!reference.lifecycle ||
        reference.kind !== `sandbox_${reference.lifecycle.action}` ||
        !reference.sandboxReference)
    )
      throw new BeachsideError(
        "INVALID_ARGUMENT",
        "Lifecycle recovery requires saved intent and identity",
      );

    if (["file_mkdir", "file_remove"].includes(reference.kind) && !reference.fileMutation)
      throw new BeachsideError("INVALID_ARGUMENT", "Recovery filesystem intent is missing");

    this.assertRecoverySandbox(reference);
    assertRecoveryResourceKind(reference.kind, reference.resource);

    if (reference.resource)
      assertResourceScope(reference.resource, { provider: this.provider, scope: this.scope });

    for (const mount of reference.mounts ?? [])
      assertResourceScope(mount.volume, { provider: this.provider, scope: this.scope });

    if (
      ["image_build", "volume_create", "snapshot_delete", "volume_delete", "image_delete"].includes(
        reference.kind,
      ) &&
      reference.sandboxId
    )
      throw new BeachsideError("INVALID_ARGUMENT", "Create reference cannot have a sandbox");

    if (
      [
        "destroy",
        "exec",
        "file_write",
        "file_mkdir",
        "file_remove",
        "snapshot_capture",
        "sandbox_suspend",
        "sandbox_resume",
        "sandbox_renew",
      ].includes(reference.kind) &&
      !reference.sandboxId
    )
      throw new BeachsideError("INVALID_ARGUMENT", "Recovery sandbox is missing");

    const completed = (result: RuntimeResult, ref: RecoveryReference) => {
      if (result.kind !== "completed") throw asUnknown(ref);

      return result.value;
    };

    switch (reference.kind) {
      case "sandbox_suspend":
        return new AdapterOperation(this, reference, decodeSuspend, undefined, "sandbox_suspend");
      case "sandbox_resume":
        return new AdapterOperation(this, reference, decodeResume, undefined, "sandbox_resume");
      case "sandbox_renew":
        return new AdapterOperation(this, reference, decodeRenew, undefined, "sandbox_renew");
      case "snapshot_capture":
        return new AdapterOperation(
          this,
          reference,
          (result, ref) => {
            const value = completed(result, ref);

            if (!("snapshot" in value)) throw asUnknown(ref);

            return decodeCapture(this, value, ref);
          },
          undefined,
          "snapshot_capture",
        );
      case "snapshot_restore":
      case "sandbox_fork":
      case "create":
        return new AdapterOperation(
          this,
          reference,
          (result, ref) => {
            const value = completed(result, ref);

            if (!("id" in value) || (ref.kind !== "create" && value.state !== "running"))
              throw asUnknown(ref);

            if (
              ref.mounts?.length &&
              (value.state !== "running" ||
                JSON.stringify(value.mounts) !== JSON.stringify(ref.mounts))
            )
              throw asUnknown(ref, "Recovered mounts not confirmed ready");

            return new AdapterSandbox(this, value.id, value.reference ?? null);
          },
          undefined,
          reference.kind,
        );
      case "snapshot_delete":
      case "volume_delete":
      case "image_delete":
        return new AdapterOperation(
          this,
          reference,
          (result, ref) => {
            const value = completed(result, ref);

            if (!("deleted" in value) || !ref.resource) throw asUnknown(ref);
            assertResourceIdentity(value.reference, ref.resource);

            return value;
          },
          undefined,
          reference.kind,
        );
      case "volume_create":
        return new AdapterOperation(
          this,
          reference,
          (result, ref) => {
            const value = completed(result, ref);

            if (!("filesystem" in value)) throw asUnknown(ref);

            return new AdapterVolume(this, value.reference);
          },
          undefined,
          "volume_create",
        );
      case "image_build":
        return new AdapterOperation(
          this,
          reference,
          (result, ref) => {
            const value = completed(result, ref);

            if (!("preparedId" in value)) throw asUnknown(ref);

            return this.builtImage(value, ref);
          },
          undefined,
          "image_build",
        );
      case "exec":
        return new AdapterOperation(
          this,
          reference,
          (result, ref) => {
            const value = completed(result, ref);

            if (
              !("stdout" in value) ||
              !(value.stdout instanceof Uint8Array) ||
              !(value.stderr instanceof Uint8Array)
            )
              throw asUnknown(ref);

            return checkExec(
              execOutput(value.exitCode, value.stdout, value.stderr, value.truncated),
            );
          },
          undefined,
          "exec",
        );
      case "destroy": {
        const op = new AdapterOperation(
          this,
          reference,
          (result, ref) => {
            const value = completed(result, ref);

            if (!("computeStopped" in value) || !value.computeStopped) throw asUnknown(ref);

            return value;
          },
          undefined,
          "destroy",
        );

        const revocation = destroyRevocation(
          this,
          reference.sandboxId!,
          reference.sandboxReference ?? null,
        );

        if (revocation) credentialCleanup.set(op, revocation);

        return op;
      }

      case "file_mkdir":
      case "file_remove":
        return new AdapterOperation(
          this,
          reference,
          (result, ref) => {
            const value = completed(result, ref);

            if (!("acknowledged" in value) || value.acknowledged !== true) throw asUnknown(ref);
          },
          undefined,
          reference.kind,
        );
      case "file_write":
        return new AdapterOperation(
          this,
          reference,
          (result, ref) => {
            const value = completed(result, ref);

            if (!("bytesWritten" in value) || value.bytesWritten !== ref.file?.bytes)
              throw asUnknown(ref);
          },
          undefined,
          "file_write",
        );
    }
  }

  /** Flush queued built-in trace spans (for example inside `ctx.waitUntil(client.flush())`). */
  async flush(): Promise<void> {
    await this.telemetry.flushAll();
  }

  async close(options: CloseOptions = {}): Promise<void> {
    const budget = connectionBudget(options, "close");

    if (!this.closePromise) {
      this.closed = true;
      processControls.delete(this);
      this.closePromise = this.connection.close();
    }

    try {
      await raceAbort(this.closePromise, budget.signal);
    } finally {
      budget.dispose();
      await this.telemetry.flush(500);
      this.cloudSync?.clearTracked();
    }
  }
}

/** Options for `client.sandboxes.get(reference, options)`. */
export type SandboxGetOptions = WaitOptions & {
  /**
   * Known Beachside Cloud sandbox metadata (or `false` to skip `/fleet` lookup when the caller
   * already knows the sandbox is not Cloud-tracked).
   */
  cloud?: SandboxCloudHint;
};

/** Default storage requirement for new compute cleanup submissions. */
export type ConnectOptions = ObservabilityOptions &
  ConnectionWaitOptions & {
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Release diagnostics preserve thrown JavaScript values.
    onDiagnostic?: (error: unknown) => void;
    cleanup?: { storage?: "require-durable" | "allow-unconfirmed" };
    transfers?: TransferPolicy;
    /**
     * Beachside Cloud sync: with an org API token (`cloud.token` or `BEACHSIDE_TOKEN`), or
     * explicitly opted-in GitHub Actions OIDC (`BEACHSIDE_CLOUD=1`, `BEACHSIDE_ORG`, `cloud: true`,
     * or `cloud: { ... }`), creates and forks register with Beachside Cloud first and confirm
     * after, and destroys delete the record after the provider confirms. `false`, or
     * `BEACHSIDE_CLOUD_REPORTING=0`, turns it off.
     */
    cloud?: boolean | CloudSyncOptions;
  };

/** Compatibility name for connection controls. */
export type DirectConnectOptions = ConnectOptions;

export type { CloseOptions } from "./connection-wait";

export type AdapterConnectOptions<
  C extends z.ZodType,
  K extends z.ZodType,
  S extends RuntimeSession,
> = ConnectOptions & {
  adapter: Pick<AdapterDefinition<C, K, S>, "name" | "config" | "credentials"> & {
    connect: (input: never) => Promise<S>;
    policy?: { schema: z.ZodType; default: Json };
  };
  credentials: z.input<K>;
  onReference?: (reference: RecoveryReference) => void | Promise<void>;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- A cleanup hook may throw any JavaScript value; the diagnostic receives it intact.
  onDiagnostic?: (error: unknown) => void;
} & AdapterConfigOption<C>;

/**
 * `config` may be left out when every field of the adapter's config is optional; it then
 * defaults to `{}`. Adapters with a required field keep `config` required at compile time.
 */
export type AdapterConfigOption<C extends z.ZodType> =
  Record<never, never> extends z.input<C> ? { config?: z.input<C> } : { config: z.input<C> };

export function connectDirect(
  adapter: BoundAdapter,
  options?: ConnectOptions,
): Promise<BeachsideClient<true>>;
export function connectDirect<C extends z.ZodType, K extends z.ZodType, S extends RuntimeSession>(
  options: AdapterConnectOptions<C, K, S>,
): Promise<BeachsideClient<true>>;

export async function connectDirect<
  C extends z.ZodType,
  K extends z.ZodType,
  S extends RuntimeSession,
>(
  options: AdapterConnectOptions<C, K, S> | BoundAdapter,
  observability: ConnectOptions = {},
): Promise<BeachsideClient<true>> {
  // JavaScript callers can pass a provider factory such as `vercel` where a definition belongs.
  if (options instanceof Function || ("adapter" in options && options.adapter instanceof Function))
    throw new BeachsideError(
      "INVALID_ARGUMENT",
      "Expected an adapter definition, got a function: pass the definition (`adapter: vercelAdapter`) or call the provider factory (`Beachside.connect(vercel({ ... }))`)",
      "none",
    );

  const cleanup = z
    .strictObject({ storage: z.enum(["require-durable", "allow-unconfirmed"]).optional() })
    .optional()
    .safeParse(("bound" in options ? observability : options).cleanup);

  if (!cleanup.success)
    throw new BeachsideError("INVALID_ARGUMENT", "Invalid cleanup configuration", "none");
  const storage = cleanup.data?.storage ?? "require-durable";

  const connectOptions = "bound" in options ? observability : options;

  const cliSession = await readCliCloudSession(connectOptions.cloud);

  const sync = cloudSync(
    connectOptions.cloud,
    "bound" in options ? options.name : options.adapter.name,
    undefined,
    cliSession,
  );

  const cloudOption =
    connectOptions.cloud === undefined ||
    connectOptions.cloud === true ||
    connectOptions.cloud === false
      ? undefined
      : connectOptions.cloud;

  const onTraceWarning = cloudOption?.onTraceWarning;

  // SAFETY: `process` is absent outside Node-like runtimes, so it is read as optional.
  const processEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env;

  const tracePolicy =
    connectOptions.cloud === false
      ? null
      : resolveTracePolicy({
          flag: cloudOption?.trace ?? cloudOption?.traces,
          flagReason: "cloud.trace",
          env: processEnv,
          ...(cliSession?.trace !== undefined && { configTrace: cliSession.trace }),
          signedIn: true,
          cloudUrl: cloudOption?.url ?? sync?.cloudUrl,
          tracesUrl: cloudOption?.tracesUrl?.trim() || undefined,
        });

  const injectedTracer =
    connectOptions.cloud !== false &&
    cloudOption?.trace !== false &&
    cloudOption?.traces !== false &&
    !cloudReportingDisabledReason(processEnv) &&
    connectOptions.tracing !== false &&
    !(connectOptions.tracing && connectOptions.tracing.tracerProvider)
      ? cloudOption?.tracer
      : undefined;

  const builtInTracerConfig =
    connectOptions.cloud === false
      ? false
      : {
          ...cloudOption,
          ...(sync?.cloudUrl && !cloudOption?.url && { url: sync.cloudUrl }),
        };

  const builtInTracer =
    injectedTracer ??
    resolveBuiltInTracer(
      builtInTracerConfig,
      connectOptions.tracing,
      sync
        ? (opts) =>
            sync
              .mintTraceToken({ ttlSeconds: 3600, ...(opts?.refresh && { refresh: true }) })
              .then((minted) =>
                minted ? { token: minted.token, expiresAt: minted.expiresAt } : undefined,
              )
        : undefined,
      {
        ...(sync && {
          isEnabled: () => sync.isOrgTracingEnabled(undefined, { throwOnFailure: true }),
        }),
        ...(onTraceWarning && { onWarning: onTraceWarning }),
        ...(cliSession?.trace !== undefined && { configTrace: cliSession.trace }),
      },
    );

  const ownsBuiltInTracer = builtInTracer !== null && !injectedTracer;
  const explicitCloudTraces = Boolean(tracePolicy?.explicit);

  const parsedConfig =
    "bound" in options ? undefined : RequestedConfig.safeParse(options.config).data;

  const defaultLifetimeSeconds =
    "bound" in options
      ? options.lifecycle?.lifetimeSeconds
      : parsedConfig?.lifecycle?.lifetimeSeconds;

  const defaultNetworkAllowlist =
    "bound" in options ? options.networkAllowlist : parsedConfig?.network?.allow;

  const requested = "bound" in options ? options : parsedConfig;

  const defaultUsage =
    requested?.resources || requested?.region
      ? { resources: requested.resources, region: requested.region }
      : undefined;

  if (sync && defaultUsage) sync.requested = defaultUsage;

  const summariesEnabled =
    sync !== null &&
    isOperationSummariesEnabled(
      connectOptions.cloud,
      processEnv,
      cliSession?.operations !== undefined
        ? { configOperations: cliSession.operations }
        : undefined,
    );

  const injectedSummaryBatcher = summariesEnabled ? cloudOption?.operationSummaries : undefined;

  const summaryBatcher = summariesEnabled
    ? (injectedSummaryBatcher ??
      new OperationSummaryBatcher({
        send: async (operations, opts) => {
          await sync.postOperations(operations, opts);
        },
      }))
    : null;

  const ownsSummaryBatcher = summaryBatcher !== null && !injectedSummaryBatcher;

  const telemetry = new Telemetry(
    connectOptions,
    "direct",
    "bound" in options ? options.name : options.adapter.name,
    builtInTracer,
    onTraceWarning,
    explicitCloudTraces,
    ownsBuiltInTracer,
    summaryBatcher,
    ownsSummaryBatcher,
    defaultUsage
      ? {
          region: defaultUsage.region,
          vcpus: defaultUsage.resources?.vcpus,
          memoryMiB: defaultUsage.resources?.memoryMiB,
        }
      : undefined,
  );

  if (builtInTracer) telemetry.noteExternalOtelWarning();

  const budget = connectionBudget(connectOptions, "connect");

  try {
    return await telemetry.run(
      "beachside.connect",
      async () => {
        if ("bound" in options) {
          const connection = await connectAdapter(options, {
            config: {},
            credentials: {},
            signal: budget.signal,
            onDiagnostic: observability.onDiagnostic,
          });

          return new AdapterDirectClient(
            options.name,
            connection,
            undefined,
            observability,
            storage,
            observability.transfers,
            sync,
            builtInTracer,
            telemetry,
            defaultLifetimeSeconds,
            defaultNetworkAllowlist,
            defaultUsage,
          );
        }

        const connection = await connectAdapter(options.adapter, {
          config: options.config,
          credentials: options.credentials,
          onDiagnostic: options.onDiagnostic,
          signal: budget.signal,
        });

        return new AdapterDirectClient(
          options.adapter.name,
          connection,
          options.onReference,
          options,
          storage,
          options.transfers,
          sync,
          builtInTracer,
          telemetry,
          defaultLifetimeSeconds,
          defaultNetworkAllowlist,
          defaultUsage,
        );
      },
      { omitRootOnSuccess: true },
    );
  } catch (error) {
    if (ownsBuiltInTracer) builtInTracer?.dispose();

    if (ownsSummaryBatcher) summaryBatcher?.dispose();
    throw error;
  } finally {
    budget.dispose();
  }
}
