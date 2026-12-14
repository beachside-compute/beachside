import {
  SandboxInfoSchema,
  LifecycleInput,
  ResolvedLifecycleInput,
  SuspendResult,
  ResumeResult,
  ResourceScope,
  RenewRequest,
  PreviewPort,
  PreviewResult,
  ResolvedRenewInput,
  sandboxReference,
  listedLabels,
  listedTime,
  assertSandboxReference,
  assertResourceScope,
  unknownSandboxFacts,
  nativeDeadline,
  PreserveSchema,
  ResourceMinimums,
  DEFAULT_LIFETIME_SECONDS,
  AllowNetworkSetting,
  ALLOW_NETWORK_POLICY,
  allowlistConfig,
  throwAllowlistError,
  type SandboxInfo,
  type SandboxReference,
} from "@beachside/adapter";
import { z } from "zod";
import { directoryEntries, GuestStat } from "./filesystem";
import { daytonaState } from "./state-native";
import { reopenDaytonaProcess, startDaytonaProcess } from "./process-native";
import {
  MountDurability as importMountDurability,
  type ResourceReference,
} from "@beachside/adapter";
import {
  AdapterError,
  AdapterFilesystemError,
  AdapterCheckpointError,
  type OperationOutcome,
  defineAdapter,
  type AttemptContext,
  type ObserveContext,
} from "@beachside/adapter";
import type { DriverResult } from "@beachside-internal/provider-spi";
import {
  boundedBytes,
  DAYTONA_ALLOWLIST_LIMITS,
  daytonaProvider,
  daytonaNetworkMatches,
  daytonaRegistration,
  type DaytonaEndpointPair,
  type DaytonaNetworkPolicy,
} from "./index";

const NamedNetwork = z.enum(["blocked", "internet", "daytona-default"]);

const Configuration = z
  .strictObject({
    apiUrl: z.url().default("https://app.daytona.io/api"),
    toolboxOrigin: z.url().default("https://proxy.app.daytona.io"),
    target: z.string().min(1),
    environment: z
      .discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("prepared"),
          value: z.string().min(1),
          binding: z.strictObject({ provider: z.string().min(1), scope: ResourceScope }).optional(),
        }),
        z.strictObject({ kind: z.literal("oci"), value: z.string().min(1) }),
      ])
      .optional(),
    /**
     * `daytona-default`, `internet`, `blocked`, or `{ allow: [...] }`: outbound HTTP(S) only to
     * those hosts (up to 100, `*.` wildcards) plus up to 10 IPv4 ranges. Allowlists, like
     * `internet` and `blocked`, need an organization without limited egress (Tier 3 and above).
     */
    network: z.union([NamedNetwork, AllowNetworkSetting]).optional(),
    networkPolicy: z.enum(["blocked", "internet", "daytona-default"]).optional(),
    snapshots: z
      .strictObject({
        restartAfterCapture: z.boolean().default(true),
        /**
         * Capture depth. `filesystem` (the default) stops, captures and restarts the source;
         * `filesystem+memory` takes a hot snapshot of a running Linux VM, and containers reject it.
         */
        preserve: PreserveSchema.optional(),
      })
      .default({ restartAfterCapture: true }),
    /** @deprecated Use `lifecycle: { lifetimeSeconds }`. */
    ttlMinutes: z.coerce.number().int().min(1).safe().optional(),
    /**
     * Minimum size. Daytona fixes a size when it builds a snapshot, so OCI images are built with
     * it and a prepared snapshot must already meet it.
     */
    resources: ResourceMinimums.optional(),
    preview: z
      .strictObject({
        /**
         * `protected` returns the URL with Daytona's sandbox-wide `x-daytona-preview-token` header;
         * `public` returns a signed URL for that port only, which anyone holding it can open
         * until it expires.
         */
        access: z.enum(["protected", "public"]).default("protected"),
        /** Lifetime of each public (signed) preview URL: 1 second to 24 hours. */
        expiresInSeconds: z.number().int().min(1).max(86_400).default(3600),
      })
      .default({ access: "protected", expiresInSeconds: 3600 }),
    ssh: z
      .strictObject({
        /** Lifetime of each SSH access token `sshTarget()` mints; Daytona's default is 60. */
        expiresInMinutes: z.number().int().min(1).max(1440).default(60),
      })
      .default({ expiresInMinutes: 60 }),
    lifecycle: z
      .strictObject({
        lifetimeSeconds: z.number().int().positive().safe().optional(),
        idleSeconds: z.number().int().positive().safe().max(86400).optional(),
        suspension: z
          .strictObject({ preserve: z.enum(["filesystem", "filesystem+memory"]) })
          .optional(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.lifecycle?.lifetimeSeconds !== undefined && value.ttlMinutes !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["lifecycle", "lifetimeSeconds"],
        message: "Supply lifecycle.lifetimeSeconds or the deprecated ttlMinutes, not both",
      });

    if (value.network !== undefined && value.networkPolicy !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["network"],
        message: "Supply network or the deprecated networkPolicy, not both",
      });
  })
  .transform(({ network, ...value }) => {
    const allow = allowlistConfig("Daytona", network, DAYTONA_ALLOWLIST_LIMITS);

    const named = NamedNetwork.safeParse(network);

    const networkPolicy: DaytonaNetworkPolicy = AllowNetworkSetting.safeParse(network).success
      ? ALLOW_NETWORK_POLICY
      : ((named.success ? named.data : undefined) ?? value.networkPolicy ?? "daytona-default");

    return {
      ...value,
      networkPolicy,
      ...allow,
      ttlMinutes:
        value.lifecycle?.lifetimeSeconds === undefined
          ? (value.ttlMinutes ?? DEFAULT_LIFETIME_SECONDS / 60)
          : nativeMinutes(value.lifecycle.lifetimeSeconds),
      autoStopMinutes:
        value.lifecycle?.idleSeconds === undefined
          ? 0
          : Math.ceil(value.lifecycle.idleSeconds / 60),
    };
  });

/** Daytona keeps lifetimes in whole minutes, so seconds round up. */
function nativeMinutes(seconds: number): number {
  return Math.ceil(seconds / 60);
}

const CompactObservation = SandboxInfoSchema.omit({ reference: true });

/** Native suspension by sandbox class: containers stop, Linux VMs pause with memory. */
const suspensionFacts = {
  container: { preserve: "filesystem", processes: "terminated", connections: "dropped" },
  "linux-vm": { preserve: "filesystem+memory", processes: "preserved", connections: "dropped" },
} as const;

type SuspensionFacts = (typeof suspensionFacts)[keyof typeof suspensionFacts];

function factsFor(preserve: SuspendResult["preserve"]): SuspensionFacts {
  return preserve === "filesystem+memory" ? suspensionFacts["linux-vm"] : suspensionFacts.container;
}

/** A memory pause completes only at native paused; a stop completes at any inactive state. */
function suspendedAs(observation: SandboxInfo, facts: SuspensionFacts) {
  return facts.preserve === "filesystem+memory"
    ? observation.nativeState === "paused"
    : ["stopped", "suspended"].includes(observation.state);
}

/** A stopped VM has discarded memory, so a requested pause cannot be confirmed. */
function lostMemory(observation: SandboxInfo, facts: SuspensionFacts) {
  return facts.preserve === "filesystem+memory" && observation.nativeState === "stopped";
}

const SuspendToken = z.strictObject({
  acknowledged: z.literal(true),
  preserve: z.enum(["filesystem", "filesystem+memory"]),
  processes: z.enum(["terminated", "preserved"]),
  connections: z.literal("dropped"),
  completed: SuspendResult.omit({ reference: true })
    .extend({ observation: CompactObservation })
    .optional(),
});

function compactCompletion(value: SuspendResult | ResumeResult) {
  const { reference: _reference, ...result } = value;
  const { reference: _observedReference, ...observation } = value.observation;

  return { ...result, observation };
}

const ResumeToken = z.strictObject({
  acknowledged: z.literal(true),
  /** Read before dispatch; tokens saved before Linux VM pause was mapped resumed fresh. */
  execution: z.enum(["fresh", "resumed"]).optional(),
  completed: ResumeResult.omit({ reference: true })
    .extend({ observation: CompactObservation })
    .optional(),
});

const RenewToken = z.strictObject({ acknowledged: z.literal(true) });

function suspendOutcome(
  reference: SandboxReference,
  acknowledged: boolean,
  observation: SandboxInfo | null,
  facts: SuspensionFacts = suspensionFacts.container,
): OperationOutcome {
  if (!acknowledged)
    return {
      kind: "sandbox_suspend",
      status: "unknown",
      reference,
      acknowledged: false,
      observation,
    };

  return {
    kind: "sandbox_suspend",
    status: "partial",
    reference,
    acknowledged: true,
    ...facts,
    observation,
  };
}

const Credentials = z.strictObject({ apiKey: z.string().min(1) });

const Token = z.strictObject({ submissionId: z.string().min(1).max(128) });

/** A pending create also keeps the sandbox id Daytona acknowledged, when it sent one. */
const CreateToken = Token.extend({ sandboxId: z.string().min(1).max(512).optional() });

const RestoreToken = Token.extend({ sandboxId: z.string().min(1).max(512).optional() });

const ImageToken = Token.extend({
  image: z.string().min(1).max(512),
  discoveryDeadline: z.number().int().nonnegative().optional(),
  snapshotId: z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,128}$/)
    .optional(),
  /** Native ID returned by this attempt's own POST; discovered IDs never set it. */
  acknowledgedId: z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,128}$/)
    .optional(),
});

function destroyOutcome(token: z.infer<typeof DestroyToken>): OperationOutcome {
  return {
    kind: "destroy",
    status: "unknown",
    retainedVolumes:
      token.mountDurability?.map((mount) => {
        if (mount.volume.kind !== "volume")
          throw new AdapterError("INTERNAL", "Invalid retained volume identity");

        return { ...mount.volume, kind: "volume" as const };
      }) ?? [],
  };
}

const ExecToken = z.strictObject({
  submissionId: z.string().min(1).max(128),
  maxOutputBytes: z.number().int().nonnegative().max(1_048_576),
  receiptDeadline: z.number().int().nonnegative().optional(),
});

const WriteToken = z.strictObject({
  submissionId: z.string().min(1).max(128),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});

const errorCodes = {
  invalid: "INVALID_ARGUMENT",
  unsupported: "UNSUPPORTED",
  unauthorized: "UNAUTHENTICATED",
  forbidden: "FORBIDDEN",
  not_found: "NOT_FOUND",
  conflict: "CONFLICT",
  capacity: "CAPACITY",
  rate_limit: "RATE_LIMIT",
  unavailable: "UNAVAILABLE",
  timeout: "TIMEOUT",
  internal: "INTERNAL",
} as const;

const DestroyToken = z.strictObject({
  sandboxId: z.string().min(1).max(512),
  deletionAccepted: z.boolean().optional(),
  stage: z.enum(["uncertain", "accepted", "rejected"]).optional(),
  rejectionCode: z.enum(Object.values(errorCodes)).optional(),
  retainedResources: z.array(z.string().min(1).max(512)).max(128).optional(),
  mountDurability: z.array(importMountDurability).max(32).optional(),
});

function requireDestroyTokenCapacity(token: z.infer<typeof DestroyToken>): void {
  const versions: z.infer<typeof DestroyToken>[] = [
    token,
    { ...token, stage: "accepted", deletionAccepted: true },
    { ...token, stage: "rejected", rejectionCode: "INVALID_ARGUMENT" },
  ];

  if (
    versions.some(
      (version) =>
        !DestroyToken.safeParse(version).success ||
        new TextEncoder().encode(JSON.stringify(version)).length > 4096,
    )
  )
    throw new AdapterError("CAPACITY", "Daytona destroy custody exceeds recovery token bound");
}

const states = new Map<string, import("@beachside/adapter").SandboxState>([
  ["started", "running"],
  ["stopped", "stopped"],
  ["archived", "suspended"],
  ["paused", "suspended"],
  ["starting", "restoring"],
  ["restoring", "restoring"],
  ["resuming", "restoring"],
  ["creating", "creating"],
  ["destroying", "destroying"],
  ["destroyed", "destroyed"],
]);

/** Labels the adapter writes on every sandbox it creates; listings leave them out. */
const MARKER_LABELS = new Set([
  "beachside.submission",
  "beachside.operation",
  "beachside.imageSnapshot",
  "beachside.secrets",
]);

// Retained labels are summaries; mountDurability preserves the full scoped native identity.
function retainedVolumeLabel(nativeId: string): string {
  const label = `daytona-volume:${nativeId}`;

  return label.length <= 512 ? label : nativeId;
}

function failure(result: Exclude<DriverResult, { status: "completed" }>, ctx: AttemptContext) {
  if (result.status === "rejected")
    return ctx.reject(errorCodes[result.error.code], result.error.message);

  return ctx.unknown(
    result.status === "unknown" ? result.reason : "Daytona result remains uncertain",
  );
}

async function createResult(
  result: DriverResult & { nativeSandbox?: { id: string; labels?: Record<string, string> } },
  ctx: AttemptContext,
  referenceFor: (
    id: string,
    operation: string,
    submission: string,
    nativeDetail?: { id: string; labels?: Record<string, string> },
  ) => Promise<SandboxReference | null>,
  useNativeDetail = false,
) {
  if (result.status === "completed") {
    if (result.value.kind !== "sandbox") return ctx.unknown("Daytona returned another result kind");

    return {
      id: result.value.observation.ref.nativeId,
      reference:
        (await referenceFor(
          result.value.observation.ref.nativeId,
          ctx.operationId,
          ctx.submissionId,
          useNativeDetail ? result.nativeSandbox : undefined,
        )) ?? undefined,
      state:
        result.value.observation.state === "running" ? ("running" as const) : ("unknown" as const),
    };
  }

  if (result.status === "pending")
    return ctx.pending(
      result.nativeSandbox?.id
        ? { submissionId: ctx.submissionId, sandboxId: result.nativeSandbox.id }
        : { submissionId: ctx.submissionId },
      { pollAfterMs: result.observeAfterMs },
    );

  return failure(result, ctx);
}

async function observedCreate(
  result: DriverResult & { nativeSandbox?: { id: string; labels?: Record<string, string> } },
  ctx: ObserveContext,
  submissionId: string,
  operationId: string,
  referenceFor: (
    id: string,
    operation: string,
    submission: string,
    nativeDetail?: { id: string; labels?: Record<string, string> },
  ) => Promise<SandboxReference | null>,
  acknowledgedId?: string,
) {
  if (result.status === "completed") {
    if (result.value.kind !== "sandbox") return ctx.unknown("Daytona returned another result kind");

    return {
      id: result.value.observation.ref.nativeId,
      reference:
        (await referenceFor(
          result.value.observation.ref.nativeId,
          operationId,
          submissionId,
          result.nativeSandbox,
        )) ?? undefined,
      state:
        result.value.observation.state === "running" ? ("running" as const) : ("unknown" as const),
    };
  }

  if (result.status === "pending") {
    // Keep the acknowledged id on every pending poll: the listing lags creation, so a token
    // without it would fall back to discovery and could lose a sandbox that already exists.
    const sandboxId = result.nativeSandbox?.id ?? acknowledgedId;

    return ctx.pending(sandboxId ? { submissionId, sandboxId } : { submissionId }, {
      pollAfterMs: result.observeAfterMs,
    });
  }

  return ctx.unknown(
    result.status === "unknown" ? result.reason : "Daytona discovery has no confirmed completion",
  );
}

function bytes(base64?: string) {
  return Uint8Array.from(Buffer.from(base64 ?? "", "base64"));
}

function executionValue(result: DriverResult) {
  if (result.status !== "completed" || result.value.kind !== "execution") return null;

  if (!result.value.observation.completed) return null;
  const output = result.value.observation;

  return {
    exitCode: output.exitCode ?? null,
    stdout: bytes(output.stdoutBase64),
    stderr: bytes(output.stderrBase64),
    truncated: output.truncated ?? false,
  };
}

function fileWriteValue(result: DriverResult) {
  if (result.status !== "completed" || result.value.kind !== "file_write") return null;

  if (!result.value.observation.complete) return null;

  return { bytesWritten: result.value.observation.bytesWritten };
}

function destroyValue(result: DriverResult) {
  if (result.status !== "completed" || result.value.kind !== "destroy") return null;

  if (!result.value.observation.computeStopped) return null;

  return {
    computeStopped: true,
    retainedResources: result.value.observation.retainedResources,
  };
}

/** Daytona's public adapter uses the pinned single-attempt native HTTP boundary. */
export function createDaytonaAdapter(
  fetchImpl?: typeof fetch,
  trustedEndpoints: DaytonaEndpointPair[] = [],
) {
  const configSchema = Configuration.superRefine((value, ctx) => {
    try {
      const configuration = {
        apiUrl: value.apiUrl,
        toolboxOrigin: value.toolboxOrigin,
        target: value.target,
        networkPolicy: value.networkPolicy,
        ttlMinutes: String(value.ttlMinutes),
        autoStopMinutes: String(value.autoStopMinutes),
      };

      // An allowlist that failed to parse is reported by connect; validate the rest here.
      if (value.networkPolicy === ALLOW_NETWORK_POLICY)
        Object.assign(configuration, { allowlist: value.allowlist ?? "invalid.invalid" });

      daytonaRegistration(fetchImpl, trustedEndpoints).validate({
        credentials: { apiKey: "validation-only" },
        configuration,
      });
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["apiUrl"],
        message: "Daytona endpoint pair is not trusted by this host",
      });
    }
  });

  return defineAdapter({
    name: "daytona",
    displayName: "Daytona",
    setup: {
      credentials: {
        apiKey: {
          env: "DAYTONA_API_KEY",
          description: "A Daytona API key from the dashboard.",
          url: "https://app.daytona.io/dashboard/keys",
        },
      },
      config: {
        target: {
          env: "DAYTONA_TARGET",
          required: true,
          description: "The Daytona region (target) sandboxes run in, such as us.",
        },
      },
      // Daytona has no default image, so a new profile starts on its small prepared snapshot.
      defaults: { environment: { kind: "prepared", value: "daytona-small" } },
      docs: "https://beachside.run/docs/providers/daytona/",
    },
    config: configSchema,
    credentials: Credentials,
    async connect({ config, credentials }) {
      throwAllowlistError(config);

      const { driver, scope } = await daytonaProvider({
        apiKey: credentials.apiKey,
        apiUrl: config.apiUrl,
        toolboxOrigin: config.toolboxOrigin,
        target: config.target,
        networkPolicy: config.networkPolicy,
        allowlist: config.allowlist,
        ttlMinutes: config.ttlMinutes,
        autoStopMinutes: config.autoStopMinutes,
        resources: config.resources,
        fetch: fetchImpl,
        trustedEndpoints,
      });

      const native = (id: string) => ({ kind: "sandbox" as const, scope, nativeId: id });

      const identity = (ctx: AttemptContext) => ({
        projectId: "adapter",
        operationId: ctx.operationId,
        submissionId: ctx.submissionId,
        invocationKey: ctx.invocationKey,
      });

      const caps = await driver.capabilities(scope);

      const partition = {
        region: config.target,
        endpoint: config.apiUrl,
        toolboxOrigin: config.toolboxOrigin,
      };

      // Both non-blocked policies send the same native settings, so they share the
      // partition that existing provider-managed egress references already carry.
      if (config.networkPolicy === ALLOW_NETWORK_POLICY)
        Object.assign(partition, {
          networkPolicy: ALLOW_NETWORK_POLICY,
          allowlist: config.allowlist,
        });
      else if (config.networkPolicy !== "blocked")
        Object.assign(partition, { networkPolicy: "daytona-default" });

      const resourceBinding = {
        authority: { kind: "organization", id: scope.accountId! },
        partition,
      };

      const builtImage = (id: string, acknowledged: boolean): ResourceReference => ({
        version: 1,
        kind: "image",
        provider: "daytona",
        scope: structuredClone(resourceBinding),
        nativeId: id,
        ownership: acknowledged ? "verified-created" : "unknown",
      });

      const resourceState = daytonaState({
        scope: { authority: { kind: "organization", id: scope.accountId! }, partition },
        apiUrl: config.apiUrl,
        apiKey: credentials.apiKey,
        target: config.target,
        restartAfterCapture: config.snapshots.restartAfterCapture,
        preserve: config.snapshots.preserve,
        fetch: fetchImpl ?? fetch,
      });

      const idlePolicy = (
        value: Awaited<ReturnType<typeof resourceState.box>>,
      ): SandboxInfo["idleStop"] => {
        const minutes = (interval: number | null | undefined) =>
          interval != null && Number.isSafeInteger(interval) && interval >= 0 ? interval : null;

        const stop = minutes(value.autoStopInterval);

        if (stop === null) return unknownSandboxFacts().idleStop;

        if (stop > 0)
          return {
            status: "known",
            value: {
              seconds: stop * 60,
              action: "stop",
              wakesOnRequest: false,
              activity: ["inbound", "calls"],
            },
          };

        // Auto-stop and auto-pause are exclusive; only Linux VMs can pause when idle.
        if (value.sandboxClass !== "linux-vm") return { status: "known", value: null };
        const pause = minutes(value.autoPauseInterval);

        if (pause === null) return unknownSandboxFacts().idleStop;

        return {
          status: "known",
          value: pause === 0 ? null : { seconds: pause * 60, action: "suspend" },
        };
      };

      const inspection = async (
        id: string,
        expected?: SandboxReference,
        ctx?: import("@beachside/adapter").ReadContext,
      ): Promise<SandboxInfo> => {
        let value;

        try {
          value = await resourceState.box(id, ctx);
        } catch (error) {
          if (error instanceof AdapterError) throw error;
          throw new AdapterError("UNAVAILABLE", "Daytona native detail is unavailable");
        }

        if (value.networkBlockAll === undefined || value.public === undefined)
          throw new AdapterError(
            "UNAVAILABLE",
            "Daytona native network/visibility policy is unavailable",
          );

        if (!daytonaNetworkMatches(value, config.networkPolicy, config.allowlist) || value.public)
          throw new AdapterError("CONFLICT", "Daytona native network/visibility policy differs");
        const operation = value.labels?.["beachside.operation"];
        const submission = value.labels?.["beachside.submission"];

        const reference =
          operation && submission
            ? sandboxReference("daytona", resourceBinding, value.id, { operation, submission })
            : null;

        if (expected) {
          if (!reference)
            throw new AdapterError("CONFLICT", "Native sandbox creation correlation is missing");
          assertSandboxReference(reference, expected);
        }

        return {
          ...unknownSandboxFacts(),
          reference,
          state: states.get(value.state) ?? "unknown",
          nativeState: value.state,
          observedAt: new Date().toISOString(),
          expires: nativeDeadline(value.autoDestroyAt, "sandbox"),
          idleStop: idlePolicy(value),
          retention:
            value.autoDeleteInterval != null && Number.isSafeInteger(value.autoDeleteInterval)
              ? {
                  status: "known",
                  value: {
                    autoDeleteAfterStoppedSeconds:
                      value.autoDeleteInterval < 0 ? null : value.autoDeleteInterval * 60,
                  },
                }
              : unknownSandboxFacts().retention,
          resources:
            value.cpu !== undefined &&
            value.cpu > 0 &&
            value.memory !== undefined &&
            Number.isSafeInteger(value.memory) &&
            value.memory > 0
              ? { status: "known", value: { vcpus: value.cpu, memoryMiB: value.memory * 1024 } }
              : unknownSandboxFacts().resources,
        };
      };

      const lifecycleSource = async (
        box: import("@beachside/adapter").Sandbox,
        ctx: import("@beachside/adapter").ReadContext,
      ) => {
        if (!box.reference)
          throw new AdapterError("UNSUPPORTED", "Verified sandbox identity required");
        assertResourceScope(box.reference, { provider: "daytona", scope: resourceBinding });
        const info = await inspection(box.id, box.reference, ctx);
        const nativeBox = await resourceState.box(box.id, ctx, box.reference);

        if (nativeBox.state !== info.nativeState)
          throw new AdapterError("UNAVAILABLE", "Native lifecycle state changed during validation");

        if (!nativeBox.sandboxClass)
          throw new AdapterError("UNAVAILABLE", "Native sandbox class unavailable");

        if (nativeBox.sandboxClass !== "container" && nativeBox.sandboxClass !== "linux-vm")
          throw new AdapterError(
            "UNSUPPORTED",
            "Suspension supports Daytona container and Linux VM sandboxes only",
          );

        if (!nativeBox.mountsKnown)
          throw new AdapterError("UNAVAILABLE", "Native mount facts unavailable");

        if (nativeBox.volumes.length)
          throw new AdapterError("UNSUPPORTED", "Suspension requires known unmounted compute");

        if (
          nativeBox.autoDeleteInterval == null ||
          !Number.isSafeInteger(nativeBox.autoDeleteInterval)
        )
          throw new AdapterError("UNAVAILABLE", "Native auto-delete policy unavailable");

        if (nativeBox.autoDeleteInterval >= 0)
          throw new AdapterError(
            "UNAVAILABLE",
            "Suspension requires auto-delete disabled (negative interval)",
          );

        return { info, facts: suspensionFacts[nativeBox.sandboxClass] };
      };

      const requiredPreserve = config.lifecycle?.suspension?.preserve;

      /**
       * Configured preservation is checked against the actual sandbox, never weakened. Either
       * class can stop, so a configured filesystem suspension stops a Linux VM instead of pausing.
       */
      const suspendable = (native: SuspensionFacts) => {
        if (!requiredPreserve || requiredPreserve === native.preserve) return native;

        if (requiredPreserve === "filesystem") return suspensionFacts.container;

        throw new AdapterError(
          "UNSUPPORTED",
          "Daytona container suspension preserves filesystem only; memory preservation requires a Linux VM sandbox",
        );
      };

      const referenceFor = async (
        id: string,
        operation: string,
        submission: string,
        nativeDetail?: { id: string; labels?: Record<string, string> },
      ) => {
        // The driver has already checked scope and labels on mount/observation detail reads.
        if (nativeDetail) {
          if (
            nativeDetail.id !== id ||
            nativeDetail.labels?.["beachside.operation"] !== operation ||
            nativeDetail.labels?.["beachside.submission"] !== submission
          )
            return null;

          return sandboxReference("daytona", resourceBinding, id, { operation, submission });
        }

        try {
          const info = await inspection(id);

          const expected = sandboxReference("daytona", resourceBinding, id, {
            operation,
            submission,
          });

          if (!info.reference) return null;
          assertSandboxReference(info.reference, expected);

          return info.reference;
        } catch {
          return null;
        } // Confirmed creation remains usable when optional native metadata cannot be read.
      };

      const destroyToken = (
        sandboxId: string,
        mounts: Awaited<ReturnType<typeof resourceState.box>>["volumes"],
        retainedResources?: string[],
      ): z.infer<typeof DestroyToken> => {
        const token: z.infer<typeof DestroyToken> = {
          sandboxId,
          stage: "uncertain",
          mountDurability: mounts.map((mount) => ({
            volume: {
              version: 1,
              kind: "volume",
              provider: "daytona",
              scope: { authority: { kind: "organization", id: scope.accountId! }, partition },
              nativeId: mount.volumeId,
              ownership: "unknown",
            },
            path: mount.mountPath,
            status: "unconfirmed",
          })),
        };

        if (retainedResources !== undefined) token.retainedResources = retainedResources;
        requireDestroyTokenCapacity(token);

        return token;
      };

      const restoreToken = (
        submissionId: string,
        sandboxId?: string,
      ): { submissionId: string } | { submissionId: string; sandboxId: string } => {
        if (sandboxId) return { submissionId, sandboxId };

        return { submissionId };
      };

      const restoreUnknown = (
        result: Awaited<ReturnType<typeof driver.create>>,
        mounts: import("@beachside/adapter").MountSpec[],
        ctx: AttemptContext | ObserveContext,
      ) => {
        const detail = result.acknowledgedSandbox ?? result.nativeSandbox;

        return ctx.unknown(
          result.status === "unknown" ? result.reason : "Restore verification is incomplete",
          {
            kind: "snapshot_restore",
            status: "unknown",
            sandbox: detail
              ? sandboxReference("daytona", resourceBinding, detail.id, {
                  operation: detail.labels!["beachside.operation"]!,
                  submission: detail.labels!["beachside.submission"]!,
                })
              : undefined,
            mounts,
          },
        );
      };

      // Daytona documents volumes for containers; mounted Linux VM restore is not mapped.
      const mountedRestore = (info: import("@beachside/adapter").SnapshotInfo) =>
        info.source?.class !== "linux-vm";

      const validateRestore = async (
        input: import("@beachside/adapter").SnapshotRestoreInput,
        ctx: import("@beachside/adapter").ReadContext,
      ) => {
        const info = await resourceState.inspectSnapshot(input.snapshot, ctx);

        // Hot captures come from Linux VMs only and resume their processes.
        const hot =
          info.preserve === "filesystem+memory" &&
          info.restoreExecution === "resume" &&
          info.source?.class === "linux-vm";

        if (
          info.mountHandling !== "none" ||
          info.mounts.length ||
          info.state !== "ready" ||
          !(hot || (info.preserve === "filesystem" && info.restoreExecution === "fresh")) ||
          Object.keys(input.request.resources ?? {}).length
        )
          throw new AdapterError(
            "UNSUPPORTED",
            "Only mount-free snapshots captured by this adapter can be restored",
          );

        // A hot capture resumes its processes with the environment they were captured with.
        if (hot && Object.keys(input.request.env ?? {}).length)
          throw new AdapterError(
            "UNSUPPORTED",
            "Restore-time environment variables are unsupported for Daytona memory snapshots",
          );

        if (input.request.mounts?.length) {
          if (!mountedRestore(info))
            throw new AdapterError(
              "UNSUPPORTED",
              "Mounted restore of a Linux VM snapshot is not mapped",
            );

          if (
            input.request.networkPolicy === "blocked" ||
            input.request.networkPolicy === ALLOW_NETWORK_POLICY
          )
            throw new AdapterError(
              "UNSUPPORTED",
              "Mounted restore requires internet or daytona-default network; blocked or allowlisted startup enforcement is unqualified",
            );

          const checked = await resourceState.fields.checkMounts!(
            {
              image: { kind: "prepared", value: input.snapshot.nativeId },
              networkPolicy: input.request.networkPolicy,
              mounts: input.request.mounts,
            },
            ctx,
          );

          if (checked.status !== "supported")
            throw new AdapterError(
              checked.status === "unsupported" ? "UNSUPPORTED" : "UNAVAILABLE",
              checked.reason,
            );
        }
      };

      const createMutation = {
        mountInput: "specs" as const,
        // Daytona restores boot fresh from a filesystem snapshot, so create options apply as on create.
        options: {
          env: true,
          labels: true,
          lifetime: { minSeconds: 1, maxSeconds: Number.MAX_SAFE_INTEGER },
        },
        recovery: { version: 1, token: RestoreToken },
        async prepare(
          input: import("@beachside/adapter").SnapshotRestoreInput,
          ctx: import("@beachside/adapter").ReadContext,
        ) {
          if ("beachside.imageSnapshot" in (input.request.labels ?? {}))
            throw new AdapterError("INVALID_ARGUMENT", "Reserved Daytona snapshot label");
          await validateRestore(input, ctx);

          const plan = await driver.prepare({
            scope,
            image: { kind: "prepared", value: input.snapshot.nativeId },
            networkPolicy: input.request.networkPolicy,
          });

          if (!plan.supported || !plan.effectiveImage)
            throw new AdapterError("UNSUPPORTED", plan.reason ?? "Restore unsupported");

          return input;
        },
        async submit(
          input: import("@beachside/adapter").SnapshotRestoreInput,
          ctx: AttemptContext,
        ) {
          try {
            await validateRestore(input, { signal: ctx.signal, deadline: Date.now() + 30000 });
          } catch (error) {
            if (error instanceof AdapterError) return ctx.reject(error.code, error.message);
            throw error;
          }

          if (ctx.signal.aborted)
            return ctx.reject("UNAVAILABLE", "Restore cancelled before dispatch");

          const result = await driver.create({
            scope,
            identity: identity(ctx),
            image: input.snapshot.nativeId,
            imageKind: "prepared",
            requireSnapshotIdentity: true,
            networkPolicy: input.request.networkPolicy,
            mounts: input.request.mounts,
            labels: input.request.labels,
            env: input.request.env,
            ttlMinutes:
              input.request.lifetimeSeconds === undefined
                ? undefined
                : nativeMinutes(input.request.lifetimeSeconds),
            signal: ctx.signal,
          });

          const acknowledged = result.acknowledgedSandbox ?? result.nativeSandbox;

          if (acknowledged) {
            await ctx.checkpoint(restoreToken(ctx.submissionId, acknowledged.id)).catch((error) => {
              if (error instanceof AdapterCheckpointError)
                error.outcome = restoreUnknown(result, input.request.mounts ?? [], ctx).outcome;
              throw error;
            });
          }

          if (result.status === "unknown")
            return restoreUnknown(result, input.request.mounts ?? [], ctx);

          if (result.status === "pending")
            return ctx.pending(restoreToken(ctx.submissionId, result.nativeSandbox?.id), {
              pollAfterMs: result.observeAfterMs,
            });
          const value = await createResult(result, ctx, referenceFor, true);

          return "id" in value ? { ...value, mounts: input.request.mounts } : value;
        },
        async observe(attempt: import("@beachside/adapter").RecoveryAttempt, ctx: ObserveContext) {
          if (!attempt.resource || attempt.resource.kind !== "snapshot")
            return ctx.unknown("Missing restore snapshot identity");

          const saved = RestoreToken.safeParse(attempt.token);

          const known =
            saved.success && saved.data.sandboxId
              ? {
                  id: saved.data.sandboxId,
                  labels: {
                    "beachside.operation": attempt.operationId,
                    "beachside.submission": attempt.submissionId,
                  },
                }
              : undefined;

          let value;

          try {
            value = await driver.observe({
              scope,
              submissionId: attempt.submissionId,
              operationId: attempt.operationId,
              expectedSnapshotId: attempt.resource.nativeId,
              sandboxId: known?.id,
            });
          } catch {
            value = null;
          }

          if (!value)
            return known
              ? restoreUnknown(
                  {
                    status: "unknown",
                    effect: "possible",
                    submissionId: attempt.submissionId,
                    reason: "Restore inspection unavailable; acknowledged compute retained",
                    acknowledgedSandbox: known,
                  },
                  attempt.mounts ?? [],
                  ctx,
                )
              : null;
          const mounts = attempt.mounts ?? [];
          const detail = value.nativeSandbox;

          if (known && detail && known.id !== detail.id)
            return restoreUnknown({ ...value, acknowledgedSandbox: known }, mounts, ctx);

          if (value.status === "unknown")
            return restoreUnknown(
              { ...value, acknowledgedSandbox: value.acknowledgedSandbox ?? known },
              mounts,
              ctx,
            );

          if (value.status === "pending")
            return ctx.pending(restoreToken(attempt.submissionId, detail?.id ?? known?.id), {
              pollAfterMs: value.observeAfterMs,
            });

          if (
            !detail ||
            detail.volumes?.length !== mounts.length ||
            !daytonaNetworkMatches(detail, config.networkPolicy, config.allowlist) ||
            detail.public !== false ||
            mounts.some(
              (mount) =>
                !detail.volumes?.some(
                  (actual) =>
                    actual.volumeId === mount.volume.nativeId &&
                    actual.mountPath === mount.path &&
                    actual.subpath === mount.subpath,
                ),
            )
          )
            return restoreUnknown(value, mounts, ctx);

          const restored = await observedCreate(
            value,
            ctx,
            attempt.submissionId,
            attempt.operationId,
            referenceFor,
          );

          return "id" in restored ? { ...restored, mounts: attempt.mounts } : restored;
        },
      };

      return {
        ...resourceState.fields,
        processes: {
          supports: {
            sustainedOutput: true,
            stdin: "bytes",
            status: true,
            execCapture: "bytes",
            binaryOutput: true,
            signals: ["SIGTERM", "SIGKILL"],
            terminal: true,
            reopen: true,
          },
          async start(input, ctx) {
            await inspection(input.sandbox.id, input.sandbox.reference, ctx);
            const execute = await driver.processTransport(native(input.sandbox.id), ctx.signal);

            return startDaytonaProcess(execute, input, ctx);
          },
          async reopen(input, ctx) {
            await inspection(input.sandbox.id, input.sandbox.reference, ctx);
            const execute = await driver.processTransport(native(input.sandbox.id), ctx.signal);

            return reopenDaytonaProcess(execute, input, ctx);
          },
        },
        defaultImage: config.environment,
        defaultNetworkPolicy: config.networkPolicy,
        snapshotRestore: createMutation,
        async snapshotInspect(
          ref: ResourceReference,
          ctx: import("@beachside/adapter").ReadContext,
        ) {
          const info = await resourceState.inspectSnapshot(ref, ctx);
          info.restore.networkPolicies = [...caps.networkPolicies];
          info.restore.mounts = mountedRestore(info);

          return info;
        },
        async snapshotList(
          page: Parameters<
            NonNullable<import("@beachside/adapter").AdapterSession["snapshotList"]>
          >[0],
          ctx: import("@beachside/adapter").ReadContext,
        ) {
          const result = await resourceState.fields.snapshotList!(page, ctx);

          for (const info of result.items) {
            info.restore.networkPolicies = [...caps.networkPolicies];
            info.restore.mounts = mountedRestore(info);
          }

          return result;
        },
        async resourceCapabilities(target, ctx) {
          if (target.sandbox?.reference)
            await inspection(target.sandbox.id, target.sandbox.reference, ctx);

          const fields = await resourceState.fields.resourceCapabilities!(
            {},
            { signal: new AbortController().signal, deadline: Date.now() + 30000 },
          );

          return {
            ...fields,
            restore: {
              status: "supported" as const,
              value: {
                networkPolicies: [...caps.networkPolicies],
                resources: false,
                mounts: true,
                independentLifecycle: true,
              },
            },
          };
        },
        scope: {
          authority: { kind: "organization", id: scope.accountId! },
          partition,
        },
        supports: {
          images: ["prepared", "oci"],
          network: caps.networkPolicies,
          exec: { commands: ["argv", "shell"], maxOutputBytes: caps.maxOutputBytes },
          fileWrite: { overwrite: true, noClobber: true },
          createEnv: true,
          // The sandbox holds a dtn_secret_ placeholder that Daytona's proxy swaps for the value in
          // HTTPS headers to the secret's hosts, decoding Basic auth to do it.
          secrets: {
            delivery: "placeholder",
            basicAuth: true,
            wildcardHosts: true,
            maxSecrets: 32,
          },
          // Rounded up to whole minutes; inspect reports the native expiry.
          lifetime: { minSeconds: 1, maxSeconds: Number.MAX_SAFE_INTEGER },
          // Auto-stop drops memory, and a preview request does not start a stopped sandbox.
          idle: {
            seconds: { minSeconds: 1, maxSeconds: 86_400 },
            wakeOnRequest: false,
            activity: ["inbound", "calls"],
            timer: "idle",
          },
        },
        imageBuild: {
          recovery: { version: 1, token: ImageToken },
          async prepare(input) {
            if (!driver.prepareImage(input.source.value))
              throw new AdapterError("UNSUPPORTED", "OCI image needs a fixed tag or digest");

            return input;
          },
          async submit(input, ctx) {
            let discoveryDeadline: number | undefined;

            const result = await driver.buildImage({
              submissionId: ctx.submissionId,
              image: input.source.value,
              signal: ctx.signal,
              onSubmit: () => {
                discoveryDeadline = Date.now() + 600_000;
              },
            });

            if (result.status === "rejected") return ctx.reject("UNAVAILABLE", result.reason);

            // A completed submit carries the native ID from this attempt's acknowledged POST.
            if (result.status === "completed")
              return { ...result.value, image: builtImage(result.value.preparedId, true) };

            const token: z.infer<typeof ImageToken> = {
              submissionId: ctx.submissionId,
              image: input.source.value,
            };

            if (result.snapshotId) {
              token.snapshotId = result.snapshotId;
              token.acknowledgedId = result.snapshotId;
            }

            if (discoveryDeadline !== undefined) token.discoveryDeadline = discoveryDeadline;

            return ctx.pending(token, { pollAfterMs: 500 });
          },
          async observe(attempt, ctx) {
            const token = ImageToken.safeParse(attempt.token);

            if (!token.success || token.data.submissionId !== attempt.submissionId) {
              let candidate: string | null = null;

              try {
                candidate = await driver.imageBuildCandidate(attempt.submissionId);
              } catch {
                // Unreadable evidence cannot certify build completion.
              }

              return ctx.unknown(
                candidate
                  ? `Daytona image build source evidence is unavailable; possible retained resource daytona:snapshot:${candidate}, ownership unknown, manual cleanup`
                  : "Daytona image build source evidence is unavailable; a retained snapshot may exist under the submission name",
              );
            }

            let result: Awaited<ReturnType<typeof driver.observeImageBuild>>;

            try {
              result = await driver.observeImageBuild(
                attempt.submissionId,
                token.data.image,
                token.data.snapshotId,
              );
            } catch {
              result = null;
            }

            if (!result)
              return token.data.discoveryDeadline !== undefined &&
                Date.now() < token.data.discoveryDeadline
                ? ctx.pending(token.data, { pollAfterMs: 500 })
                : ctx.unknown("Daytona image build discovery window unavailable or ended");

            if (result.status === "pending")
              return ctx.pending(
                { ...token.data, snapshotId: result.snapshotId },
                { pollAfterMs: 500 },
              );

            // Only an ID saved from this attempt's acknowledged POST proves who created it.
            return result.status === "completed"
              ? {
                  ...result.value,
                  image: builtImage(
                    result.value.preparedId,
                    token.data.acknowledgedId === result.value.preparedId,
                  ),
                }
              : ctx.unknown(result.reason);
          },
        },
        create: {
          recovery: { version: 1, token: CreateToken },
          async prepare(input) {
            if ("beachside.imageSnapshot" in (input.labels ?? {}))
              throw new AdapterError("INVALID_ARGUMENT", "Reserved Daytona snapshot label");

            const result = await driver.prepare({
              scope,
              image: input.image,
              networkPolicy: input.networkPolicy,
              region: input.region,
            });

            if (!result.supported || !result.effectiveImage)
              throw new AdapterError(
                "UNSUPPORTED",
                result.reason ?? "Daytona image is unsupported",
              );

            return {
              image: result.effectiveImage,
              imageKind: input.image.kind,
              networkPolicy: input.networkPolicy,
              labels: input.labels,
              mounts: input.mounts,
              env: input.env,
              secrets: input.secrets,
              ttlMinutes:
                input.lifetimeSeconds === undefined
                  ? undefined
                  : nativeMinutes(input.lifetimeSeconds),
              autoStopMinutes:
                input.idleSeconds === undefined ? undefined : nativeMinutes(input.idleSeconds),
            };
          },
          async submit(input, ctx) {
            const nativeResult = await driver.create({
              scope,
              identity: identity(ctx),
              image: input.image,
              imageKind: input.imageKind,
              networkPolicy: input.networkPolicy,
              labels: input.labels,
              mounts: input.mounts,
              env: input.env,
              secrets: input.secrets,
              ttlMinutes: input.ttlMinutes,
              autoStopMinutes: input.autoStopMinutes,
              signal: ctx.signal,
            });

            const result = await createResult(
              nativeResult,
              ctx,
              referenceFor,
              !!input.mounts?.length,
            );

            if (!("id" in result) || !input.mounts?.length) return result;

            const detail = nativeResult.nativeSandbox;

            if (
              !detail ||
              detail.state !== "started" ||
              input.mounts.some(
                (mount) =>
                  !detail.volumes?.some(
                    (actual) =>
                      actual.volumeId === mount.volume.nativeId &&
                      actual.mountPath === mount.path &&
                      actual.subpath === mount.subpath,
                  ),
              )
            )
              return ctx.unknown("Create-time mounts are not ready");

            return { ...result, mounts: input.mounts };
          },
          async observe(attempt, ctx) {
            const saved = CreateToken.safeParse(attempt.token);

            const result = await driver.observe({
              scope,
              submissionId: attempt.submissionId,
              operationId: attempt.operationId,
              sandboxId: saved.success ? saved.data.sandboxId : undefined,
            });

            const value = result
              ? await observedCreate(
                  result,
                  ctx,
                  attempt.submissionId,
                  attempt.operationId,
                  referenceFor,
                  saved.success ? saved.data.sandboxId : undefined,
                )
              : null;

            if (!value || !("id" in value) || !attempt.mounts?.length) return value;
            const detail = result?.nativeSandbox;

            if (
              !detail ||
              detail.state !== "started" ||
              attempt.mounts.some(
                (mount) =>
                  !detail.volumes?.some(
                    (actual) =>
                      actual.volumeId === mount.volume.nativeId &&
                      actual.mountPath === mount.path &&
                      actual.subpath === mount.subpath,
                  ),
              )
            )
              return ctx.unknown("Recovered create-time mounts are not ready");

            return { ...value, mounts: attempt.mounts };
          },
        },
        destroy: {
          recovery: { version: 1, token: DestroyToken },
          async prepare(box, ctx) {
            let nativeBox;

            try {
              nativeBox = await resourceState.box(box.id, ctx, box.reference);
            } catch (error) {
              if (error instanceof AdapterError) throw error;
              throw new AdapterError("UNAVAILABLE", "Daytona inspection failed before deletion");
            }

            if (nativeBox.volumes.length && box.storage !== "allow-unconfirmed")
              throw new AdapterError(
                "UNSUPPORTED",
                "Writable mount shutdown durability is unverified; select allow-unconfirmed for compute cleanup",
              );

            let retainedResources: string[] | undefined;

            try {
              retainedResources = await driver.destroyRetainedResources(native(box.id));
            } catch {
              throw new AdapterError("UNAVAILABLE", "Daytona inspection failed before deletion");
            }

            destroyToken(box.id, nativeBox.volumes, retainedResources);

            return box;
          },
          async submit(box, ctx) {
            let mounts: Awaited<ReturnType<typeof resourceState.box>>["volumes"];

            try {
              mounts = (
                await resourceState.box(
                  box.id,
                  {
                    signal: ctx.signal,
                    deadline: Date.now() + 30000,
                  },
                  box.reference,
                )
              ).volumes;
            } catch (error) {
              const code = error instanceof AdapterError ? error.code : "UNAVAILABLE";
              await ctx.checkpoint({ sandboxId: box.id, stage: "rejected", rejectionCode: code });

              return ctx.reject(code, "Daytona inspection failed before deletion");
            }

            if (mounts.length && box.storage !== "allow-unconfirmed") {
              await ctx.checkpoint({
                sandboxId: box.id,
                stage: "rejected",
                rejectionCode: "UNSUPPORTED",
              });

              return ctx.reject(
                "UNSUPPORTED",
                "Writable mount cleanup requires explicit allow-unconfirmed",
              );
            }

            let retainedResources: string[] | undefined;

            try {
              retainedResources = await driver.destroyRetainedResources(native(box.id));
            } catch {
              await ctx.checkpoint({
                sandboxId: box.id,
                stage: "rejected",
                rejectionCode: "UNAVAILABLE",
              });

              return ctx.reject("UNAVAILABLE", "Daytona inspection failed before deletion");
            }

            let token: z.infer<typeof DestroyToken>;

            try {
              token = destroyToken(box.id, mounts, retainedResources);
            } catch (error) {
              if (!(error instanceof AdapterError) || error.code !== "CAPACITY") throw error;
              await ctx.checkpoint({
                sandboxId: box.id,
                stage: "rejected",
                rejectionCode: "CAPACITY",
              });

              return ctx.reject("CAPACITY", error.message);
            }

            await ctx.checkpoint(token).catch((error) => {
              if (error instanceof AdapterCheckpointError) error.outcome = destroyOutcome(token);
              throw error;
            });

            if (ctx.signal.aborted) {
              token.stage = "rejected";
              token.rejectionCode = "UNAVAILABLE";
              await ctx.checkpoint(token).catch((error) => {
                if (error instanceof AdapterCheckpointError) error.outcome = destroyOutcome(token);
                throw error;
              });

              return ctx.reject("UNAVAILABLE", "Daytona deletion cancelled before dispatch");
            }

            if (box.reference)
              await resourceState.box(
                box.id,
                { signal: ctx.signal, deadline: Date.now() + 30000 },
                box.reference,
              );

            const result = await driver.destroy({
              sandbox: native(box.id),
              identity: identity(ctx),
              signal: ctx.signal,
              retainedResources,
            });

            if (result.status === "rejected") {
              token.stage = "rejected";
              token.rejectionCode = errorCodes[result.error.code];
              await ctx.checkpoint(token).catch((error) => {
                if (error instanceof AdapterCheckpointError) error.outcome = destroyOutcome(token);
                throw error;
              });

              return failure(result, ctx);
            }

            if (result.deletionAccepted || result.status === "completed") {
              token.deletionAccepted = true;
              token.stage = "accepted";
              await ctx.checkpoint(token).catch((error) => {
                if (error instanceof AdapterCheckpointError) error.outcome = destroyOutcome(token);
                throw error;
              });
            }

            const value = destroyValue(result);

            if (value)
              return {
                ...value,
                retainedResources: [
                  ...value.retainedResources,
                  ...mounts.map((mount) => retainedVolumeLabel(mount.volumeId)),
                ],
                mountDurability: token.mountDurability,
              };

            return ctx.pending(token, { pollAfterMs: 500 });
          },
          async observe(attempt, ctx) {
            const token = attempt.token ? DestroyToken.safeParse(attempt.token) : null;

            if (
              !attempt.sandbox ||
              (token && (!token.success || token.data.sandboxId !== attempt.sandbox.id))
            )
              return null;

            if (token?.success && token.data.stage === "rejected")
              return ctx.unknown(
                "Deletion cancelled before dispatch; continue to confirm no effect",
              );

            if (attempt.sandbox.reference) {
              try {
                await resourceState.box(attempt.sandbox.id, ctx, attempt.sandbox.reference);
              } catch (error) {
                if (!(error instanceof AdapterError) || error.code !== "NOT_FOUND") throw error;
              }
            }

            const result = await driver.observeDestroy(
              native(attempt.sandbox.id),
              attempt.submissionId,
              token?.success ? token.data.retainedResources : undefined,
              token?.success
                ? token.data.deletionAccepted ||
                    ["uncertain", "accepted"].includes(token.data.stage ?? "")
                : false,
            );

            if (!result)
              return ctx.unknown(
                "Daytona deletion is unconfirmed",
                token?.success ? destroyOutcome(token.data) : undefined,
              );

            if (result.status === "pending") {
              const recovery: z.infer<typeof DestroyToken> = {
                sandboxId: attempt.sandbox.id,
                stage: token?.success ? token.data.stage : undefined,
                mountDurability: token?.success ? token.data.mountDurability : undefined,
              };

              if (token?.success && token.data.retainedResources)
                recovery.retainedResources = token.data.retainedResources;

              if (token?.success && token.data.deletionAccepted) recovery.deletionAccepted = true;

              return ctx.pending(recovery, { pollAfterMs: result.observeAfterMs });
            }

            const completed = destroyValue(result);

            if (completed)
              return {
                ...completed,
                mountDurability: token?.success ? token.data.mountDurability : undefined,
                retainedResources: [
                  ...completed.retainedResources,
                  ...(token?.success
                    ? (token.data.mountDurability?.map((mount) =>
                        retainedVolumeLabel(mount.volume.nativeId),
                      ) ?? [])
                    : []),
                ],
              };

            return (
              completed ??
              ctx.unknown(
                result.status === "unknown" ? result.reason : "Daytona deletion is unconfirmed",
                token?.success ? destroyOutcome(token.data) : undefined,
              )
            );
          },
          async continue(attempt, ctx) {
            const token = DestroyToken.safeParse(attempt.token);

            if (
              token.success &&
              token.data.stage === "rejected" &&
              token.data.rejectionCode &&
              !token.data.deletionAccepted &&
              token.data.sandboxId === attempt.sandbox?.id
            )
              return ctx.reject(
                token.data.rejectionCode,
                "Daytona deletion was rejected before dispatch",
              );

            return ctx.unknown(
              "Daytona destroy cannot be replayed",
              token.success ? destroyOutcome(token.data) : undefined,
            );
          },
        },
        async suspensionCapabilities(target, ctx) {
          // Without a sandbox, report the configured preservation or the container default.
          let facts = factsFor(requiredPreserve ?? "filesystem");

          if (target.sandbox) {
            try {
              const source = await lifecycleSource(target.sandbox, ctx);
              facts = suspendable(source.facts);

              if (source.info.state !== "running")
                return {
                  status: "unavailable" as const,
                  reason: "Suspension requires running compute",
                };
            } catch (error) {
              return {
                status:
                  error instanceof AdapterError && error.code === "UNSUPPORTED"
                    ? ("unsupported" as const)
                    : error instanceof Error &&
                        [
                          "Native mount facts unavailable",
                          "Native sandbox class unavailable",
                          "Native auto-delete policy unavailable",
                        ].includes(error.message)
                      ? ("unknown" as const)
                      : ("unavailable" as const),
                reason:
                  error instanceof Error
                    ? error.message
                    : "Native lifecycle eligibility unavailable",
              };
            }
          }

          return { status: "supported" as const, value: { ...facts } };
        },
        async resumeCapabilities(target, ctx) {
          if (target.sandbox) {
            try {
              const { info } = await lifecycleSource(target.sandbox, ctx);

              if (!["stopped", "suspended"].includes(info.state))
                return {
                  status: "unavailable" as const,
                  reason: "Resume requires inactive compute",
                };
            } catch (error) {
              return {
                status:
                  error instanceof AdapterError && error.code === "UNSUPPORTED"
                    ? ("unsupported" as const)
                    : error instanceof Error &&
                        [
                          "Native mount facts unavailable",
                          "Native sandbox class unavailable",
                          "Native auto-delete policy unavailable",
                        ].includes(error.message)
                      ? ("unknown" as const)
                      : ("unavailable" as const),
                reason:
                  error instanceof Error
                    ? error.message
                    : "Native lifecycle eligibility unavailable",
              };
            }
          }

          return {
            status: "supported" as const,
            value: {
              sourceStates: ["stopped" as const, "suspended" as const],
              setsSessionTimeout: false,
            },
          };
        },
        suspend: {
          recovery: { version: 1, token: SuspendToken },
          async prepare(input, ctx) {
            LifecycleInput.parse(input);
            const source = await lifecycleSource(input.sandbox, ctx);
            const { info } = source;

            if (info.state === "destroyed")
              throw new AdapterError("NOT_FOUND", "Sandbox is destroyed");

            if (["stopped", "suspended"].includes(info.state))
              throw new AdapterError("CONFLICT", "Sandbox is already inactive");

            if (!(info.state === "running"))
              throw new AdapterError("UNAVAILABLE", "Sandbox is transitioning or unavailable");

            const facts = suspendable(source.facts);

            return ResolvedLifecycleInput.parse({
              ...input,
              intent: { action: "suspend", preserve: facts.preserve },
            });
          },
          async submit(input, ctx) {
            if (ctx.signal.aborted)
              return ctx.reject("UNAVAILABLE", "Lifecycle cancelled before dispatch");

            if (input.intent.action !== "suspend")
              return ctx.reject("INVALID_ARGUMENT", "Resolved suspension intent missing");
            const facts = factsFor(input.intent.preserve);

            try {
              // A Linux VM pause keeps memory; a stop would discard it.
              const response = await resourceState.transition(
                input.sandbox.id,
                facts.preserve === "filesystem+memory" ? "pause" : "stop",
                ctx.signal,
              );

              if ([400, 401, 403, 404, 422, 429].includes(response.status))
                return ctx.reject(
                  response.status === 404
                    ? "NOT_FOUND"
                    : [401, 403].includes(response.status)
                      ? "FORBIDDEN"
                      : response.status === 429
                        ? "RATE_LIMIT"
                        : "INVALID_ARGUMENT",
                  "Daytona lifecycle mutation rejected",
                );

              if (!response.ok) throw new AdapterError("UNAVAILABLE", "Lifecycle ACK unavailable");
            } catch {
              const box = input.sandbox;

              const observation = await inspection(box.id, box.reference, {
                signal: ctx.signal,
                deadline: Date.now() + 30000,
              }).catch(() => null);

              const acknowledged = false;

              return ctx.unknown(
                "Lifecycle acknowledgement unavailable; never replay",
                suspendOutcome(box.reference!, acknowledged, observation),
              );
            }

            try {
              await ctx.checkpoint({ acknowledged: true, ...facts });
            } catch {
              /* ACK remains known. */
            }

            const box = input.sandbox;

            const observation = await inspection(box.id, box.reference, {
              signal: ctx.signal,
              deadline: Date.now() + 30000,
            }).catch(() => null);

            const acknowledged = true;

            if (observation && suspendedAs(observation, facts)) {
              const completed = { reference: input.sandbox.reference, ...facts, observation };

              try {
                await ctx.checkpoint(
                  z.json().parse({
                    acknowledged: true,
                    ...facts,
                    completed: compactCompletion(completed),
                  }),
                );
              } catch {
                /* Completion remains known. */
              }

              return completed;
            }

            if (!observation)
              return ctx.unknown(
                "Lifecycle acknowledged; target observation unavailable",
                suspendOutcome(box.reference!, acknowledged, observation, facts),
              );

            if (lostMemory(observation, facts))
              return ctx.unknown(
                "Daytona VM stopped instead of pausing; memory preservation is unconfirmed",
                suspendOutcome(box.reference!, acknowledged, observation, facts),
              );

            return ctx.pending({ acknowledged: true, ...facts }, { pollAfterMs: 100 });
          },
          async observe(attempt, ctx) {
            if (!attempt.sandbox?.reference || attempt.lifecycle?.action !== "suspend")
              return ctx.unknown("Saved lifecycle identity or intent missing");
            const box = attempt.sandbox;
            assertResourceScope(box.reference!, { provider: "daytona", scope: resourceBinding });
            const token = SuspendToken.safeParse(attempt.token);

            if (token.success && token.data.completed)
              return {
                ...token.data.completed,
                reference: box.reference!,
                observation: { ...token.data.completed.observation, reference: box.reference! },
              };

            const observation = await inspection(box.id, box.reference, {
              signal: ctx.signal,
              deadline: Date.now() + 30000,
            }).catch(() => null);

            const acknowledged = token.success;

            if (!token.success || !observation)
              return ctx.unknown(
                "Lifecycle outcome incomplete; observation cannot establish attribution",
                suspendOutcome(
                  box.reference!,
                  acknowledged,
                  observation,
                  token.success ? factsFor(token.data.preserve) : undefined,
                ),
              );
            const facts = factsFor(token.data.preserve);

            if (lostMemory(observation, facts))
              return ctx.unknown(
                "Daytona VM stopped instead of pausing; memory preservation is unconfirmed",
                suspendOutcome(box.reference!, acknowledged, observation, facts),
              );

            if (suspendedAs(observation, facts))
              return ctx.pending(
                z.json().parse({
                  acknowledged: true,
                  ...facts,
                  completed: compactCompletion({
                    reference: box.reference!,
                    ...facts,
                    observation,
                  }),
                }),
                { pollAfterMs: 1 },
              );

            return ctx.pending({ acknowledged: true, ...facts }, { pollAfterMs: 100 });
          },
        },
        resume: {
          recovery: { version: 1, token: ResumeToken },
          async prepare(input, ctx) {
            LifecycleInput.parse(input);
            const { info } = await lifecycleSource(input.sandbox, ctx);

            if (info.state === "destroyed")
              throw new AdapterError("NOT_FOUND", "Sandbox is destroyed");

            if (info.state === "running")
              throw new AdapterError("CONFLICT", "Sandbox is already running");

            if (!["stopped", "suspended"].includes(info.state))
              throw new AdapterError("UNAVAILABLE", "Sandbox is transitioning or unavailable");

            return ResolvedLifecycleInput.parse({ ...input, intent: { action: "resume" } });
          },
          async submit(input, ctx) {
            if (ctx.signal.aborted)
              return ctx.reject("UNAVAILABLE", "Lifecycle cancelled before dispatch");
            let execution: "fresh" | "resumed";

            try {
              const before = await resourceState.box(
                input.sandbox.id,
                { signal: ctx.signal, deadline: Date.now() + 30000 },
                input.sandbox.reference,
              );

              // Only a paused Linux VM kept memory; stopped or archived compute starts fresh.
              execution =
                before.sandboxClass === "linux-vm" && before.state === "paused"
                  ? "resumed"
                  : "fresh";
            } catch {
              return ctx.reject(
                "UNAVAILABLE",
                "Native lifecycle state unavailable before dispatch",
              );
            }

            try {
              const response = await resourceState.transition(
                input.sandbox.id,
                "start",
                ctx.signal,
              );

              if ([400, 401, 403, 404, 422, 429].includes(response.status))
                return ctx.reject(
                  response.status === 404
                    ? "NOT_FOUND"
                    : [401, 403].includes(response.status)
                      ? "FORBIDDEN"
                      : response.status === 429
                        ? "RATE_LIMIT"
                        : "INVALID_ARGUMENT",
                  "Daytona lifecycle mutation rejected",
                );

              if (!response.ok) throw new AdapterError("UNAVAILABLE", "Lifecycle ACK unavailable");
            } catch {
              const box = input.sandbox;

              const observation = await inspection(box.id, box.reference, {
                signal: ctx.signal,
                deadline: Date.now() + 30000,
              }).catch(() => null);

              const acknowledged = false;

              return ctx.unknown("Lifecycle acknowledgement unavailable; never replay", {
                kind: "sandbox_resume" as const,
                status: acknowledged ? ("partial" as const) : ("unknown" as const),
                reference: box.reference!,
                acknowledged,
                observation,
              });
            }

            try {
              await ctx.checkpoint({ acknowledged: true, execution });
            } catch {
              /* ACK remains known. */
            }

            const box = input.sandbox;

            const observation = await inspection(box.id, box.reference, {
              signal: ctx.signal,
              deadline: Date.now() + 30000,
            }).catch(() => null);

            if (observation && observation.state === "running") {
              const completed = {
                reference: input.sandbox.reference,
                execution,
                executionIdentity: unknownSandboxFacts().execution,
                connections: "dropped" as const,
                observation,
              };

              try {
                await ctx.checkpoint(
                  z.json().parse({
                    acknowledged: true,
                    execution,
                    completed: compactCompletion(completed),
                  }),
                );
              } catch {
                /* Completion remains known. */
              }

              return completed;
            }

            const acknowledged = true;

            if (!observation)
              return ctx.unknown("Lifecycle acknowledged; target observation unavailable", {
                kind: "sandbox_resume" as const,
                status: acknowledged ? ("partial" as const) : ("unknown" as const),
                reference: box.reference!,
                acknowledged,
                observation,
              });

            return ctx.pending({ acknowledged: true, execution }, { pollAfterMs: 100 });
          },
          async observe(attempt, ctx) {
            if (!attempt.sandbox?.reference || attempt.lifecycle?.action !== "resume")
              return ctx.unknown("Saved lifecycle identity or intent missing");
            const box = attempt.sandbox;
            assertResourceScope(box.reference!, { provider: "daytona", scope: resourceBinding });
            const token = ResumeToken.safeParse(attempt.token);

            if (token.success && token.data.completed)
              return {
                ...token.data.completed,
                reference: box.reference!,
                observation: { ...token.data.completed.observation, reference: box.reference! },
              };

            const observation = await inspection(box.id, box.reference, {
              signal: ctx.signal,
              deadline: Date.now() + 30000,
            }).catch(() => null);

            const acknowledged = token.success;

            if (!acknowledged || !observation)
              return ctx.unknown(
                "Lifecycle outcome incomplete; observation cannot establish attribution",
                {
                  kind: "sandbox_resume" as const,
                  status: acknowledged ? ("partial" as const) : ("unknown" as const),
                  reference: box.reference!,
                  acknowledged,
                  observation,
                },
              );
            const input = { sandbox: { id: box.id, reference: box.reference! } };
            const execution = token.data!.execution ?? "fresh";

            if (observation.state === "running")
              return ctx.pending(
                z.json().parse({
                  acknowledged: true,
                  execution,
                  completed: compactCompletion({
                    reference: input.sandbox.reference,
                    execution,
                    executionIdentity: unknownSandboxFacts().execution,
                    connections: "dropped" as const,
                    observation,
                  }),
                }),
                { pollAfterMs: 1 },
              );

            return ctx.pending({ acknowledged: true, execution }, { pollAfterMs: 100 });
          },
        },
        async renewCapabilities(target, ctx) {
          if (
            target.sandbox &&
            (await inspection(target.sandbox.id, target.sandbox.reference, ctx)).state !== "running"
          )
            return { status: "unavailable" as const, reason: "Renewal requires running compute" };

          return {
            status: "supported" as const,
            value: {
              minSeconds: 60,
              stepSeconds: 60,
              scope: "sandbox" as const,
            },
          };
        },
        renew: {
          recovery: { version: 1, token: RenewToken },
          async prepare(input, ctx) {
            assertResourceScope(input.sandbox.reference, {
              provider: "daytona",
              scope: resourceBinding,
            });

            const requested = RenewRequest.parse({
              forSeconds: input.forSeconds ?? config.ttlMinutes * 60,
            }).forSeconds;

            const forSeconds = Math.ceil(requested / 60) * 60;

            if (!Number.isSafeInteger(forSeconds))
              throw new AdapterError("INVALID_ARGUMENT", "Renewal window is too large");
            const info = await inspection(input.sandbox.id, input.sandbox.reference, ctx);

            if (info.state !== "running")
              throw new AdapterError("UNAVAILABLE", "Renewal requires running compute");

            return ResolvedRenewInput.parse({ ...input, forSeconds });
          },
          async submit(input, ctx) {
            if (ctx.signal.aborted)
              return ctx.reject("UNAVAILABLE", "Renewal cancelled before dispatch");

            try {
              const response = await resourceState.renew(
                input.sandbox.id,
                input.forSeconds,
                ctx.signal,
              );

              if ([400, 401, 403, 404, 409, 422, 429].includes(response.status))
                return ctx.reject(
                  response.status === 404
                    ? "NOT_FOUND"
                    : [401, 403].includes(response.status)
                      ? "FORBIDDEN"
                      : response.status === 409
                        ? "CONFLICT"
                        : response.status === 429
                          ? "RATE_LIMIT"
                          : "INVALID_ARGUMENT",
                  "Daytona renewal rejected",
                );

              if (!response.ok)
                throw new AdapterError("UNAVAILABLE", "Daytona renewal acknowledgement was lost");
            } catch {
              return ctx.unknown(
                "Daytona renewal acknowledgement was lost; never replay this reset",
                {
                  kind: "sandbox_renew",
                  status: "unknown",
                  reference: input.sandbox.reference,
                  requested: { forSeconds: input.forSeconds },
                  observation: await inspection(input.sandbox.id, input.sandbox.reference, {
                    signal: ctx.signal,
                    deadline: Date.now() + 30000,
                  }).catch(() => null),
                },
              );
            }

            // One effect is complete. A failed compatibility save cannot erase its ACK.
            try {
              await ctx.checkpoint({ acknowledged: true });
            } catch {
              /* Return the confirmed result below. */
            }

            const observation = await inspection(input.sandbox.id, input.sandbox.reference, {
              signal: ctx.signal,
              deadline: Date.now() + 30000,
            }).catch(() => null);

            return {
              reference: input.sandbox.reference,
              requested: { forSeconds: input.forSeconds },
              acknowledged: true as const,
              observation,
            };
          },
          async observe(attempt, ctx) {
            if (!attempt.sandbox?.reference || !attempt.renewal)
              return ctx.unknown("Saved renewal intent or identity is missing");
            assertResourceScope(attempt.sandbox.reference, {
              provider: "daytona",
              scope: resourceBinding,
            });
            const acknowledged = RenewToken.safeParse(attempt.token).success;

            const observation = await inspection(
              attempt.sandbox.id,
              attempt.sandbox.reference,
              ctx,
            ).catch(() => null);

            if (!acknowledged)
              return ctx.unknown(
                "A current deadline cannot prove renewal acknowledgement; never replay",
                {
                  kind: "sandbox_renew",
                  status: "unknown",
                  reference: attempt.sandbox.reference,
                  requested: attempt.renewal,
                  observation,
                },
              );

            return {
              reference: attempt.sandbox.reference,
              requested: attempt.renewal,
              acknowledged: true as const,
              observation,
            };
          },
        },
        async reopen(reference, ctx) {
          assertResourceScope(reference, {
            provider: "daytona",
            scope: { authority: { kind: "organization", id: scope.accountId! }, partition },
          });

          return inspection(reference.nativeId, reference, ctx);
        },
        async inspect(box, ctx) {
          return { id: box.id, ...(await inspection(box.id, box.reference, ctx)) };
        },
        async inventory(input) {
          const page = await driver.inventory({ scope, cursor: input.cursor, limit: input.limit });

          return {
            items: page.items.map((item) => ({ id: item.ref.nativeId, state: item.state })),
            nextCursor: page.nextCursor,
          };
        },
        async sandboxList(input) {
          const page = await driver.listing({ scope, cursor: input.cursor, limit: input.limit });

          return {
            // Only sandboxes carrying verified Beachside submission labels are listed.
            coverage: "managed" as const,
            items: page.items.map((item) => ({
              id: item.observation.ref.nativeId,
              state: states.get(item.nativeState) ?? "unknown",
              reference: item.creation
                ? sandboxReference(
                    "daytona",
                    resourceBinding,
                    item.observation.ref.nativeId,
                    item.creation,
                  )
                : null,
              labels: listedLabels(item.labels, (key) => MARKER_LABELS.has(key)),
              createdAt: listedTime(item.createdAt),
            })),
            nextCursor: page.nextCursor,
          };
        },
        exec: {
          finiteStdin: "bytes",
          recovery: { version: 1, token: ExecToken },
          async prepare(input, ctx) {
            if (input.sandbox.reference)
              await inspection(input.sandbox.id, input.sandbox.reference, ctx);

            return input;
          },
          async submit(input, ctx) {
            if (input.sandbox.reference)
              await inspection(input.sandbox.id, input.sandbox.reference, {
                signal: ctx.signal,
                deadline: Date.now() + 30000,
              });
            let receiptDeadline: number | undefined;

            const result = await driver.exec({
              sandbox: native(input.sandbox.id),
              identity: identity(ctx),
              command: input.command,
              cwd: input.cwd,
              env: input.env,
              stdin: input.stdin,
              deadlineSeconds: input.deadlineSeconds,
              maxOutputBytes: input.maxOutputBytes,
              signal: ctx.signal,
              onSubmit() {
                receiptDeadline = Date.now() + (input.deadlineSeconds + 10) * 1000;
              },
            });

            const value = executionValue(result);

            if (value) return value;

            if (result.status === "rejected") return failure(result, ctx);

            const token: z.infer<typeof ExecToken> = {
              submissionId: ctx.submissionId,
              maxOutputBytes: input.maxOutputBytes,
            };

            if (receiptDeadline !== undefined) token.receiptDeadline = receiptDeadline;

            return ctx.pending(token, { pollAfterMs: 500 });
          },
          async observe(attempt, ctx) {
            const token = attempt.token ? ExecToken.safeParse(attempt.token) : null;

            if (
              !attempt.sandbox ||
              (token && (!token.success || token.data.submissionId !== attempt.submissionId))
            )
              return null;

            if (attempt.sandbox.reference)
              await inspection(attempt.sandbox.id, attempt.sandbox.reference, ctx);

            const result = await driver.observeExec({
              sandbox: native(attempt.sandbox.id),
              submissionId: attempt.submissionId,
              maxOutputBytes: token?.success ? token.data.maxOutputBytes : undefined,
            });

            if (!result) return null;

            if (
              result.status === "pending" &&
              token?.success &&
              token.data.receiptDeadline &&
              Date.now() < token.data.receiptDeadline
            )
              return ctx.pending(token.data, { pollAfterMs: result.observeAfterMs });

            const value = executionValue(result);

            return value ?? ctx.unknown("Daytona execution receipt is incomplete");
          },
        },
        async preview(input, ctx) {
          if (!PreviewPort.safeParse(input.port).success)
            throw new AdapterError(
              "INVALID_ARGUMENT",
              "Preview port must be an integer from 1 through 65535",
            );

          if (!input.sandbox.reference)
            throw new AdapterError(
              "UNSUPPORTED",
              "Daytona preview requires a verified sandbox reference; inspect and reopen using its reference first",
            );
          const info = await inspection(input.sandbox.id, input.sandbox.reference, ctx);

          if (info.state === "destroyed")
            throw new AdapterError(
              "NOT_FOUND",
              "Daytona sandbox is destroyed; preview access is unavailable",
            );

          if (info.state !== "running")
            throw new AdapterError(
              "UNAVAILABLE",
              "Daytona preview requires running compute; resume explicitly before requesting access",
            );

          const publicAccess = config.preview.access === "public";

          // A public preview is a signed, port-scoped URL; the sandbox itself stays private.
          const endpoint = publicAccess
            ? `signed-preview-url?expiresInSeconds=${config.preview.expiresInSeconds}`
            : "preview-url";

          const requestedAt = Date.now();

          try {
            const response = await (fetchImpl ?? fetch)(
              `${config.apiUrl}/sandbox/${encodeURIComponent(input.sandbox.id)}/ports/${input.port}/${endpoint}`,
              {
                headers: { Authorization: `Bearer ${credentials.apiKey}` },
                signal: ctx.signal,
                redirect: "error",
              },
            );

            if (!response.ok) {
              void response.body?.cancel().catch(() => undefined);
              throw new AdapterError(
                response.status === 404
                  ? "NOT_FOUND"
                  : [401, 403].includes(response.status)
                    ? "FORBIDDEN"
                    : "UNAVAILABLE",
                "Daytona preview access request failed",
              );
            }

            // Native preview data includes credentials: bound parsing and never include its body in errors.
            const bytes = await boundedBytes(response, 32768, ctx.signal);

            const native = z
              .object({
                sandboxId: z.string(),
                url: z.string(),
                token: z.string().min(1).max(8192),
              })
              .parse(JSON.parse(new TextDecoder().decode(bytes)));

            if (native.sandboxId !== input.sandbox.id)
              throw new AdapterError("CONFLICT", "Daytona preview response identity differs");

            if (publicAccess)
              return PreviewResult.parse({
                access: "public",
                url: native.url,
                // Measured from before the request, so the reported time is never late.
                expiresAt: new Date(
                  requestedAt + config.preview.expiresInSeconds * 1000,
                ).toISOString(),
              });

            return PreviewResult.parse({
              access: "protected",
              url: native.url,
              headers: { "x-daytona-preview-token": native.token },
            });
          } catch (error) {
            if (error instanceof AdapterError) throw error;
            throw new AdapterError("UNAVAILABLE", "Daytona preview access response is unavailable");
          }
        },
        ssh: {
          supports: {
            auth: "none",
            publicKey: "unused",
            scope: "sandbox",
            hostKeys: false,
            expires: true,
            proxy: "none",
          },
          async target(input, ctx) {
            if (!input.sandbox.reference)
              throw new AdapterError(
                "UNSUPPORTED",
                "Daytona SSH requires a verified sandbox reference; inspect and reopen using its reference first",
              );
            const info = await inspection(input.sandbox.id, input.sandbox.reference, ctx);

            if (info.state === "destroyed")
              throw new AdapterError(
                "NOT_FOUND",
                "Daytona sandbox is destroyed; SSH is unavailable",
              );

            if (info.state !== "running")
              throw new AdapterError(
                "UNAVAILABLE",
                "Daytona SSH requires running compute; resume explicitly before requesting access",
              );

            const minutes = config.ssh.expiresInMinutes;
            const requestedAt = Date.now();

            try {
              const response = await (fetchImpl ?? fetch)(
                `${config.apiUrl}/sandbox/${encodeURIComponent(input.sandbox.id)}/ssh-access?expiresInMinutes=${minutes}`,
                {
                  method: "POST",
                  headers: { Authorization: `Bearer ${credentials.apiKey}` },
                  signal: ctx.signal,
                  redirect: "error",
                },
              );

              if (!response.ok) {
                void response.body?.cancel().catch(() => undefined);
                throw new AdapterError(
                  response.status === 404
                    ? "NOT_FOUND"
                    : [401, 403].includes(response.status)
                      ? "FORBIDDEN"
                      : "UNAVAILABLE",
                  "Daytona SSH access request failed",
                );
              }

              // The answer holds the token: bound it and never put its body in errors.
              const bytes = await boundedBytes(response, 32768, ctx.signal);

              const native = z
                .object({
                  sandboxId: z.string(),
                  token: z
                    .string()
                    .min(1)
                    .max(1024)
                    .regex(/^[A-Za-z0-9_-]+$/),
                  sshCommand: z.string().max(4096),
                  expiresAt: z.string().optional(),
                })
                .parse(JSON.parse(new TextDecoder().decode(bytes)));

              if (native.sandboxId !== input.sandbox.id)
                throw new AdapterError("CONFLICT", "Daytona SSH response identity differs");

              // `ssh [-p PORT] TOKEN@HOST`: the gateway, which self-hosted Daytona can move.
              const command =
                /^ssh(?:\s+-p\s+(\d{1,5}))?\s+([A-Za-z0-9_-]+)@([A-Za-z0-9.-]+)\s*$/.exec(
                  native.sshCommand.trim(),
                );

              if (!command || command[2] !== native.token)
                throw new AdapterError("UNAVAILABLE", "Daytona SSH command is not recognised");

              const expires = Date.parse(native.expiresAt ?? "");
              const ceiling = requestedAt + minutes * 60_000;

              return {
                host: command[3]!,
                port: command[1] ? Number(command[1]) : 22,
                username: native.token,
                auth: { method: "none" as const },
                // Never report a time later than the one requested, measured from before the call.
                expiresAt: new Date(
                  Number.isFinite(expires) ? Math.min(expires, ceiling) : ceiling,
                ).toISOString(),
              };
            } catch (error) {
              if (error instanceof AdapterError) throw error;
              throw new AdapterError("UNAVAILABLE", "Daytona SSH access response is unavailable");
            }
          },
        },
        files: {
          maxBytes: 16_777_216,
          async list(input, ctx) {
            return directoryEntries(
              await driver.filesystem(
                native(input.sandbox.id),
                { op: "list", path: input.path },
                ctx.signal,
              ),
            );
          },
          async readDirectory(input, ctx) {
            return {
              entries: directoryEntries(
                await driver.filesystem(
                  native(input.sandbox.id),
                  { op: "list", path: input.path },
                  ctx.signal,
                ),
              ),
              completeness: "complete" as const,
              observedAt: new Date().toISOString(),
            };
          },
          async stat(input, ctx) {
            return GuestStat.parse(
              await driver.filesystem(
                native(input.sandbox.id),
                { op: "stat", path: input.path, follow: input.followSymlinks },
                ctx.signal,
              ),
            );
          },
          async exists(input, ctx) {
            return z
              .boolean()
              .parse(
                await driver.filesystem(
                  native(input.sandbox.id),
                  { op: "exists", path: input.path },
                  ctx.signal,
                ),
              );
          },
          makeDirectory: {
            async submit(input, ctx) {
              try {
                await driver.filesystem(
                  native(input.sandbox.id),
                  { op: "mkdir", path: input.path, recursive: input.recursive },
                  ctx.signal,
                );

                return { acknowledged: true as const };
              } catch (error) {
                if (
                  error instanceof AdapterError &&
                  !(error instanceof AdapterFilesystemError) &&
                  error.code !== "UNAVAILABLE"
                )
                  return ctx.reject(error.code, error.message);

                return ctx.unknown("Daytona mkdir outcome unknown; do not replay");
              }
            },
          },
          remove: {
            async submit(input, ctx) {
              try {
                await driver.filesystem(
                  native(input.sandbox.id),
                  { op: "remove", path: input.path, recursive: input.recursive },
                  ctx.signal,
                );

                return { acknowledged: true as const };
              } catch (error) {
                if (
                  error instanceof AdapterError &&
                  !(error instanceof AdapterFilesystemError) &&
                  error.code !== "UNAVAILABLE"
                )
                  return ctx.reject(error.code, error.message);

                return ctx.unknown("Daytona remove outcome unknown; do not replay");
              }
            },
          },
          async readStream(input, ctx) {
            return driver.readFileStream({
              sandbox: native(input.sandbox.id),
              path: input.path,
              signal: ctx.signal,
            });
          },
          async writeStream(input, ctx) {
            return driver.writeFileStream({
              ...input,
              retain: ctx.retain,
              sandbox: native(input.sandbox.id),
              signal: ctx.signal,
            });
          },
          async copy(input, ctx) {
            const stagingDirectory = `${input.destination.slice(0, input.destination.lastIndexOf("/") + 1)}.beachside-copy-${crypto.randomUUID()}`;
            ctx.retain?.({ temporaryPaths: [stagingDirectory] });

            try {
              await driver.filesystem(
                native(input.sandbox.id),
                {
                  op: "copy",
                  stagingDirectory,
                  source: input.source,
                  destination: input.destination,
                  overwrite: input.overwrite,
                },
                ctx.signal,
              );

              ctx.retain?.({ temporaryPaths: [] });

              return { acknowledged: true as const };
            } catch (error) {
              if (error instanceof AdapterFilesystemError) throw error;

              if (error instanceof AdapterError && error.code !== "UNAVAILABLE") {
                ctx.retain?.({ temporaryPaths: [] });
                throw error;
              }

              throw new AdapterFilesystemError(
                "UNAVAILABLE",
                "Daytona copy outcome unknown; do not replay",
                {
                  effect: "possible",
                  source: input.source,
                  destination: input.destination,
                  temporaryPaths: [stagingDirectory],
                },
              );
            }
          },
          async move(input, ctx) {
            try {
              await driver.filesystem(
                native(input.sandbox.id),
                {
                  op: "move",
                  source: input.source,
                  destination: input.destination,
                  overwrite: input.overwrite,
                },
                ctx.signal,
              );

              return { acknowledged: true as const };
            } catch (error) {
              if (error instanceof AdapterError && error.code !== "UNAVAILABLE") throw error;
              throw new AdapterFilesystemError(
                "UNAVAILABLE",
                "Daytona move outcome unknown; do not replay",
                { effect: "possible", source: input.source, destination: input.destination },
              );
            }
          },
          async read(input, ctx) {
            if (input.sandbox.reference)
              await inspection(input.sandbox.id, input.sandbox.reference, {
                signal: ctx.signal,
                deadline: Date.now() + 30000,
              });

            ctx.signal.throwIfAborted();

            return driver.readFile({
              sandbox: native(input.sandbox.id),
              path: input.path,
              maxBytes: input.maxBytes,
              signal: ctx.signal,
            });
          },
          write: {
            recovery: { version: 1, token: WriteToken },
            async prepare(input, ctx) {
              if (input.sandbox.reference)
                await inspection(input.sandbox.id, input.sandbox.reference, ctx);

              return input;
            },
            async submit(input, ctx) {
              if (input.sandbox.reference)
                await inspection(input.sandbox.id, input.sandbox.reference, {
                  signal: ctx.signal,
                  deadline: Date.now() + 30000,
                });

              if (input.bytes.byteLength > 1_048_576) {
                try {
                  return await driver.writeFileStream({
                    sandbox: native(input.sandbox.id),
                    path: input.path,
                    bytes: (async function* () {
                      yield input.bytes;
                    })(),
                    overwrite: input.overwrite,
                    signal: ctx.signal,
                  });
                } catch (error) {
                  if (
                    error instanceof AdapterError &&
                    !(error instanceof AdapterFilesystemError) &&
                    error.code !== "UNAVAILABLE"
                  )
                    return ctx.reject(error.code, error.message);
                  throw error;
                }
              }

              const result = await driver.writeFile({
                sandbox: native(input.sandbox.id),
                identity: identity(ctx),
                path: input.path,
                bytes: input.bytes,
                overwrite: input.overwrite,
                signal: ctx.signal,
              });

              const value = fileWriteValue(result);

              if (value) return value;

              if (result.status === "rejected") return failure(result, ctx);

              const digest = Buffer.from(
                await crypto.subtle.digest("SHA-256", new Uint8Array(input.bytes)),
              ).toString("hex");

              return ctx.pending({ submissionId: ctx.submissionId, digest }, { pollAfterMs: 500 });
            },
            async observe(attempt, ctx) {
              const token = attempt.token ? WriteToken.safeParse(attempt.token) : null;

              if (
                !attempt.sandbox ||
                (token && (!token.success || token.data.submissionId !== attempt.submissionId))
              )
                return null;

              if (attempt.sandbox.reference)
                await inspection(attempt.sandbox.id, attempt.sandbox.reference, ctx);

              const result = await driver.observeWrite({
                sandbox: native(attempt.sandbox.id),
                submissionId: attempt.submissionId,
                digest: token?.success ? token.data.digest : undefined,
              });

              if (!result) return null;
              const value = fileWriteValue(result);

              return value ?? ctx.unknown("Daytona write receipt is incomplete");
            },
          },
        },
      };
    },
  });
}

export const daytonaAdapter = createDaytonaAdapter();
