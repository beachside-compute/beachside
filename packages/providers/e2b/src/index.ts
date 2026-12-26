import { e2bEgress, e2bEgressMatches, e2bNetworkPolicies } from "./network";
import {
  ALLOW_NETWORK_POLICY,
  AllowNetworkSetting,
  allowlistConfig,
  throwAllowlistError,
} from "@beachside/adapter";
import { z } from "zod";
import { e2bState } from "./state-native";
import { e2bImages } from "./images-native";
import {
  SandboxInfoSchema,
  LifecycleInput,
  ResolvedLifecycleInput,
  SuspendResult,
  ResumeResult,
  RenewRequest,
  PreviewPort,
  ResolvedRenewInput,
  sandboxReference,
  listedLabels,
  listedTime,
  assertSandboxReference,
  assertResourceScope,
  defaultLifetime,
  unknownSandboxFacts,
  ResourceMinimums,
  Preserve,
  PreserveSchema,
  type Fact,
  type SandboxResources,
  nativeDeadline,
  type SandboxInfo,
  type SandboxReference,
  envWithSecretPlaceholders,
  secretHeaderValue,
  type SecretBinding,
  type SecretSupport,
} from "@beachside/adapter";
import { createHash } from "node:crypto";
import { ProcessReference } from "./process-native";
import {
  MountDurability as importMountDurability,
  AdapterError,
  AdapterFilesystemError,
  AdapterCheckpointError,
  ResourceReference,
  type OperationOutcome,
  defineAdapter,
  type ExecValue,
  type Json,
} from "@beachside/adapter";
import { MAX_EXEC_STDIN_BYTES } from "@beachside/adapter/portable";
import {
  E2BCreateRejected,
  E2BLifecycleRejected,
  E2BRenewRejected,
  E2BDirectoryRejected,
  createSdkTransport,
  E2B_ENDPOINT,
  MAX_BYTES,
  shellQuote,
  type E2BRecord,
  type E2BTemplateSize,
  type E2BTransport,
} from "./transport";

import {
  classifyWriteFailure,
  E2BWriteFailure,
  WriteFailure,
  writeFailureReason,
} from "./write-failure";

const CreateToken = z.strictObject({
  allowPublicTraffic: z.boolean(),
  /** Canonical egress allowlist sent at create, checked again on recovery. */
  allowlist: z.string().min(1).max(32_768).optional(),
  sandboxId: z.string().min(1).max(512).optional(),
});

const CreateRecoveryToken: z.ZodType<Json> = CreateToken;

/** E2B's longest plan limit (Pro, 24 hours); E2B enforces lower plan limits itself. */
const MAX_LIFETIME_SECONDS = 86_400;

const Configuration = z
  .strictObject({
    teamId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    templateId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?(?::default)?$/)
      .default("base"),
    /**
     * `blocked`, `internet`, or `{ allow: [...] }`: outbound HTTP(S) only to those hosts (Host
     * header or TLS SNI, `*.` wildcards) plus any listed IPv4 ranges.
     */
    network: z.union([z.enum(["blocked", "internet"]), AllowNetworkSetting]).optional(),
    networkPolicy: z.enum(["blocked", "internet"]).optional(),
    /**
     * Minimum size. E2B fixes a size when it builds a template, so OCI images are built with it
     * and a prepared template must already meet it.
     */
    resources: ResourceMinimums.optional(),
    /** @deprecated Use `lifecycle: { lifetimeSeconds }`. */
    timeoutSeconds: z.number().int().min(60).max(MAX_LIFETIME_SECONDS).optional(),
    preview: z
      .strictObject({ access: z.enum(["protected", "public"]).default("public") })
      .default({ access: "public" }),
    /** What `snapshot()` keeps: filesystem and memory (default) or filesystem only. */
    snapshots: z.strictObject({ preserve: PreserveSchema }).optional(),
    lifecycle: z
      .strictObject({
        /** Wall-clock lifetime; values under a minute run for E2B's minimum of 60 seconds. */
        lifetimeSeconds: z.number().int().positive().safe().max(MAX_LIFETIME_SECONDS).optional(),
        /** What `suspend()` keeps: filesystem and memory (default) or filesystem only. */
        suspension: z.strictObject({ preserve: PreserveSchema }).optional(),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.lifecycle?.lifetimeSeconds !== undefined && value.timeoutSeconds !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["lifecycle", "lifetimeSeconds"],
        message: "Supply lifecycle.lifetimeSeconds or the deprecated timeoutSeconds, not both",
      });

    if (value.network !== undefined && value.networkPolicy !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["network"],
        message: "Supply network or the deprecated networkPolicy, not both",
      });
  })
  .transform(({ network, timeoutSeconds, ...value }) => ({
    ...value,
    ...allowlistConfig("E2B", network),
    networkPolicy: AllowNetworkSetting.safeParse(network).success
      ? ALLOW_NETWORK_POLICY
      : (z.enum(["blocked", "internet"]).optional().parse(network) ??
        value.networkPolicy ??
        "internet"),
    lifetimeSeconds: nativeLifetime(
      value.lifecycle?.lifetimeSeconds ?? timeoutSeconds ?? defaultLifetime(MAX_LIFETIME_SECONDS),
    ),
  }));

/** E2B's shortest sandbox timeout is one minute; shorter lifetimes round up to it. */
function nativeLifetime(seconds: number): number {
  return Math.max(60, seconds);
}

const CompactObservation = SandboxInfoSchema.omit({ reference: true });

/** Native build size: 1 or an even number of vCPUs and at least 128 even MiB, rounded up. */
function templateBuildSize(minimums: ResourceMinimums | undefined) {
  if (!minimums) return undefined;
  const size: E2BTemplateSize = {};

  if (minimums.vcpus !== undefined)
    size.cpuCount = minimums.vcpus <= 1 ? 1 : Math.ceil(minimums.vcpus / 2) * 2;

  if (minimums.memoryMiB !== undefined)
    size.memoryMB = Math.max(128, Math.ceil(minimums.memoryMiB / 2) * 2);

  return size;
}

function recordSize(record: E2BRecord): Fact<SandboxResources> {
  const { cpuCount, memoryMB } = record;

  return cpuCount !== undefined &&
    Number.isSafeInteger(cpuCount) &&
    cpuCount > 0 &&
    memoryMB !== undefined &&
    Number.isSafeInteger(memoryMB) &&
    memoryMB > 0
    ? { status: "known", value: { vcpus: cpuCount, memoryMiB: memoryMB } }
    : { status: "unknown", reason: "E2B did not report the sandbox size" };
}

const SuspendToken = z.strictObject({
  acknowledged: z.literal(true),
  preserve: PreserveSchema,
  processes: z.enum(["preserved", "terminated"]),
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
  completed: ResumeResult.omit({ reference: true })
    .extend({ observation: CompactObservation })
    .optional(),
});

const RenewToken = z.strictObject({ acknowledged: z.literal(true) });

function suspendOutcome(
  reference: SandboxReference,
  acknowledged: boolean,
  observation: SandboxInfo | null,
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
    preserve: "filesystem+memory",
    processes: "preserved",
    connections: "dropped",
    observation,
  };
}

const Credentials = z.strictObject({ apiKey: z.string().min(1) });

const ExecToken = z.strictObject({
  maxOutputBytes: z.number().int().min(0).max(MAX_BYTES),
});

const WriteToken = z.strictObject({
  path: z.string().max(4096),
  staged: z.string().max(4096).optional(),
  bytesWritten: z.number().int().min(0).max(MAX_BYTES),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  failure: WriteFailure.optional(),
});

type WriteTokenData = z.infer<typeof WriteToken>;

const DestroyToken = z.strictObject({
  stage: z.enum(["uncertain", "accepted", "rejected"]),
  sandboxId: z.string().min(1).max(512).optional(),
  rejectionCode: z.enum(["UNAVAILABLE", "CAPACITY"]).optional(),
  retainedTemplateId: z.string().max(128).optional(),
  retainedVolumeNames: z.array(z.string().min(1).max(128)).max(32).optional(),
  mountDurability: z.array(importMountDurability).max(32).optional(),
  /** The `beachside_secrets` metadata key of the sandbox's brokered secrets. */
  secretsKey: z.string().min(1).max(128).optional(),
});

function destroyToken(record: E2BRecord, sandboxId: string): z.infer<typeof DestroyToken> {
  const token: z.infer<typeof DestroyToken> = {
    stage: "uncertain",
    sandboxId,
  };

  if (record.volumeMounts?.length) {
    // Native mount observations expose reusable names, never immutable volume IDs.
    token.retainedVolumeNames = record.volumeMounts.map((mount) => mount.name);
  }

  if (record.metadata.beachside_build) token.retainedTemplateId = record.templateId;

  if (record.metadata.beachside_secrets) token.secretsKey = record.metadata.beachside_secrets;

  const rejected: z.infer<typeof DestroyToken> = {
    ...token,
    stage: "rejected",
    rejectionCode: "UNAVAILABLE",
  };

  if (
    !DestroyToken.safeParse(token).success ||
    !DestroyToken.safeParse(rejected).success ||
    new TextEncoder().encode(JSON.stringify(rejected)).length > 4096
  )
    throw new AdapterError("CAPACITY", "E2B destroy custody exceeds recovery token bound");

  return token;
}

function destroyValue(
  token: z.infer<typeof DestroyToken>,
  leftoverSecrets: readonly string[] = [],
): import("@beachside/adapter").DestroyValue {
  const value: import("@beachside/adapter").DestroyValue = {
    computeStopped: true,
    retainedResources: [
      ...leftoverSecrets,
      ...(token.retainedTemplateId ? [`e2b-template:${token.retainedTemplateId}`] : []),
      ...(token.mountDurability?.map((mount) => `e2b-volume:${mount.volume.nativeId}`) ?? []),
      ...(token.retainedVolumeNames?.map((name) => `e2b-volume-name:${name}`) ?? []),
    ],
  };

  if (token.mountDurability?.length) value.mountDurability = token.mountDurability;

  return value;
}

function destroyOutcome(
  token: z.infer<typeof DestroyToken>,
): Extract<OperationOutcome, { kind: "destroy" }> {
  return {
    kind: "destroy",
    status: "unknown",
    retainedVolumes:
      token.mountDurability?.map((mount) =>
        ResourceReference.extend({ kind: z.literal("volume") }).parse(mount.volume),
      ) ?? [],
  };
}

const nativeId = /^[A-Za-z0-9_-]{1,128}$/;

const ownerKeys = [
  "beachside_scope",
  "beachside_submission",
  "beachside_operation",
  "beachside_template",
  "beachside_build",
  "beachside_snapshot",
  "beachside_secrets",
];

/**
 * E2B's egress proxy sets each header from E2B secrets the rules reference, so values are stored
 * write-only and never sit in the sandbox or its rules. A Basic credential is stored encoded.
 */
const SECRET_SUPPORT: SecretSupport = {
  delivery: "header",
  basicAuth: true,
  wildcardHosts: true,
  maxSecrets: 32,
};

/** A Beachside E2B secret over an hour old whose sandbox is gone is an orphan, swept. */
const ORPHAN_SECRET_MS = 60 * 60 * 1000;

/** The E2B secrets one create stores: names keyed to the create, and the rules that use them. */
function secretPlan(
  submissionId: string,
  bindings: readonly SecretBinding[],
  fill: (name: string) => string,
) {
  const key = createHash("sha256").update(submissionId).digest("hex").slice(0, 24);
  const stored: { name: string; value: string }[] = [];
  const headers = new Map<string, Record<string, string>>();

  for (const binding of bindings)
    for (const rule of binding.rules) {
      // Raw and bearer share the value; a Basic header gets its own encoded credential.
      const value =
        rule.header.format === "basic"
          ? secretHeaderValue(binding.value, rule.header).slice("Basic ".length)
          : binding.value;

      let entry = stored.find((item) => item.value === value);

      if (!entry) {
        entry = { name: `beachside_${key}_${stored.length}`, value };
        stored.push(entry);
      }

      const prefix = { raw: "", bearer: "Bearer ", basic: "Basic " }[rule.header.format];
      const current = headers.get(rule.host) ?? {};
      current[rule.header.name.toLowerCase()] = `${prefix}${fill(entry.name)}`;
      headers.set(rule.host, current);
    }

  return { key, stored, headers };
}

function buildName(submissionId: string): string {
  return `beachside-${createHash("sha256").update(submissionId).digest("hex").slice(0, 40)}`;
}

function requirePath(path: string): void {
  if (!path.startsWith("/") || path.includes("\0") || path.length > 4096)
    throw new AdapterError("INVALID_ARGUMENT", "E2B requires a bounded absolute path");
}

function executionPaths(submissionId: string) {
  if (!nativeId.test(submissionId))
    throw new AdapterError("INVALID_ARGUMENT", "Invalid submission ID");
  const base = `/tmp/.beachside-${submissionId}`;

  return {
    stdout: `${base}.stdout`,
    stderr: `${base}.stderr`,
    status: `${base}.status`,
  };
}

/** The E2B definition uses the same public adapter contract as external adapters. */
export function createE2BAdapter(transportFactory?: (options: { apiKey: string }) => E2BTransport) {
  return defineAdapter({
    name: "e2b",
    displayName: "E2B",
    setup: {
      credentials: {
        apiKey: {
          env: "E2B_API_KEY",
          description: "An E2B API key from the dashboard.",
          url: "https://console.e2b.dev/?tab=keys",
        },
      },
      docs: "https://beachside.run/docs/providers/e2b/",
    },
    config: Configuration,
    credentials: Credentials,
    async connect({ config, credentials, host }) {
      throwAllowlistError(config);
      const transport = transportFactory?.(credentials) ?? createSdkTransport(credentials.apiKey);

      if (config.lifecycle?.suspension && (!transport.suspend || !transport.resume))
        throw new AdapterError(
          "UNSUPPORTED",
          "Configured suspension requires mapped E2B lifecycle transport",
        );
      host.onClose(() => transport.close());

      /** Destroy this create's E2B secrets; returns the names that may remain. */
      const releaseSecrets = async (key: string): Promise<string[]> => {
        if (!transport.secrets) return [];
        let names: string[];

        try {
          names = (await transport.secrets.list())
            .filter((item) => item.metadata.beachside_secrets === key)
            .map((item) => item.name);
        } catch {
          return [`e2b:secret:beachside_${key}_*`];
        }

        const left: string[] = [];

        for (const name of names)
          await transport.secrets.destroy(name).catch(() => left.push(`e2b:secret:${name}`));

        return left;
      };

      /**
       * Best effort: destroy Beachside secrets over an hour old whose sandbox is gone. A sandbox
       * that expires is killed without a destroy, so its secrets are found here.
       */
      const sweepSecrets = async () => {
        if (!transport.secrets) return;

        try {
          const cutoff = Date.now() - ORPHAN_SECRET_MS;
          const live = new Map<string, boolean>();

          for (const item of await transport.secrets.list()) {
            const key = item.metadata.beachside_secrets;

            if (!key || item.createdAt.getTime() > cutoff) continue;

            if (!live.has(key))
              live.set(key, (await transport.list({ beachside_secrets: key }, 1)).items.length > 0);

            if (!live.get(key)) await transport.secrets.destroy(item.name);
          }
        } catch {
          /* Housekeeping only; the caller's operation goes on. */
        }
      };

      const suspendPreserve =
        config.lifecycle?.suspension?.preserve ?? Preserve.FILESYSTEM_AND_MEMORY;

      // A filesystem-only pause ends processes; resume cold-boots from the saved disk.
      const suspendFacts = {
        preserve: suspendPreserve,
        processes:
          suspendPreserve === Preserve.FILESYSTEM
            ? ("terminated" as const)
            : ("preserved" as const),
        memory: suspendPreserve === Preserve.FILESYSTEM_AND_MEMORY,
      };

      const verifyAuthority = () =>
        config.teamId ? transport.verifyTeam(config.teamId) : transport.verifyAuth();

      await verifyAuthority();

      // A prepared template keeps the size it was built with, so check it before any effect.
      const checkTemplateSize = async (templateId: string) => {
        const minimums = config.resources;

        if (!minimums || (minimums.vcpus === undefined && minimums.memoryMiB === undefined)) return;

        const size =
          templateId === "base" ? null : await transport.templateSize?.(config.teamId, templateId);

        if (!size)
          throw new AdapterError(
            "UNSUPPORTED",
            `E2B could not confirm the size of template ${templateId}; use an OCI image so the adapter builds it with these resources`,
          );

        if (
          (minimums.vcpus !== undefined && size.cpuCount < minimums.vcpus) ||
          (minimums.memoryMiB !== undefined && size.memoryMB < minimums.memoryMiB)
        )
          throw new AdapterError(
            "UNSUPPORTED",
            `E2B template ${templateId} has ${size.cpuCount} vCPU / ${size.memoryMB} MiB, below the configured resources; build it with these resources`,
          );
      };

      if (config.templateId !== "base")
        await transport.verifyTemplate(config.teamId, config.templateId);

      // An API key belongs to one E2B project and the provider authorizes each call with it, so
      // the service and endpoint identify resources; rotated keys keep saved references usable.
      const authority = { kind: "service", id: new URL(E2B_ENDPOINT).host };
      const scopeMarker = "beachside";

      const owned = (record: E2BRecord) =>
        nativeId.test(record.id) &&
        nativeId.test(record.templateId) &&
        record.metadata.beachside_scope === scopeMarker &&
        nativeId.test(record.metadata.beachside_submission ?? "") &&
        nativeId.test(record.metadata.beachside_operation ?? "") &&
        ((!!record.metadata.beachside_snapshot &&
          record.metadata.beachside_snapshot.startsWith(`${record.templateId}:`) &&
          z.uuid().safeParse(record.metadata.beachside_snapshot.slice(record.templateId.length + 1))
            .success &&
          record.metadata.beachside_snapshot === record.metadata.beachside_template) ||
          record.metadata.beachside_template === record.templateId ||
          (record.metadata.beachside_template === "base" && !record.metadata.beachside_build));

      const assertRecordReference = (
        record: E2BRecord,
        id: string,
        expected?: SandboxReference,
      ) => {
        if (expected) {
          if (record.id !== id || !owned(record))
            throw new AdapterError("CONFLICT", "E2B sandbox identity or scope differs");
          assertSandboxReference(
            sandboxReference("e2b", boundScope, record.id, {
              operation: record.metadata.beachside_operation!,
              submission: record.metadata.beachside_submission!,
            }),
            expected,
          );
        }
      };

      const find = async (id: string, expected?: SandboxReference): Promise<E2BRecord | null> => {
        if (!nativeId.test(id))
          throw new AdapterError("INVALID_ARGUMENT", "Invalid E2B sandbox ID");
        await verifyAuthority();
        const record = await transport.get(id);

        if (record) assertRecordReference(record, id, expected);

        return record && owned(record) ? record : null;
      };

      const inspection = async (
        id: string,
        expected?: SandboxReference,
        renewalPolicy = false,
      ): Promise<SandboxInfo> => {
        let record;

        try {
          await verifyAuthority();
          record = await transport.get(id);

          if (record && (record.id !== id || !owned(record)))
            throw new AdapterError(
              "CONFLICT",
              "E2B native identity, scope, or creation markers differ",
            );
        } catch (error) {
          if (error instanceof AdapterError) throw error;
          throw new AdapterError("UNAVAILABLE", "E2B native detail is unavailable");
        }

        if (!record)
          throw new AdapterError("NOT_FOUND", "E2B sandbox is missing, expired, or deleted");

        const reference = sandboxReference("e2b", boundScope, record.id, {
          operation: record.metadata.beachside_operation!,
          submission: record.metadata.beachside_submission!,
        });

        if (expected) assertSandboxReference(reference, expected);

        if (
          renewalPolicy &&
          (record.lifecycle?.onTimeout !== "kill" || record.lifecycle?.autoResume !== false)
        )
          throw new AdapterError(
            "UNAVAILABLE",
            "E2B renewal requires known kill-on-timeout with auto-resume off",
          );

        return {
          ...unknownSandboxFacts(),
          reference,
          observedAt: new Date().toISOString(),
          nativeState: record.state,
          state:
            record.state === "running"
              ? "running"
              : record.state === "paused"
                ? "suspended"
                : "unknown",
          expires:
            record.state === "paused"
              ? { status: "none" }
              : nativeDeadline(record.endAt, "running-session"),
          retention:
            record.state === "paused"
              ? { status: "known", value: { autoDeleteAfterStoppedSeconds: null } }
              : unknownSandboxFacts().retention,
          resources: recordSize(record),
        };
      };

      const requireRunning = async (
        id: string,
        expected?: SandboxReference,
      ): Promise<E2BRecord> => {
        const record = await find(id, expected);

        if (!record)
          throw new AdapterError("NOT_FOUND", "E2B sandbox is outside the verified scope");

        if (record.state !== "running")
          throw new AdapterError("UNAVAILABLE", "E2B sandbox is paused");

        if (record.attachmentReady === false)
          throw new AdapterError("UNAVAILABLE", "E2B read-only guest attachment is unavailable");

        return record;
      };

      const lifecycleSource = async (
        box: import("@beachside/adapter").Sandbox,
        ctx: import("@beachside/adapter").ReadContext,
      ) => {
        if (!box.reference)
          throw new AdapterError("UNSUPPORTED", "Verified sandbox identity required");
        assertResourceScope(box.reference, { provider: "e2b", scope: boundScope });
        const info = await inspection(box.id, box.reference, true);
        const record = await find(box.id, box.reference);

        if (!record)
          throw new AdapterError("NOT_FOUND", "E2B sandbox is missing, expired, or deleted");

        if (
          record.state !== info.nativeState ||
          record.lifecycle?.onTimeout !== "kill" ||
          record.lifecycle?.autoResume !== false
        )
          throw new AdapterError(
            "UNAVAILABLE",
            "Native lifecycle state or policy changed during validation",
          );

        // Missing mount metadata stays unknown; preservation covers private state only.
        if (record.volumeMounts?.length)
          throw new AdapterError("UNSUPPORTED", "Suspension with native mounts is unsupported");

        if (ctx.signal.aborted)
          throw new AdapterError("UNAVAILABLE", "Lifecycle validation cancelled");

        return info;
      };

      const cleanup = async (id: string, paths: ReturnType<typeof executionPaths>) => {
        await Promise.allSettled(Object.values(paths).map((path) => transport.remove(id, path)));
      };

      const readExecution = async (
        id: string,
        paths: ReturnType<typeof executionPaths>,
        maxOutputBytes: number,
      ): Promise<ExecValue | null> => {
        let status: { bytes: Uint8Array; truncated: boolean };

        try {
          status = await transport.read(id, paths.status, 16);
        } catch {
          return null;
        }

        const code = new TextDecoder("utf-8", { fatal: true }).decode(status.bytes);

        if (status.truncated || !/^(?:0|[1-9][0-9]{0,2})$/.test(code))
          throw new Error("E2B command completion marker is invalid");

        // Completion is independent of log availability. Never discard the validated
        // exit marker or replay a command because one captured stream cannot be read.
        const readOutput = async (path: string, budget: number) => {
          try {
            return await transport.read(id, path, budget);
          } catch {
            return { bytes: new Uint8Array(), truncated: true };
          }
        };

        const stdout = await readOutput(paths.stdout, maxOutputBytes);
        const remaining = maxOutputBytes - stdout.bytes.length;
        const stderr = await readOutput(paths.stderr, remaining);

        return {
          exitCode: Number(code),
          stdout: stdout.bytes,
          stderr: stderr.bytes,
          truncated: stdout.truncated || stderr.truncated,
        };
      };

      const processBinding = createHash("sha256")
        .update(JSON.stringify({ authority, config }))
        .digest("hex");

      const boundScope = {
        authority,
        partition: { endpoint: E2B_ENDPOINT },
      };

      const images = e2bImages({ scope: boundScope, transport, teamId: config.teamId });

      const resources = e2bState({
        scope: boundScope,
        transport,
        scopeMarker,
        timeoutSeconds: config.lifetimeSeconds,
        maxLifetimeSeconds: MAX_LIFETIME_SECONDS,
        snapshotPreserve: config.snapshots?.preserve ?? Preserve.FILESYSTEM_AND_MEMORY,
        apiKey: credentials.apiKey,
        allowPublicTraffic: config.preview.access === "public",
        allowlist: config.allowlist,
        find,
      });

      const entryExists = transport.exists;
      const makeDirectory = transport.makeDirectory;
      const mkdir = transport.mkdir;
      const unlink = transport.unlink;
      const removeEntry = transport.removeEntry;

      const directoryOperations: Partial<
        NonNullable<import("@beachside/adapter").AdapterSession["files"]>
      > = {};

      if (entryExists)
        directoryOperations.exists = async (
          input: { sandbox: import("@beachside/adapter").Sandbox; path: string },
          ctx: import("@beachside/adapter").ReadContext,
        ) => {
          requirePath(input.path);
          await requireRunning(input.sandbox.id, input.sandbox.reference);
          ctx.signal.throwIfAborted();

          return entryExists(input.sandbox.id, input.path, ctx.signal);
        };

      if (makeDirectory || mkdir)
        directoryOperations.makeDirectory = {
          async prepare(input: import("@beachside/adapter").FileMutationInput) {
            requirePath(input.path);

            if (!input.recursive && !mkdir)
              throw new AdapterError("UNSUPPORTED", "E2B makeDirectory requires recursive: true");
            await requireRunning(input.sandbox.id, input.sandbox.reference);

            return input;
          },
          async submit(
            input: import("@beachside/adapter").FileMutationInput,
            ctx: import("@beachside/adapter").AttemptContext,
          ) {
            let recursiveDispatched = false;

            try {
              await requireRunning(input.sandbox.id, input.sandbox.reference);
              ctx.signal.throwIfAborted();

              if (input.recursive && makeDirectory) {
                recursiveDispatched = true;
                await makeDirectory(input.sandbox.id, input.path, ctx.signal);
              } else await mkdir!(input.sandbox.id, input.path, input.recursive, ctx.signal);

              return { acknowledged: true as const };
            } catch (error) {
              if (
                error instanceof AdapterError &&
                (!recursiveDispatched || error instanceof E2BDirectoryRejected) &&
                !(error instanceof AdapterFilesystemError && error.details.effect !== "none")
              )
                return ctx.reject(error.code, error.message);

              return ctx.unknown(
                "E2B directory creation acknowledgement unavailable; not replayed",
              );
            }
          },
        };

      if (removeEntry || unlink)
        directoryOperations.remove = {
          async prepare(input: import("@beachside/adapter").FileMutationInput) {
            requirePath(input.path);

            if (!input.recursive && !unlink)
              throw new AdapterError("UNSUPPORTED", "E2B removeFile requires recursive: true");

            if (input.path === "/")
              throw new AdapterError("INVALID_ARGUMENT", "Cannot remove sandbox root");
            await requireRunning(input.sandbox.id, input.sandbox.reference);

            return input;
          },
          async submit(
            input: import("@beachside/adapter").FileMutationInput,
            ctx: import("@beachside/adapter").AttemptContext,
          ) {
            let recursiveDispatched = false;

            try {
              await requireRunning(input.sandbox.id, input.sandbox.reference);
              ctx.signal.throwIfAborted();

              if (input.recursive && removeEntry) {
                recursiveDispatched = true;
                await removeEntry(input.sandbox.id, input.path, ctx.signal);
              } else await unlink!(input.sandbox.id, input.path, input.recursive, ctx.signal);

              return { acknowledged: true as const };
            } catch (error) {
              if (
                error instanceof AdapterError &&
                !recursiveDispatched &&
                !(error instanceof AdapterFilesystemError && error.details.effect !== "none")
              )
                return ctx.reject(error.code, error.message);

              return ctx.unknown("E2B removal acknowledgement unavailable; not replayed");
            }
          },
        };

      if (transport.directory) {
        directoryOperations.readDirectory = async (input, ctx) => {
          await requireRunning(input.sandbox.id, input.sandbox.reference);

          return transport.directory!(input.sandbox.id, input.path, ctx.signal);
        };

        directoryOperations.list = async (input, ctx) => {
          await requireRunning(input.sandbox.id, input.sandbox.reference);

          return (await transport.directory!(input.sandbox.id, input.path, ctx.signal)).entries;
        };
      }

      if (transport.stat)
        directoryOperations.stat = async (input, ctx) => {
          await requireRunning(input.sandbox.id, input.sandbox.reference);

          return transport.stat!(input.sandbox.id, input.path, input.followSymlinks, ctx.signal);
        };

      if (transport.readStream)
        directoryOperations.readStream = async (input, ctx) => {
          await requireRunning(input.sandbox.id, input.sandbox.reference);

          return transport.readStream!(input.sandbox.id, input.path, ctx.signal);
        };

      if (transport.writeStream)
        directoryOperations.writeStream = async (input, ctx) => {
          await requireRunning(input.sandbox.id, input.sandbox.reference);

          return transport.writeStream!(
            input.sandbox.id,
            input.path,
            input.bytes,
            input.overwrite,
            ctx.signal,
            ctx.retain,
          );
        };

      if (transport.transfer) {
        directoryOperations.copy = async (input, ctx) => {
          await requireRunning(input.sandbox.id, input.sandbox.reference);
          await transport.transfer!(
            input.sandbox.id,
            input.source,
            input.destination,
            input.overwrite,
            false,
            ctx.signal,
            ctx.retain,
          );

          return { acknowledged: true as const };
        };

        directoryOperations.move = async (input, ctx) => {
          await requireRunning(input.sandbox.id, input.sandbox.reference);
          await transport.transfer!(
            input.sandbox.id,
            input.source,
            input.destination,
            input.overwrite,
            true,
            ctx.signal,
            ctx.retain,
          );

          return { acknowledged: true as const };
        };
      }

      return {
        ...resources.fields,
        ...images.fields,
        defaultImage: { kind: "prepared", value: config.templateId },
        defaultNetworkPolicy: config.networkPolicy,
        scope: {
          authority,
          partition: { endpoint: E2B_ENDPOINT },
        },
        async preview(input, ctx) {
          if (!PreviewPort.safeParse(input.port).success)
            throw new AdapterError(
              "INVALID_ARGUMENT",
              "Preview port must be an integer from 1 through 65535",
            );

          ctx.signal.throwIfAborted();
          const record = await find(input.sandbox.id, input.sandbox.reference);

          if (!record)
            throw new AdapterError("NOT_FOUND", "E2B sandbox is outside the verified scope");

          if (record.id !== input.sandbox.id)
            throw new AdapterError("CONFLICT", "E2B preview response identity differs");

          if (record.state !== "running")
            throw new AdapterError(
              "UNAVAILABLE",
              "E2B preview requires running compute; resume explicitly before requesting access",
            );
          ctx.signal.throwIfAborted();

          const access = config.preview.access;

          if (
            record.allowPublicTraffic !== (access === "public") ||
            record.domain !== "e2b.app" ||
            record.lifecycle?.autoResume !== false
          )
            throw new AdapterError(
              "UNAVAILABLE",
              `E2B ${access} preview requires ${access === "public" ? "public" : "private"} traffic, the e2b.app domain and auto-resume off, confirmed on the sandbox`,
            );
          const url = `https://${input.port}-${record.id}.e2b.app`;

          if (access === "public") return { access: "public" as const, url };

          if (!transport.trafficAccessToken)
            throw new AdapterError("UNSUPPORTED", "E2B private traffic tokens are unavailable");

          // Connect takes a timeout from now: on running compute it only ever extends, so the
          // observed remaining lifetime changes nothing; if the sandbox paused since the check
          // and E2B resumes it, it keeps that remaining lifetime instead of a shorter one.
          const remaining = record.endAt
            ? Math.ceil((Date.parse(record.endAt) - Date.now()) / 1000)
            : Number.NaN;

          if (!Number.isFinite(remaining) || remaining < 1)
            throw new AdapterError(
              "UNAVAILABLE",
              "E2B preview requires running compute with a known remaining lifetime",
            );

          const native = await transport.trafficAccessToken(
            record.id,
            ctx.signal,
            Math.min(remaining, MAX_LIFETIME_SECONDS),
          );

          if (native.sandboxId !== record.id)
            throw new AdapterError("CONFLICT", "E2B preview response identity differs");

          // Preview never resumes compute; a resume here means the sandbox paused after the check.
          if (native.resumed)
            throw new AdapterError(
              "CONFLICT",
              `E2B sandbox paused during preview and E2B resumed it with its remaining lifetime (about ${remaining}s); inspect it, then request the preview again`,
            );

          if (!native.token)
            throw new AdapterError(
              "UNAVAILABLE",
              "E2B returned no traffic access token for this private sandbox",
            );

          return {
            access: "protected" as const,
            url,
            headers: { "e2b-traffic-access-token": native.token },
          };
        },
        supports: {
          images: ["prepared", "oci"],
          network: config.allowlist ? [ALLOW_NETWORK_POLICY] : ["internet", "blocked"],
          exec: { commands: ["argv", "shell"], maxOutputBytes: MAX_BYTES },
          fileWrite: { overwrite: true, noClobber: true },
          createEnv: true,
          secrets: transport.secrets ? SECRET_SUPPORT : undefined,
          // Under a minute rounds up to E2B's minimum, which inspect reports as the real expiry.
          lifetime: { minSeconds: 1, maxSeconds: MAX_LIFETIME_SECONDS },
        },
        imageBuild: {
          async prepare(input) {
            await verifyAuthority();

            return input;
          },
          async submit(input, ctx) {
            if (!nativeId.test(ctx.submissionId))
              return ctx.reject("INVALID_ARGUMENT", "Invalid E2B build submission ID");

            const name = buildName(ctx.submissionId);

            try {
              if (await transport.findBuild(config.teamId, name))
                return ctx.unknown(`E2B image build ${name} already exists; no build was replayed`);

              if (ctx.signal.aborted)
                return ctx.unknown(`E2B image build ${name} was not submitted after cancellation`);

              const build = await transport.buildImage(
                input.source.value,
                name,
                templateBuildSize(config.resources),
              );

              if (!nativeId.test(build.templateId))
                return ctx.unknown(`E2B image build ${name} returned an invalid template ID`);

              if (ctx.signal.aborted)
                return ctx.unknown(`E2B image build ${name} outcome after cancellation is unknown`);

              const observed = await transport.findBuild(config.teamId, name);

              if (
                !observed ||
                observed.templateId !== build.templateId ||
                observed.status !== "ready"
              )
                return ctx.unknown(`E2B image build ${name} could not be confirmed ready`);

              return {
                preparedId: build.templateId,
                retainedResources: [
                  {
                    kind: "e2b-template",
                    id: build.templateId,
                    ownership: "unknown" as const,
                    cleanup: "manual" as const,
                  },
                ],
                // This attempt's own build call returned the template and build identity.
                image: images.reference(build.templateId, "verified-created", build.buildId),
              };
            } catch {
              return ctx.unknown(`E2B image build ${name} outcome unavailable; observe only`);
            }
          },
          async observe(attempt, ctx) {
            await verifyAuthority();
            const build = await transport.findBuild(config.teamId, buildName(attempt.submissionId));

            if (!build) return null;

            if (build.status !== "ready")
              return ctx.unknown(`E2B image build ${build.templateId} is ${build.status}`);

            return {
              preparedId: build.templateId,
              retainedResources: [
                {
                  kind: "e2b-template",
                  id: build.templateId,
                  ownership: "unknown" as const,
                  cleanup: "manual" as const,
                },
              ],
              // Discovered by build name rather than acknowledged, so ownership stays unknown.
              image: images.reference(build.templateId, "unknown", build.buildId),
            };
          },
        },
        create: {
          recovery: { version: 1, token: CreateRecoveryToken },
          async prepare(input) {
            if (input.mounts?.length)
              throw new AdapterError(
                "UNSUPPORTED",
                "E2B cannot bind mount names to immutable volume IDs",
              );

            if (input.region)
              throw new AdapterError("UNSUPPORTED", "E2B region selection is unavailable");

            if (!e2bNetworkPolicies(config.allowlist).includes(input.networkPolicy))
              throw new AdapterError(
                "UNSUPPORTED",
                input.networkPolicy === ALLOW_NETWORK_POLICY
                  ? "E2B allowlists are set in adapter setup: network: { allow: [...] }"
                  : "E2B network policy is unsupported",
              );

            // A rule sets headers but opens nothing, so a blocked sandbox never sends them.
            if (input.secrets?.length && input.networkPolicy === "blocked")
              throw new AdapterError(
                "UNSUPPORTED",
                'E2B brokers secrets only for hosts the sandbox can reach; use network "internet" or an allowlist with those hosts',
              );

            if (input.labels && Object.keys(input.labels).some((key) => ownerKeys.includes(key)))
              throw new AdapterError("INVALID_ARGUMENT", "Reserved E2B metadata key");
            await verifyAuthority();

            if (input.image.kind === "prepared" && input.image.value !== "base") {
              const templateId = await transport.verifyTemplate(config.teamId, input.image.value);

              if (!nativeId.test(templateId))
                throw new AdapterError("INVALID_ARGUMENT", "E2B returned an invalid template ID");
              await checkTemplateSize(templateId);

              return { ...input, image: { ...input.image, value: templateId } };
            }

            if (input.image.kind === "prepared") await checkTemplateSize(input.image.value);

            return input;
          },
          async submit(input, ctx) {
            if (input.mounts?.length)
              return ctx.reject(
                "UNSUPPORTED",
                "E2B cannot bind mount names to immutable volume IDs",
              );

            if (!nativeId.test(ctx.submissionId) || !nativeId.test(ctx.operationId))
              return ctx.reject("INVALID_ARGUMENT", "Invalid E2B correlation ID");

            const token: z.infer<typeof CreateToken> = {
              allowPublicTraffic: config.preview.access === "public",
            };

            if (input.networkPolicy === ALLOW_NETWORK_POLICY && config.allowlist)
              token.allowlist = config.allowlist;

            await ctx.checkpoint(token);

            let templateId =
              input.image.kind === "prepared" ? input.image.value : config.templateId;

            const name = input.image.kind === "oci" ? buildName(ctx.submissionId) : undefined;

            if (name) {
              try {
                if (await transport.findBuild(config.teamId, name))
                  return ctx.unknown(
                    `E2B image build name ${name} already exists; no build was resubmitted`,
                  );

                if (ctx.signal.aborted)
                  return ctx.unknown(
                    `E2B image build ${name} was not submitted after cancellation`,
                  );

                const build = await transport.buildImage(
                  input.image.value,
                  name,
                  templateBuildSize(config.resources),
                );

                if (!nativeId.test(build.templateId))
                  return ctx.unknown(`E2B image build ${name} returned an invalid template ID`);

                if (ctx.signal.aborted)
                  return ctx.unknown(
                    `E2B image build ${name} outcome after cancellation is unknown`,
                  );

                const observed = await transport.findBuild(config.teamId, name);

                if (
                  !observed ||
                  observed.templateId !== build.templateId ||
                  observed.status !== "ready"
                )
                  return ctx.unknown(`E2B image build ${name} could not be confirmed ready`);
                templateId = build.templateId;
              } catch {
                return ctx.unknown(
                  `E2B image build ${name} outcome unavailable; inspect template before a new create`,
                );
              }
            }

            if (ctx.signal.aborted)
              return ctx.unknown("E2B sandbox create was not submitted after cancellation");

            try {
              const metadata = {
                ...input.labels,
                beachside_scope: scopeMarker,
                beachside_submission: ctx.submissionId,
                beachside_operation: ctx.operationId,
                beachside_template: templateId,
              };

              if (name) Object.assign(metadata, { beachside_build: name });

              const plan =
                input.secrets?.length && transport.secrets
                  ? secretPlan(ctx.submissionId, input.secrets, transport.secrets.fill)
                  : undefined;

              const request: Parameters<E2BTransport["create"]>[0] = {
                templateId,
                timeoutMs: nativeLifetime(input.lifetimeSeconds ?? config.lifetimeSeconds) * 1000,
                allowInternetAccess: input.networkPolicy === "internet",
                allowPublicTraffic: token.allowPublicTraffic,
                ...e2bEgress(token.allowlist),
                metadata,
                signal: ctx.signal,
              };

              const env = envWithSecretPlaceholders(input.env, input.secrets);

              if (env) request.env = env;

              if (plan && transport.secrets) {
                await sweepSecrets();
                Object.assign(metadata, { beachside_secrets: plan.key });
                request.headerRules = plan.headers;

                for (const item of plan.stored)
                  try {
                    await transport.secrets.create(item.name, item.value, {
                      beachside_secrets: plan.key,
                    });
                  } catch (error) {
                    const left = await releaseSecrets(plan.key);

                    if (error instanceof E2BCreateRejected && !name && !left.length)
                      return ctx.reject(error.code, error.message);

                    return ctx.unknown(
                      `E2B secret storage was not confirmed${left.length ? `; ${left.join(", ")} may remain` : ""}; do not replay`,
                    );
                  }
              }

              let id: string;

              try {
                id = await transport.create(request);
              } catch (error) {
                // A refused sandbox leaves no use for its secrets.
                if (plan && error instanceof E2BCreateRejected) {
                  const left = await releaseSecrets(plan.key);

                  if (left.length)
                    return ctx.unknown(
                      `${error.message}; ${left.join(", ")} may remain; do not replay`,
                    );
                }

                throw error;
              }

              if (!nativeId.test(id)) return ctx.unknown("E2B create returned an invalid ID");
              token.sandboxId = id;
              await ctx.checkpoint(token);
              const record = await transport.get(id);

              if (
                !record ||
                record.id !== id ||
                !owned(record) ||
                record.metadata.beachside_submission !== ctx.submissionId ||
                record.metadata.beachside_operation !== ctx.operationId
              )
                return ctx.unknown("E2B create identity could not be verified");

              if (record.allowPublicTraffic !== token.allowPublicTraffic)
                return ctx.unknown(
                  "E2B create inbound visibility could not be verified; no replay",
                );

              if (!e2bEgressMatches(record, token.allowlist))
                return ctx.unknown("E2B create egress allowlist could not be verified; no replay");

              return {
                id,
                reference: sandboxReference("e2b", boundScope, id, {
                  operation: record.metadata.beachside_operation!,
                  submission: record.metadata.beachside_submission!,
                }),
                mounts: input.mounts,
                state: record.state === "running" ? ("running" as const) : ("unknown" as const),
              };
            } catch (error) {
              if (error instanceof AdapterCheckpointError) throw error;

              // A template built for this create is already an effect, so it is never a clean rejection.
              if (error instanceof E2BCreateRejected && !name)
                return ctx.reject(error.code, error.message);

              return ctx.unknown(
                `${error instanceof E2BCreateRejected ? error.message : "E2B create response unavailable"}; observe without replay${name ? `; retained template ${templateId}` : ""}`,
              );
            }
          },
          async observe(attempt, ctx) {
            // Pre-preview creates had no recovery metadata and used native-public traffic.
            const legacy = attempt.token === undefined;

            const token = CreateToken.safeParse(
              legacy ? { allowPublicTraffic: true } : attempt.token,
            );

            if (!token.success)
              return ctx.unknown(
                "Original E2B create inbound visibility is unavailable; no replay",
              );
            await verifyAuthority();

            let id = token.data.sandboxId;

            if (!id) {
              const page = await transport.list(
                {
                  beachside_scope: scopeMarker,
                  beachside_submission: attempt.submissionId,
                  beachside_operation: attempt.operationId,
                },
                2,
              );

              const matches = page.items.filter(
                (record) =>
                  owned(record) &&
                  record.metadata.beachside_submission === attempt.submissionId &&
                  record.metadata.beachside_operation === attempt.operationId,
              );

              if (matches.length !== 1 || page.nextToken) {
                const build = await transport.findBuild(
                  config.teamId,
                  buildName(attempt.submissionId),
                );

                return build
                  ? ctx.unknown(
                      `E2B image build ${build.templateId} is ${build.status}; no sandbox was confirmed`,
                    )
                  : null;
              }

              id = matches[0]!.id;
            }

            const record = await transport.get(id);

            if (
              !record ||
              record.id !== id ||
              !owned(record) ||
              record.metadata.beachside_submission !== attempt.submissionId ||
              record.metadata.beachside_operation !== attempt.operationId
            )
              return ctx.unknown("Recovered E2B create identity could not be verified");

            if (record.allowPublicTraffic !== token.data.allowPublicTraffic)
              return ctx.unknown(
                "Recovered E2B create inbound visibility is unverified; no replay",
              );

            if (!e2bEgressMatches(record, token.data.allowlist))
              return ctx.unknown("Recovered E2B create egress allowlist is unverified; no replay");

            if (attempt.mounts?.length)
              return ctx.unknown("Recovered native volume IDs cannot be confirmed; no replay");

            return {
              id: record.id,
              reference: sandboxReference("e2b", boundScope, record.id, {
                operation: record.metadata.beachside_operation!,
                submission: record.metadata.beachside_submission!,
              }),
              mounts: attempt.mounts,
              state: record.state === "running" ? ("running" as const) : ("unknown" as const),
            };
          },
        },
        destroy: {
          recovery: { version: 2, token: DestroyToken },
          async prepare(box) {
            const record = await find(box.id, box.reference);

            if (!record)
              throw new AdapterError("NOT_FOUND", "E2B sandbox is outside the verified scope");

            if (record.volumeMounts?.length && box.storage !== "allow-unconfirmed")
              throw new AdapterError(
                "UNSUPPORTED",
                "Writable shutdown durability is unverified; explicit allow-unconfirmed required",
              );

            destroyToken(record, box.id);

            return box;
          },
          async submit(box, ctx) {
            const record = await find(box.id, box.reference);

            if (!record)
              return ctx.reject("NOT_FOUND", "E2B sandbox is outside the verified scope");

            if (record.volumeMounts?.length && box.storage !== "allow-unconfirmed")
              return ctx.reject("UNSUPPORTED", "Writable cleanup durability is unverified");

            let token: z.infer<typeof DestroyToken>;

            try {
              token = destroyToken(record, box.id);
            } catch (error) {
              if (!(error instanceof AdapterError) || error.code !== "CAPACITY") throw error;
              await ctx.checkpoint({
                stage: "rejected",
                sandboxId: box.id,
                rejectionCode: "CAPACITY",
              });

              return ctx.reject("CAPACITY", error.message);
            }

            try {
              await ctx.checkpoint(token);
            } catch (error) {
              if (error instanceof AdapterCheckpointError) error.outcome = destroyOutcome(token);
              throw error;
            }

            if (ctx.signal.aborted) {
              token.stage = "rejected";
              token.rejectionCode = "UNAVAILABLE";

              try {
                await ctx.checkpoint(token);
              } catch (error) {
                if (error instanceof AdapterCheckpointError) error.outcome = destroyOutcome(token);
                throw error;
              }

              return ctx.reject("UNAVAILABLE", "E2B termination cancelled before dispatch");
            }

            if (box.reference) await find(box.id, box.reference);

            try {
              await transport.kill(box.id, ctx.signal);
              token.stage = "accepted";
              await ctx.checkpoint(token);

              // The sandbox is going, so its secrets go too; any left are reported.
              const left = token.secretsKey ? await releaseSecrets(token.secretsKey) : [];

              if ((await transport.get(box.id)) === null) return destroyValue(token, left);
            } catch (error) {
              if (error instanceof AdapterCheckpointError) {
                error.outcome = destroyOutcome(token);
                throw error;
              }
              // An absent sandbox may still be confirmed by read-only observation.
            }

            return ctx.pending(token, { pollAfterMs: 1000 });
          },
          async observe(attempt, ctx) {
            if (!attempt.sandbox) return null;
            const token = DestroyToken.safeParse(attempt.token);

            if (!token.success) return ctx.unknown("E2B destroy lacks retained-resource evidence");

            if (token.data.sandboxId && token.data.sandboxId !== attempt.sandbox.id)
              return ctx.unknown("E2B destroy checkpoint identity differs");

            if (token.data.stage === "rejected")
              return ctx.unknown(
                "Termination cancelled before dispatch; continue to confirm no effect",
              );
            let record: E2BRecord | null;

            try {
              await verifyAuthority();
              record = await transport.get(attempt.sandbox.id);

              if (record)
                assertRecordReference(record, attempt.sandbox.id, attempt.sandbox.reference);
            } catch {
              return ctx.unknown(
                "E2B compute observation is unavailable; termination cannot be replayed",
                destroyOutcome(token.data),
              );
            }

            if (record) {
              if (!owned(record))
                return ctx.unknown(
                  "E2B destroy scope no longer matches",
                  destroyOutcome(token.data),
                );

              return ctx.pending(token.data, { pollAfterMs: 1000 });
            }

            return destroyValue(
              token.data,
              token.data.secretsKey ? await releaseSecrets(token.data.secretsKey) : [],
            );
          },
          async continue(attempt, ctx) {
            const token = DestroyToken.safeParse(attempt.token);

            if (
              token.success &&
              token.data.stage === "rejected" &&
              token.data.sandboxId === attempt.sandbox?.id
            )
              return ctx.reject(
                token.data.rejectionCode ?? "UNAVAILABLE",
                "E2B termination rejected before dispatch",
              );

            return ctx.unknown(
              "E2B termination cannot be replayed",
              token.success ? destroyOutcome(token.data) : undefined,
            );
          },
        },
        async suspensionCapabilities(target, ctx) {
          if (!transport.suspend || !transport.resume)
            return { status: "unsupported" as const, reason: "Suspension transport is not mapped" };

          if (target.sandbox) {
            try {
              const info = await lifecycleSource(target.sandbox, ctx);

              if (info.state !== "running")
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
              preserve: suspendFacts.preserve,
              processes: suspendFacts.processes,
              connections: "dropped" as const,
            },
          };
        },
        async resumeCapabilities(target, ctx) {
          if (!transport.suspend || !transport.resume)
            return { status: "unsupported" as const, reason: "Suspension transport is not mapped" };

          if (target.sandbox) {
            try {
              const info = await lifecycleSource(target.sandbox, ctx);

              if (!["suspended"].includes(info.state))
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
              sourceStates: ["suspended" as const],
              setsSessionTimeout: true,
            },
          };
        },
        suspend: transport.suspend
          ? {
              recovery: { version: 1, token: SuspendToken },
              async prepare(input, ctx) {
                LifecycleInput.parse(input);
                const info = await lifecycleSource(input.sandbox, ctx);

                if (info.state === "destroyed")
                  throw new AdapterError("NOT_FOUND", "Sandbox is destroyed");

                if (["stopped", "suspended"].includes(info.state))
                  throw new AdapterError("CONFLICT", "Sandbox is already inactive");

                if (!(info.state === "running"))
                  throw new AdapterError("UNAVAILABLE", "Sandbox is transitioning or unavailable");

                return ResolvedLifecycleInput.parse({
                  ...input,
                  intent: { action: "suspend", preserve: suspendFacts.preserve },
                });
              },
              async submit(input, ctx) {
                if (ctx.signal.aborted)
                  return ctx.reject("UNAVAILABLE", "Lifecycle cancelled before dispatch");

                try {
                  await transport.suspend!(input.sandbox.id, ctx.signal, suspendFacts.memory);
                } catch (error) {
                  if (error instanceof E2BLifecycleRejected)
                    return ctx.reject(error.code, error.message);
                  const box = input.sandbox;
                  const observation = await inspection(box.id, box.reference).catch(() => null);
                  const acknowledged = false;

                  return ctx.unknown(
                    "Lifecycle acknowledgement unavailable; never replay",
                    suspendOutcome(box.reference!, acknowledged, observation),
                  );
                }

                try {
                  await ctx.checkpoint({
                    acknowledged: true,
                    preserve: suspendFacts.preserve,
                    processes: suspendFacts.processes,
                    connections: "dropped",
                  });
                } catch {
                  /* ACK remains known. */
                }

                const box = input.sandbox;
                const observation = await inspection(box.id, box.reference).catch(() => null);

                if (observation && observation.state === "suspended") {
                  const completed = {
                    reference: input.sandbox.reference,
                    preserve: suspendFacts.preserve,
                    processes: suspendFacts.processes,
                    connections: "dropped" as const,
                    observation,
                  };

                  try {
                    await ctx.checkpoint(
                      z.json().parse({
                        acknowledged: true,
                        preserve: suspendFacts.preserve,
                        processes: suspendFacts.processes,
                        connections: "dropped",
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
                  return ctx.unknown(
                    "Lifecycle acknowledged; target observation unavailable",
                    suspendOutcome(box.reference!, acknowledged, observation),
                  );

                return ctx.pending(
                  {
                    acknowledged: true,
                    preserve: suspendFacts.preserve,
                    processes: suspendFacts.processes,
                    connections: "dropped",
                  },
                  { pollAfterMs: 100 },
                );
              },
              async observe(attempt, ctx) {
                if (!attempt.sandbox?.reference || attempt.lifecycle?.action !== "suspend")
                  return ctx.unknown("Saved lifecycle identity or intent missing");
                const box = attempt.sandbox;
                assertResourceScope(box.reference!, { provider: "e2b", scope: boundScope });
                const token = SuspendToken.safeParse(attempt.token);

                if (token.success && token.data.completed)
                  return {
                    ...token.data.completed,
                    reference: box.reference!,
                    observation: { ...token.data.completed.observation, reference: box.reference! },
                  };
                const observation = await inspection(box.id, box.reference).catch(() => null);
                const acknowledged = token.success;

                if (!acknowledged || !observation)
                  return ctx.unknown(
                    "Lifecycle outcome incomplete; observation cannot establish attribution",
                    suspendOutcome(box.reference!, acknowledged, observation),
                  );
                const input = { sandbox: { id: box.id, reference: box.reference! } };

                if (observation.state === "suspended")
                  return ctx.pending(
                    z.json().parse({
                      acknowledged: true,
                      preserve: token.data.preserve,
                      processes: token.data.processes,
                      connections: "dropped",
                      completed: compactCompletion({
                        reference: input.sandbox.reference,
                        preserve: token.data.preserve,
                        processes: token.data.processes,
                        connections: "dropped" as const,
                        observation,
                      }),
                    }),
                    { pollAfterMs: 1 },
                  );

                return ctx.pending(
                  {
                    acknowledged: true,
                    preserve: token.data.preserve,
                    processes: token.data.processes,
                    connections: "dropped",
                  },
                  { pollAfterMs: 100 },
                );
              },
            }
          : undefined,
        resume: transport.resume
          ? {
              recovery: { version: 1, token: ResumeToken },
              async prepare(input, ctx) {
                LifecycleInput.parse(input);
                const info = await lifecycleSource(input.sandbox, ctx);

                if (info.state === "destroyed")
                  throw new AdapterError("NOT_FOUND", "Sandbox is destroyed");

                if (info.state === "running")
                  throw new AdapterError("CONFLICT", "Sandbox is already running");

                if (!(info.state === "suspended"))
                  throw new AdapterError("UNAVAILABLE", "Sandbox is transitioning or unavailable");

                return ResolvedLifecycleInput.parse({
                  ...input,
                  intent: { action: "resume", forSeconds: config.lifetimeSeconds },
                });
              },
              async submit(input, ctx) {
                if (ctx.signal.aborted)
                  return ctx.reject("UNAVAILABLE", "Lifecycle cancelled before dispatch");

                try {
                  await transport.resume!(
                    input.sandbox.id,
                    input.intent.action === "resume" ? input.intent.forSeconds! : 0,
                    ctx.signal,
                    suspendFacts.memory,
                  );
                } catch (error) {
                  if (error instanceof E2BLifecycleRejected)
                    return ctx.reject(error.code, error.message);
                  const box = input.sandbox;
                  const observation = await inspection(box.id, box.reference).catch(() => null);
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
                  await ctx.checkpoint({ acknowledged: true });
                } catch {
                  /* ACK remains known. */
                }

                const box = input.sandbox;
                const observation = await inspection(box.id, box.reference).catch(() => null);

                if (observation && observation.state === "running") {
                  const completed = {
                    reference: input.sandbox.reference,
                    // A disk-only resume always cold-boots; a memory resume may not restore.
                    execution: suspendFacts.memory ? ("unknown" as const) : ("fresh" as const),
                    executionIdentity: unknownSandboxFacts().execution,
                    connections: "dropped" as const,
                    observation,
                  };

                  try {
                    await ctx.checkpoint(
                      z
                        .json()
                        .parse({ acknowledged: true, completed: compactCompletion(completed) }),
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

                return ctx.pending({ acknowledged: true }, { pollAfterMs: 100 });
              },
              async observe(attempt, ctx) {
                if (!attempt.sandbox?.reference || attempt.lifecycle?.action !== "resume")
                  return ctx.unknown("Saved lifecycle identity or intent missing");
                const box = attempt.sandbox;
                assertResourceScope(box.reference!, { provider: "e2b", scope: boundScope });
                const token = ResumeToken.safeParse(attempt.token);

                if (token.success && token.data.completed)
                  return {
                    ...token.data.completed,
                    reference: box.reference!,
                    observation: { ...token.data.completed.observation, reference: box.reference! },
                  };
                const observation = await inspection(box.id, box.reference).catch(() => null);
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

                if (observation.state === "running")
                  return ctx.pending(
                    z.json().parse({
                      acknowledged: true,
                      completed: compactCompletion({
                        reference: input.sandbox.reference,
                        execution: "unknown" as const,
                        executionIdentity: unknownSandboxFacts().execution,
                        connections: "dropped" as const,
                        observation,
                      }),
                    }),
                    { pollAfterMs: 1 },
                  );

                return ctx.pending({ acknowledged: true }, { pollAfterMs: 100 });
              },
            }
          : undefined,
        async renewCapabilities(target) {
          if (!transport.renew)
            return { status: "unsupported" as const, reason: "Renewal transport is not mapped" };

          if (
            target.sandbox &&
            (await inspection(target.sandbox.id, target.sandbox.reference, true)).state !==
              "running"
          )
            return { status: "unavailable" as const, reason: "Renewal requires running compute" };

          return {
            status: "supported" as const,
            value: {
              minSeconds: 60,
              maxSeconds: MAX_LIFETIME_SECONDS,
              stepSeconds: 1,
              scope: "running-session" as const,
            },
          };
        },
        renew: transport.renew
          ? {
              recovery: { version: 1, token: RenewToken },
              async prepare(input) {
                assertResourceScope(input.sandbox.reference, {
                  provider: "e2b",
                  scope: boundScope,
                });

                const requested = RenewRequest.parse({
                  forSeconds: input.forSeconds ?? config.lifetimeSeconds,
                }).forSeconds;

                if (requested > MAX_LIFETIME_SECONDS)
                  throw new AdapterError(
                    "INVALID_ARGUMENT",
                    "Renewal exceeds the adapter lifetime ceiling",
                  );
                const forSeconds = Math.max(60, requested);
                const info = await inspection(input.sandbox.id, input.sandbox.reference, true);

                if (info.state !== "running")
                  throw new AdapterError("UNAVAILABLE", "Renewal requires running compute");

                return ResolvedRenewInput.parse({ ...input, forSeconds });
              },
              async submit(input, ctx) {
                if (ctx.signal.aborted)
                  return ctx.reject("UNAVAILABLE", "Renewal cancelled before dispatch");

                try {
                  await transport.renew!(input.sandbox.id, input.forSeconds, ctx.signal);
                } catch (error) {
                  if (error instanceof E2BRenewRejected)
                    return ctx.reject(error.code, error.message);

                  return ctx.unknown(
                    "E2B renewal acknowledgement was lost; never replay this reset",
                    {
                      kind: "sandbox_renew",
                      status: "unknown",
                      reference: input.sandbox.reference,
                      requested: { forSeconds: input.forSeconds },
                      observation: await inspection(
                        input.sandbox.id,
                        input.sandbox.reference,
                      ).catch(() => null),
                    },
                  );
                }

                // One effect is complete. A failed compatibility save cannot erase its ACK.
                try {
                  await ctx.checkpoint({ acknowledged: true });
                } catch {
                  /* Return the confirmed result below. */
                }

                const observation = await inspection(
                  input.sandbox.id,
                  input.sandbox.reference,
                ).catch(() => null);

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
                  provider: "e2b",
                  scope: boundScope,
                });
                const acknowledged = RenewToken.safeParse(attempt.token).success;

                const observation = await inspection(
                  attempt.sandbox.id,
                  attempt.sandbox.reference,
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
            }
          : undefined,
        async reopen(reference) {
          assertResourceScope(reference, { provider: "e2b", scope: boundScope });

          return inspection(reference.nativeId, reference);
        },
        async inspect(box) {
          return { id: box.id, ...(await inspection(box.id, box.reference)) };
        },
        async inventory(input) {
          await verifyAuthority();

          const page = await transport.list(
            { beachside_scope: scopeMarker },
            input.limit,
            input.cursor,
          );

          const items = page.items.filter(owned).map((record) => ({
            id: record.id,
            state: record.state === "running" ? ("running" as const) : ("unknown" as const),
          }));

          return { items, nextCursor: page.nextToken };
        },
        async sandboxList(input) {
          await verifyAuthority();

          const page = await transport.list(
            { beachside_scope: scopeMarker },
            input.limit,
            input.cursor,
          );

          return {
            // Only sandboxes carrying this binding's Beachside creation markers are listed.
            coverage: "managed" as const,
            items: page.items.filter(owned).map((record) => ({
              id: record.id,
              state:
                record.state === "running"
                  ? ("running" as const)
                  : record.state === "paused"
                    ? ("suspended" as const)
                    : ("unknown" as const),
              reference: sandboxReference("e2b", boundScope, record.id, {
                operation: record.metadata.beachside_operation!,
                submission: record.metadata.beachside_submission!,
              }),
              // Create labels are E2B metadata beside the adapter's `beachside_` markers.
              labels: listedLabels(record.metadata, (key) => key.startsWith("beachside_")),
              createdAt: listedTime(record.startedAt),
            })),
            nextCursor: page.nextToken,
          };
        },
        processes: transport.startText
          ? {
              supports: {
                sustainedOutput: true,
                binaryOutput: true,
                signals: ["SIGTERM", "SIGKILL"],
                terminal: true,
                reopen: true,
                stdin: "bytes",
                status: true,
                execCapture: "bytes",
              },
              async reopen(input, ctx) {
                const reference = ProcessReference.safeParse(input.reference);

                if (
                  !reference.success ||
                  reference.data.sandbox !== input.sandbox.id ||
                  reference.data.binding !== processBinding ||
                  reference.data.profile !== input.profile
                )
                  throw new AdapterError(
                    "CONFLICT",
                    "E2B process reference differs from this binding",
                  );

                if (
                  reference.data.expiresAt <= Date.now() ||
                  reference.data.expiresAt > Date.now() + 86_400_000
                )
                  throw new AdapterError("UNAVAILABLE", "E2B process reference has expired");

                if (!transport.reopenProcess)
                  throw new AdapterError("UNSUPPORTED", "E2B process attachment is unavailable");
                await requireRunning(input.sandbox.id, input.sandbox.reference);

                return transport.reopenProcess(
                  input.sandbox.id,
                  reference.data,
                  {
                    stdin: input.stdin,
                    format: input.output.format,
                    terminal: input.profile === "terminal" ? { columns: 80, rows: 24 } : undefined,
                  },
                  ctx,
                );
              },
              async start(input, ctx) {
                await requireRunning(input.sandbox.id, input.sandbox.reference);

                if (ctx.signal.aborted)
                  throw new AdapterError("UNAVAILABLE", "Process setup stopped");

                const command =
                  input.command.kind === "argv"
                    ? `exec /bin/bash -c 'exec "$@"' beachside ${input.command.argv.map(shellQuote).join(" ")}`
                    : `/bin/bash -c ${shellQuote(input.command.script)}`;

                return transport.startText!(
                  input.sandbox.id,
                  command,
                  {
                    cwd: input.cwd,
                    env: input.env,
                    stdin: input.stdin,
                    sustained: input.output?.mode === "stream",
                    format: input.output?.format,
                    terminal: input.terminal,
                    binding: processBinding,
                    capture: input.capture,
                  },
                  ctx,
                );
              },
            }
          : undefined,
        exec: {
          finiteStdin: "bytes",
          recovery: {
            version: 1,
            token: ExecToken,
          },
          async prepare(input) {
            await requireRunning(input.sandbox.id, input.sandbox.reference);

            if (
              input.command.kind === "argv" &&
              (!input.command.argv.length || input.command.argv.some((part) => part.includes("\0")))
            )
              throw new AdapterError("INVALID_ARGUMENT", "E2B argv is invalid");

            if (input.command.kind === "shell" && input.command.script.includes("\0"))
              throw new AdapterError("INVALID_ARGUMENT", "E2B shell script is invalid");

            if (input.cwd) requirePath(input.cwd);

            if (input.maxOutputBytes > MAX_BYTES)
              throw new AdapterError("CAPACITY", "E2B command output bound exceeded");

            return input;
          },
          async submit(input, ctx) {
            await requireRunning(input.sandbox.id, input.sandbox.reference);
            const paths = executionPaths(ctx.submissionId);
            const stdinDirectory = `/tmp/.beachside-${ctx.submissionId}.stdin`;
            const stdinPath = `${stdinDirectory}/payload`;

            if (ctx.signal.aborted)
              return ctx.pending({ maxOutputBytes: input.maxOutputBytes }, { pollAfterMs: 1000 });

            let ownsStdinDirectory = false;

            if (input.stdin !== undefined) {
              try {
                await transport.run(
                  input.sandbox.id,
                  `mkdir -m 700 -- ${shellQuote(stdinDirectory)}`,
                  { timeoutMs: 30_000 },
                );
                ownsStdinDirectory = true;
                await transport.write(input.sandbox.id, stdinPath, input.stdin);

                const staged = await transport.read(
                  input.sandbox.id,
                  stdinPath,
                  MAX_EXEC_STDIN_BYTES,
                );

                if (
                  staged.truncated ||
                  staged.bytes.length !== input.stdin.length ||
                  !staged.bytes.every((byte, index) => byte === input.stdin![index])
                )
                  throw new Error("E2B stdin staging could not be verified");
              } catch {
                if (ownsStdinDirectory)
                  await transport
                    .run(input.sandbox.id, `rm -rf -- ${shellQuote(stdinDirectory)}`, {
                      timeoutMs: 30_000,
                    })
                    .catch(() => undefined);

                return ctx.unknown("E2B stdin staging outcome is unknown; do not replay");
              }
            }

            if (ctx.signal.aborted) {
              if (ownsStdinDirectory)
                await transport
                  .run(input.sandbox.id, `rm -rf -- ${shellQuote(stdinDirectory)}`, {
                    timeoutMs: 30_000,
                  })
                  .catch(() => undefined);

              return ctx.unknown("E2B exec was stopped before command dispatch; do not replay");
            }

            const command =
              input.command.kind === "argv"
                ? `/bin/bash -c 'exec "$@"' beachside ${input.command.argv.map(shellQuote).join(" ")}`
                : `/bin/bash -c ${shellQuote(input.command.script)}`;

            const setup =
              input.stdin === undefined
                ? ""
                : `stdin_dir=${shellQuote(stdinDirectory)}; trap 'rm -rf -- "$stdin_dir"' EXIT; `;

            const inputRedirect =
              input.stdin === undefined ? "< /dev/null" : `< ${shellQuote(stdinPath)}`;

            const script = `${setup}${command} ${inputRedirect} >${shellQuote(paths.stdout)} 2>${shellQuote(paths.stderr)}; printf '%s' "$?" >${shellQuote(paths.status)}`;

            try {
              await transport.run(input.sandbox.id, script, {
                cwd: input.cwd,
                env: input.env,
                timeoutMs: Math.max(1, Math.min(input.deadlineSeconds * 1000, 86_400_000)),
              });

              if (ctx.signal.aborted)
                return ctx.pending({ maxOutputBytes: input.maxOutputBytes }, { pollAfterMs: 1000 });

              const result = await readExecution(input.sandbox.id, paths, input.maxOutputBytes);

              if (!result)
                return ctx.pending({ maxOutputBytes: input.maxOutputBytes }, { pollAfterMs: 1000 });

              if (ctx.signal.aborted)
                return ctx.pending({ maxOutputBytes: input.maxOutputBytes }, { pollAfterMs: 1000 });

              await cleanup(input.sandbox.id, paths);

              return result;
            } catch {
              return ctx.pending({ maxOutputBytes: input.maxOutputBytes }, { pollAfterMs: 1000 });
            }
          },
          async observe(attempt) {
            if (!attempt.sandbox) return null;

            const token = ExecToken.safeParse(attempt.token);

            if (!token.success) return null;
            await requireRunning(attempt.sandbox.id, attempt.sandbox.reference);
            const paths = executionPaths(attempt.submissionId);

            const result = await readExecution(
              attempt.sandbox.id,
              paths,
              token.data.maxOutputBytes,
            );

            // A recovered outcome no longer needs its capture files.
            if (result) await cleanup(attempt.sandbox.id, paths);

            return result;
          },
        },
        files: {
          maxBytes: 16 * MAX_BYTES,
          ...directoryOperations,
          async read(input, ctx) {
            requirePath(input.path);
            await requireRunning(input.sandbox.id, input.sandbox.reference);
            ctx.signal.throwIfAborted();

            const result = await transport.read(
              input.sandbox.id,
              input.path,
              input.maxBytes ?? MAX_BYTES,
              ctx.signal,
            );

            if (result.truncated)
              throw new AdapterError("CAPACITY", "E2B file exceeds the read bound");

            return result.bytes;
          },
          write: {
            recovery: { version: 1, token: WriteToken },
            async prepare(input) {
              requirePath(input.path);
              await requireRunning(input.sandbox.id, input.sandbox.reference);

              if (input.bytes.length > 16 * MAX_BYTES)
                throw new AdapterError("CAPACITY", "E2B file write exceeds the byte bound");

              return input;
            },
            async submit(input, ctx) {
              await requireRunning(input.sandbox.id, input.sandbox.reference);

              if (!nativeId.test(ctx.submissionId))
                return ctx.reject("INVALID_ARGUMENT", "Invalid E2B write submission ID");

              if (ctx.signal.aborted)
                return ctx.unknown("E2B file write was not submitted after cancellation");

              const parent = input.path.slice(0, input.path.lastIndexOf("/")) || "/";

              const staged = input.overwrite
                ? undefined
                : `${parent}/.beachside-write-${ctx.submissionId}`;

              if (staged === input.path)
                return ctx.reject(
                  "INVALID_ARGUMENT",
                  "E2B destination conflicts with write staging",
                );

              const token: WriteTokenData = {
                path: input.path,
                bytesWritten: input.bytes.length,
                digest: createHash("sha256").update(input.bytes).digest("hex"),
              };

              if (staged) token.staged = staged;

              let stage: "unknown" | "link" = "unknown";

              try {
                if (input.overwrite) {
                  try {
                    await transport.write(input.sandbox.id, input.path, input.bytes);
                  } catch (error) {
                    // envd refused to open an existing file, typically one directly in /tmp, and
                    // wrote nothing. Upload a fresh file beside it, which envd can create, then
                    // copy it over the destination as the sandbox user, who owns the destination
                    // (envd chowned it before the refused open), so the kernel allows the reopen.
                    if (!(error instanceof E2BWriteFailure && error.openDenied)) throw error;
                    const copy = `${parent}/.beachside-write-${ctx.submissionId}`;

                    if (copy === input.path)
                      return ctx.reject(
                        "INVALID_ARGUMENT",
                        "E2B destination conflicts with write staging",
                      );
                    await transport.write(input.sandbox.id, copy, input.bytes);

                    if (ctx.signal.aborted) {
                      await transport.remove(input.sandbox.id, copy).catch(() => {});

                      return ctx.pending(token, { pollAfterMs: 1000 });
                    }

                    stage = "link";

                    const answer = await transport.run(
                      input.sandbox.id,
                      `if cat -- ${shellQuote(copy)} > ${shellQuote(input.path)} 2>/dev/null; then rm -f -- ${shellQuote(copy)}; printf 'COPIED'; else rm -f -- ${shellQuote(copy)}; printf 'FAILED'; fi`,
                      { timeoutMs: 30_000 },
                    );

                    if (answer !== "COPIED") {
                      token.failure = { stage, errorName: "Error" };

                      return ctx.pending(token, { pollAfterMs: 1000 });
                    }
                  }
                } else {
                  await transport.write(input.sandbox.id, staged!, input.bytes);

                  if (ctx.signal.aborted) return ctx.pending(token, { pollAfterMs: 1000 });

                  stage = "link";

                  const answer = await transport.run(
                    input.sandbox.id,
                    `if ln -T -- ${shellQuote(staged!)} ${shellQuote(input.path)} 2>/dev/null; then printf 'CREATED'; elif test -e ${shellQuote(input.path)}; then printf 'EXISTS'; else printf 'FAILED'; fi`,
                    { timeoutMs: 30_000 },
                  );

                  if (ctx.signal.aborted) return ctx.pending(token, { pollAfterMs: 1000 });

                  if (answer === "EXISTS") {
                    await transport.remove(input.sandbox.id, staged!).catch(() => {});

                    return ctx.reject("CONFLICT", "E2B file already exists");
                  }

                  if (answer !== "CREATED") return ctx.pending(token, { pollAfterMs: 1000 });

                  await transport.remove(input.sandbox.id, staged!).catch(() => {});
                }

                return { bytesWritten: input.bytes.length };
              } catch (error) {
                token.failure = classifyWriteFailure(error, stage);

                return ctx.pending(token, { pollAfterMs: 1000 });
              }
            },
            async observe(attempt, ctx) {
              if (!attempt.sandbox) return null;
              const token = WriteToken.safeParse(attempt.token);

              if (!token.success) return ctx.unknown("E2B file write lacks recovery evidence");
              await requireRunning(attempt.sandbox.id, attempt.sandbox.reference);
              const { path, staged, bytesWritten, digest, failure } = token.data;
              requirePath(path);

              if (staged) {
                const parent = path.slice(0, path.lastIndexOf("/")) || "/";

                if (staged !== `${parent}/.beachside-write-${attempt.submissionId}`)
                  return ctx.unknown("E2B no-clobber stage does not match the submission");

                const same = await transport.run(
                  attempt.sandbox.id,
                  `if test ${shellQuote(staged)} -ef ${shellQuote(path)}; then printf 'SAME'; else printf 'DIFFERENT'; fi`,
                  { timeoutMs: 30_000 },
                );

                if (same !== "SAME")
                  return ctx.unknown(
                    writeFailureReason(
                      "E2B no-clobber write has no matching native inode",
                      failure,
                    ),
                  );
              }

              let result: { bytes: Uint8Array; truncated: boolean };

              try {
                result = await transport.read(attempt.sandbox.id, path, MAX_BYTES);
              } catch {
                return ctx.unknown(
                  writeFailureReason("E2B written file could not be confirmed", failure),
                );
              }

              const digestMatches =
                createHash("sha256").update(result.bytes).digest("hex") === digest;

              if (result.truncated || result.bytes.length !== bytesWritten || !digestMatches)
                return ctx.unknown(
                  writeFailureReason(
                    `E2B written bytes differ from the submitted content; expectedLength=${bytesWritten}, actualLength=${result.bytes.length}, truncated=${result.truncated}, digestMatches=${digestMatches}`,
                    failure,
                  ),
                );

              // The confirmed link keeps the bytes; the stage name is only scaffolding.
              if (staged) await transport.remove(attempt.sandbox.id, staged).catch(() => {});

              return { bytesWritten };
            },
          },
        },
      };
    },
  });
}

export const e2bAdapter = createE2BAdapter();

export { E2B_ENDPOINT, MAX_BYTES, type E2BTransport } from "./transport";

export { e2b } from "./factory";
