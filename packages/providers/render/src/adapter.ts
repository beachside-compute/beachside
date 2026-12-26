import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
  ALLOW_NETWORK_POLICY,
  AdapterError,
  AllowNetworkSetting,
  PreviewPort,
  ResourceMinimums,
  allowlistConfig,
  allowlistFromCanonical,
  assertResourceScope,
  defaultLifetime,
  defineAdapter,
  listedTime,
  nativeDeadline,
  networkPolicyName,
  parseEgressAllowlist,
  resolveSnapshot,
  sandboxReference,
  smallestSize,
  throwAllowlistError,
  unknownSandboxFacts,
  type AdapterSession,
  type CreateInput,
  type CreateValue,
  type DestroyValue,
  type ImageInfo,
  type NativeProcess,
  type ProcessStartContext,
  type ReadContext,
  type ResourceReference,
  type RestoreCapabilities,
  type Sandbox,
  type SandboxInfo,
  type SandboxResources,
  type SandboxState,
  type Scope,
  type SnapshotCaptureValue,
  type SnapshotInfo,
  type SnapshotProfile,
  type Support,
} from "@beachside/adapter";
import {
  Render,
  type Sandbox as RenderSandbox,
  type SandboxImage as RenderImage,
  type SandboxNetworkPolicy as RenderNetworkPolicy,
  type SandboxSnapshot as RenderSnapshot,
} from "@renderinc/sdk";
import { z } from "zod";
import { isNotFoundError, mapRenderError } from "./errors";
import { MAX_OUTPUT_BYTES, checkEnv, parseWrapper, wrapperScript } from "./exec";
import { createRenderFiles } from "./files";
import {
  ProcessReference,
  launcherScript,
  observeJob,
  parseLauncher,
  type GuestRunner,
} from "./process";

const DEFAULT_BASE_URL = "https://api.render.com";
const DEFAULT_BASE_IMAGE = "default";
const MIN_LIFETIME_SECONDS = 60;
const MAX_LIFETIME_SECONDS = 2_592_000;
const MIN_IDLE_SECONDS = 300;
const MAX_IDLE_SECONDS = 86_400;
const DEFAULT_POLL_MS = 250;
const DEFAULT_SETTLE_MS = 30_000;

const PLANS = [
  { plan: "1c-2g", vcpus: 1, memoryMiB: 2048 },
  { plan: "2c-4g", vcpus: 2, memoryMiB: 4096 },
  { plan: "4c-8g", vcpus: 4, memoryMiB: 8192 },
  { plan: "8c-16g", vcpus: 8, memoryMiB: 16384 },
  { plan: "16c-32g", vcpus: 16, memoryMiB: 32768 },
  { plan: "32c-64g", vcpus: 32, memoryMiB: 65536 },
  { plan: "32c-128g", vcpus: 32, memoryMiB: 131072 },
] as const;

type PlanSpec = (typeof PLANS)[number];

const WorkspaceId = z.string().regex(/^tea-[a-z0-9]{1,64}$/);
const GroupId = z.string().regex(/^sbg-[a-z0-9]{1,64}$/);
const SandboxId = z.string().regex(/^sbx-[a-z0-9]{1,64}$/);
const SnapshotId = z.string().regex(/^snp-[a-z0-9]{1,64}$/);
const ImageId = z.string().regex(/^sbb-[a-z0-9]{1,64}$/);

const NamedNetwork = z.enum(["internet", "blocked"]);
const NetworkConfig = z.union([NamedNetwork, AllowNetworkSetting]);

const LifecycleConfig = z.strictObject({
  lifetimeSeconds: z.number().int().min(MIN_LIFETIME_SECONDS).max(MAX_LIFETIME_SECONDS).optional(),
  idleSeconds: z.number().int().min(MIN_IDLE_SECONDS).max(MAX_IDLE_SECONDS).optional(),
});

const PreviewConfig = z.strictObject({
  access: z.enum(["public", "protected"]),
  ports: z.array(PreviewPort).min(1).max(10).optional(),
});

const SnapshotConfig = z.strictObject({
  kind: z.enum(["filesystem", "runtime"]).optional(),
});

const CredentialsSchema = z.strictObject({
  apiKey: z.string().min(1).max(512),
});

const ConfigSchema = z
  .strictObject({
    workspaceId: WorkspaceId,
    sandboxGroupId: GroupId.optional(),
    image: z.string().min(1).max(255).optional(),
    network: NetworkConfig.optional(),
    resources: ResourceMinimums.optional(),
    lifecycle: LifecycleConfig.optional(),
    preview: PreviewConfig.optional(),
    snapshot: SnapshotConfig.optional(),
  })
  .transform((value) => {
    const allow = allowlistConfig("Render", value.network, {
      cidrs: false,
      wildcards: true,
    });

    return { ...value, ...allow };
  });

const CreateToken = z.strictObject({
  id: SandboxId,
  networkPolicy: z.string().min(1).max(128),
  allowlist: z.string().optional(),
});

const CaptureToken = z.strictObject({
  id: SnapshotId,
  sandboxGroupId: GroupId,
  sourceSandboxId: SandboxId,
  kind: z.enum(["filesystem", "runtime"]),
});

const ImageToken = z.strictObject({
  id: ImageId,
  sandboxGroupId: GroupId,
  source: z.string().min(1).max(1024),
});

const LifecycleToken = z.strictObject({
  id: SandboxId,
  action: z.enum(["suspend", "resume"]),
});

export type RenderAdapterOptions = {
  /** Override the Render API origin for deterministic native-boundary fixtures. */
  baseUrl?: string;
  /** Polling delay between status checks in milliseconds. */
  pollIntervalMs?: number;
  /** Maximum time to wait synchronously during submit before returning pending. */
  settleTimeoutMs?: number;
};

function planResources(plan: string): SandboxResources | undefined {
  const found = PLANS.find((entry) => entry.plan === plan);

  return found ? { vcpus: found.vcpus, memoryMiB: found.memoryMiB } : undefined;
}

function mapSandboxState(status: RenderSandbox["status"]): SandboxState {
  switch (status) {
    case "creating":
      return "creating";
    case "running":
      return "running";
    case "suspending":
      return "unknown";
    case "suspended":
      return "suspended";
    case "resuming":
      return "restoring";
    case "terminated":
      return "destroyed";
    case "errored":
      return "unknown";
  }
}

function mapSnapshotState(status: RenderSnapshot["status"]): SnapshotInfo["state"] {
  switch (status) {
    case "creating":
      return "creating";
    case "available":
      return "ready";
    case "failed":
      return "unknown";
  }
}

function mapImageState(status: RenderImage["status"]): ImageInfo["state"] {
  switch (status) {
    case "pending":
    case "running":
      return "creating";
    case "succeeded":
      return "ready";
    case "failed":
      return "unknown";
  }
}

function toRenderNetworkPolicy(policy: string, allowlistCanonical?: string): RenderNetworkPolicy {
  if (policy === "internet") return { type: "allow-all" };

  if (policy === "blocked") return { type: "deny-all" };

  if (policy === ALLOW_NETWORK_POLICY && allowlistCanonical) {
    const parsed = allowlistFromCanonical(allowlistCanonical);

    return {
      type: "allow-list",
      rules: parsed.hosts.map((domain) => ({ domain, protocol: "https" })),
    };
  }

  throw new AdapterError("UNSUPPORTED", `Unsupported Render network policy: ${policy}`);
}

function networkPolicyMatches(
  actual: RenderSandbox["networkPolicy"],
  expectedPolicy: string,
  expectedAllowlist?: string,
): boolean {
  if (expectedPolicy === "internet") return actual.type === "allow-all";

  if (expectedPolicy === "blocked") return actual.type === "deny-all";

  if (expectedPolicy === ALLOW_NETWORK_POLICY && expectedAllowlist) {
    if (actual.type !== "allow-list" || !actual.rules?.length) return false;

    try {
      const actualParsed = parseEgressAllowlist(actual.rules.map((rule) => rule.domain));

      return actualParsed.canonical === expectedAllowlist;
    } catch {
      return false;
    }
  }

  return false;
}

function buildSnapshotProfiles() {
  const filesystem: SnapshotProfile = {
    id: "filesystem",
    preserve: "filesystem",
    sourceStates: ["running"],
    interruption: "none",
    sourceAfter: "unchanged",
    connections: "preserved",
    consistency: "crash-consistent",
    restoreExecution: "fresh",
    mountHandling: "none",
  };

  const runtime: SnapshotProfile = {
    id: "runtime",
    preserve: "filesystem+memory",
    sourceStates: ["running"],
    interruption: "pause",
    sourceAfter: "unchanged",
    connections: "unknown",
    consistency: "crash-consistent",
    restoreExecution: "resume",
    mountHandling: "none",
  };

  return { profiles: [filesystem, runtime], byKind: { filesystem, runtime } };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();

      return;
    }

    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function combinedSignal(parent: AbortSignal, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));

  return AbortSignal.any([parent, timeout]);
}

function imageNameForImport(submissionId: string): string {
  const compact = submissionId.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 48);

  return `beachside-${compact || randomUUID().slice(0, 12)}`;
}

function formatImageSource(source: RenderImage["source"]): string {
  const prefix = source.repository ? `${source.repository}/${source.image}` : source.image;
  const separator = source.reference.startsWith("sha256:") ? "@" : ":";

  return `${prefix}${separator}${source.reference}`;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;

  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;

  return value.slice(0, end);
}

export function createRenderAdapter(options: RenderAdapterOptions = {}) {
  const baseUrl = stripTrailingSlashes(options.baseUrl ?? DEFAULT_BASE_URL);
  const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const settleMs = options.settleTimeoutMs ?? DEFAULT_SETTLE_MS;

  return defineAdapter({
    name: "render",
    displayName: "Render",
    setup: {
      credentials: {
        apiKey: {
          env: "RENDER_API_KEY",
          description: "Render API key with access to your workspace and sandbox group.",
          url: "https://dashboard.render.com/u/settings#api-keys",
        },
      },
      config: {
        workspaceId: {
          env: "RENDER_WORKSPACE_ID",
          required: true,
          description: "Render workspace owner ID (starts with tea-).",
          url: "https://dashboard.render.com/settings",
        },
        sandboxGroupId: {
          env: "RENDER_SANDBOX_GROUP_ID",
          description:
            "Render sandbox group ID (starts with sbg-). Omit to use the workspace default group.",
        },
      },
      docs: "https://beachside.run/docs/providers/render/",
    },
    credentials: CredentialsSchema,
    config: ConfigSchema,
    async connect({ config, credentials, host }): Promise<AdapterSession> {
      // 1. Validate all setup constraints before any provider IO.
      throwAllowlistError(config);

      if (config.preview?.access === "protected")
        throw new AdapterError(
          "UNSUPPORTED",
          "Render sandbox previews are public only; protected previews are unsupported",
        );

      const selectedPlan: PlanSpec = smallestSize("Render", PLANS, config.resources ?? {});

      const lifetimeSeconds =
        config.lifecycle?.lifetimeSeconds ?? defaultLifetime(MAX_LIFETIME_SECONDS);

      const idleSeconds = config.lifecycle?.idleSeconds;

      const configuredPorts = config.preview?.ports
        ? [...new Set(config.preview.ports)]
        : undefined;

      const defaultSnapshotKind = config.snapshot?.kind ?? "filesystem";

      const isAllowlist = Boolean(config.allowlist);

      const networkPolicies: readonly string[] = isAllowlist
        ? [ALLOW_NETWORK_POLICY]
        : ["internet", "blocked"];

      const defaultNetworkPolicy = config.network ? networkPolicyName(config.network) : "internet";

      // 2. Create native client and register cleanup before fallible verification.
      // SAFETY: ConfigSchema validates workspaceId against /^tea-[a-z0-9]{1,64}$/.
      const ownerId = config.workspaceId as `tea-${string}`;

      const render = new Render({
        token: credentials.apiKey,
        baseUrl,
        ownerId,
      });

      const activeProcesses = new Set<NativeProcess>();
      const heldSandboxes = new Set<string>();
      // Render restarts the runtime timeout on resume and does not report the new deadline.
      const everSuspended = new Set<string>();

      host.onClose(async () => {
        for (const proc of activeProcesses) {
          await proc.detach().catch(() => undefined);
        }

        activeProcesses.clear();
      });

      // 3. Verify workspace and sandbox group through authenticated provider IO.
      let group;

      try {
        if (config.sandboxGroupId) {
          group = await render.sandboxes.getGroup(config.sandboxGroupId);

          if (group.ownerId !== config.workspaceId)
            throw new AdapterError(
              "FORBIDDEN",
              `Render sandbox group ${config.sandboxGroupId} does not belong to workspace ${config.workspaceId}`,
            );
        } else {
          let cursor: string | undefined;
          let defaultGroup;

          for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
            const page = await render.sandboxes.listGroups({ ownerId, cursor, limit: 100 });
            defaultGroup = page.find((entry) => entry.sandboxGroup.isDefault)?.sandboxGroup;

            if (defaultGroup || page.length < 100) break;
            cursor = page.at(-1)?.cursor;

            if (!cursor) break;
          }

          if (!defaultGroup)
            throw new AdapterError(
              "NOT_FOUND",
              `No default Render sandbox group found in workspace ${config.workspaceId}`,
            );
          group = defaultGroup;
        }
      } catch (error) {
        throw mapRenderError(error, "Could not verify Render workspace and sandbox group").error;
      }

      const sandboxGroupId = group.id;
      const region = group.region;

      const scope: Scope = {
        authority: { kind: "render", id: new URL(baseUrl).origin },
        partition: {
          workspaceId: config.workspaceId,
          sandboxGroupId,
          region,
        },
      };

      // 4. Verify default image if a prepared image ID was configured.
      let defaultImageValue = DEFAULT_BASE_IMAGE;

      if (config.image && config.image !== DEFAULT_BASE_IMAGE) {
        if (!ImageId.safeParse(config.image).success)
          throw new AdapterError(
            "INVALID_ARGUMENT",
            `Render default image must be "${DEFAULT_BASE_IMAGE}" or an imported image ID (sbb-...)`,
          );

        try {
          const img = await render.sandboxes.images.get(
            { sandboxGroupId, imageId: config.image },
            host.signal,
          );

          if (img.sandboxGroupId !== sandboxGroupId)
            throw new AdapterError(
              "FORBIDDEN",
              "Configured image belongs to another sandbox group",
            );

          if (img.status !== "succeeded")
            throw new AdapterError(
              "CONFLICT",
              `Configured Render image ${config.image} is ${img.status}, not succeeded`,
            );
          defaultImageValue = img.id;
        } catch (error) {
          throw mapRenderError(error, "Could not verify configured Render image").error;
        }
      }

      const defaultImage = {
        kind: "prepared" as const,
        value: defaultImageValue,
        binding: { provider: "render", scope },
      };

      // Helper builders for references & facts.
      const makeSandboxRef = (
        id: string,
        provenance?: { operation: string; submission: string },
      ) =>
        provenance
          ? sandboxReference("render", scope, id, provenance)
          : {
              version: 1 as const,
              kind: "sandbox" as const,
              provider: "render",
              nativeId: id,
              scope,
              ownership: "unknown" as const,
            };

      const makeSnapshotRef = (
        id: string,
        ownership: ResourceReference["ownership"] = "unknown",
      ): ResourceReference<"snapshot"> => ({
        version: 1,
        kind: "snapshot",
        provider: "render",
        nativeId: id,
        scope,
        ownership,
      });

      const makeImageRef = (
        id: string,
        ownership: ResourceReference["ownership"] = "unknown",
      ): ResourceReference<"image"> => ({
        version: 1,
        kind: "image",
        provider: "render",
        nativeId: id,
        scope,
        ownership,
      });

      function toSandboxInfo(native: RenderSandbox, ref?: Sandbox["reference"]): SandboxInfo {
        const base = unknownSandboxFacts();
        const resources = planResources(native.plan);
        const deadlineMs = Date.parse(native.createdAt) + native.timeoutSeconds * 1000;

        if (["suspending", "suspended", "resuming"].includes(native.status))
          everSuspended.add(native.id);

        // Still running past the first deadline means another connection suspended and resumed it.
        const timerRestarted =
          everSuspended.has(native.id) || (native.status === "running" && deadlineMs <= Date.now());

        const expires =
          native.timeoutSeconds === 0
            ? ({ status: "none" } as const)
            : timerRestarted
              ? ({
                  status: "unknown",
                  reason:
                    "Render restarts the runtime timeout on resume and does not report the new deadline",
                } as const)
              : native.timeoutSeconds > 0 && Number.isFinite(deadlineMs)
                ? nativeDeadline(new Date(deadlineMs).toISOString(), "running-session")
                : base.expires;

        const idleStop =
          native.idleTimeoutSeconds > 0
            ? {
                status: "known" as const,
                value: {
                  seconds: native.idleTimeoutSeconds,
                  action: "suspend" as const,
                  wakesOnRequest: false,
                  activity: ["calls" as const],
                },
              }
            : { status: "known" as const, value: null };

        return {
          reference: ref ?? makeSandboxRef(native.id),
          state: mapSandboxState(native.status),
          nativeState: native.status,
          observedAt: new Date().toISOString(),
          expires,
          idleStop,
          retention: base.retention,
          execution: base.execution,
          resources: resources ? { status: "known" as const, value: resources } : base.resources,
        };
      }

      async function getScopedSandbox(
        id: string,
        signal?: AbortSignal,
      ): Promise<RenderSandbox | null> {
        try {
          const sandbox = await render.sandboxes.get(id, ownerId, signal);

          if (sandbox.sandboxGroupId && sandbox.sandboxGroupId !== sandboxGroupId)
            throw new AdapterError(
              "FORBIDDEN",
              `Render sandbox ${id} belongs to another sandbox group`,
            );

          return sandbox;
        } catch (error) {
          if (isNotFoundError(error)) return null;
          throw mapRenderError(error, `Could not read Render sandbox ${id}`).error;
        }
      }

      function checkSandboxRef(sandbox: Sandbox): string {
        if (sandbox.reference) {
          assertResourceScope(sandbox.reference, { provider: "render", scope });
        }

        if (!SandboxId.safeParse(sandbox.id).success)
          throw new AdapterError("INVALID_ARGUMENT", "Invalid Render sandbox ID");

        return sandbox.id;
      }

      async function rawExec(
        sandboxId: string,
        script: string,
        signal: AbortSignal,
      ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        try {
          return await render.sandboxes.exec(sandboxId, script, ownerId, signal).result();
        } catch (error) {
          throw mapRenderError(error, "Render command execution failed").error;
        }
      }

      function assertNotHeld(id: string) {
        if (heldSandboxes.has(id))
          throw new AdapterError(
            "CONFLICT",
            "Render sandbox is suspended; resume it before accessing the guest",
          );
      }

      const guestRunnerFor =
        (sandbox: Sandbox): GuestRunner =>
        async (script, ctx) => {
          const id = checkSandboxRef(sandbox);
          assertNotHeld(id);
          const remainingMs = Math.max(1000, ctx.deadline - Date.now());
          const signal = combinedSignal(ctx.signal, remainingMs);
          const result = await rawExec(id, script, signal);

          if (result.exitCode !== 0)
            throw new AdapterError(
              "UNAVAILABLE",
              `Render guest helper exited with code ${result.exitCode}`,
            );

          return { stdout: result.stdout, stderr: result.stderr };
        };

      const { profiles: allSnapshotProfiles, byKind: snapshotProfileByKind } =
        buildSnapshotProfiles();

      const snapshotSupport: Support<{
        profiles: SnapshotProfile[];
        defaultProfileId: string;
      }> = {
        status: "supported",
        value: {
          profiles: allSnapshotProfiles,
          defaultProfileId: defaultSnapshotKind,
        },
      };

      const restoreSupport: RestoreCapabilities = {
        networkPolicies: [...networkPolicies],
        resources: false,
        mounts: false,
        independentLifecycle: true,
        options: {
          env: true,
          lifetime: { minSeconds: MIN_LIFETIME_SECONDS, maxSeconds: MAX_LIFETIME_SECONDS },
        },
      };

      function toSnapshotInfo(
        native: RenderSnapshot,
        ref?: ResourceReference<"snapshot">,
      ): SnapshotInfo {
        const profile = snapshotProfileByKind[native.kind];

        return {
          reference: ref ?? makeSnapshotRef(native.id),
          preserve: profile.preserve,
          restoreExecution: profile.restoreExecution,
          consistency: profile.consistency,
          source: { id: native.sourceSandboxId, class: native.plan },
          state: mapSnapshotState(native.status),
          createdAt: listedTime(native.capturedAt ?? native.requestedAt),
          expiration: "unknown",
          excludedPaths: null,
          mounts: [],
          mountHandling: "none",
          restore: {
            networkPolicies: [...networkPolicies],
            resources: false,
            mounts: false,
            independentLifecycle: true,
          },
          dependencies: [],
          nativeDependencies: null,
          labels: null,
        };
      }

      function toImageInfo(native: RenderImage, ref?: ResourceReference<"image">): ImageInfo {
        return {
          reference: ref ?? makeImageRef(native.id),
          state: mapImageState(native.status),
          createdAt: listedTime(native.createdAt),
          source: { kind: "oci", value: formatImageSource(native.source) },
          visibility: "private",
          nativeDependencies: null,
        };
      }

      async function waitForSandboxRunning(
        id: string,
        expectedPolicy: string,
        expectedAllowlist: string | undefined,
        provenance: { operation: string; submission: string },
        signal: AbortSignal,
      ): Promise<
        | { kind: "ready"; value: CreateValue }
        | { kind: "pending" }
        | { kind: "failed"; reason: string }
      > {
        const deadline = Date.now() + settleMs;

        while (!signal.aborted && Date.now() < deadline) {
          const current = await getScopedSandbox(id, signal).catch(() => undefined);

          if (current === undefined) return { kind: "pending" };

          if (current === null)
            return { kind: "failed", reason: `Render sandbox ${id} disappeared before running` };

          if (current.status === "running") {
            if (!networkPolicyMatches(current.networkPolicy, expectedPolicy, expectedAllowlist)) {
              return {
                kind: "failed",
                reason: `Render sandbox ${id} network policy did not match requested ${expectedPolicy}`,
              };
            }

            return {
              kind: "ready",
              value: {
                id: current.id,
                reference: makeSandboxRef(current.id, provenance),
                state: "running",
              },
            };
          }

          if (current.status === "errored" || current.status === "terminated") {
            return {
              kind: "failed",
              reason: `Render sandbox ${id} reached ${current.status} before running`,
            };
          }

          await sleep(pollMs, signal);
        }

        return { kind: "pending" };
      }

      // Files implementation using native binary upload/download + atomic guest helper.
      const files = createRenderFiles({
        async upload(sandbox, path, bytes, signal) {
          const id = checkSandboxRef(sandbox);
          assertNotHeld(id);
          await render.sandboxes.upload(id, path, bytes, ownerId, { signal });
        },
        async uploadStream(sandbox, path, bytes, signal) {
          const id = checkSandboxRef(sandbox);
          assertNotHeld(id);
          let total = 0;

          async function* counted() {
            for await (const chunk of bytes) {
              if (signal.aborted) throw new AdapterError("TIMEOUT", "Render file write aborted");
              total += chunk.byteLength;
              yield chunk;
            }
          }

          await render.sandboxes.upload(id, path, Readable.from(counted()), ownerId, { signal });

          return total;
        },
        async download(sandbox, path, maxBytes, signal) {
          const id = checkSandboxRef(sandbox);
          assertNotHeld(id);

          const result = await render.sandboxes.download(id, path, ownerId, {
            maxSizeBytes: maxBytes,
            signal,
          });

          return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength);
        },
        runGuest: guestRunnerFor,
      });

      return {
        scope,
        defaultImage,
        defaultNetworkPolicy,
        supports: {
          images: ["prepared"],
          network: networkPolicies,
          exec: { commands: ["argv", "shell"], maxOutputBytes: MAX_OUTPUT_BYTES },
          fileWrite: { overwrite: true, noClobber: true },
          createEnv: true,
          lifetime: {
            minSeconds: MIN_LIFETIME_SECONDS,
            maxSeconds: MAX_LIFETIME_SECONDS,
            unlimited: true,
          },
          // Requests to an exposed port neither keep it awake nor resume it (they get 503).
          idle: {
            seconds: { minSeconds: MIN_IDLE_SECONDS, maxSeconds: MAX_IDLE_SECONDS },
            wakeOnRequest: false,
            activity: ["calls"],
            timer: "idle",
          },
        },

        create: {
          recovery: { version: 1, token: CreateToken },
          async prepare(input: CreateInput, ctx: ReadContext) {
            if (input.image.kind !== "prepared")
              throw new AdapterError(
                "UNSUPPORTED",
                "Render create expects a prepared image; import OCI images via imageBuild",
              );

            if (
              input.image.value !== DEFAULT_BASE_IMAGE &&
              !ImageId.safeParse(input.image.value).success
            )
              throw new AdapterError(
                "INVALID_ARGUMENT",
                `Render image must be "${DEFAULT_BASE_IMAGE}" or an imported image ID (sbb-...)`,
              );

            if (!networkPolicies.includes(input.networkPolicy))
              throw new AdapterError(
                "UNSUPPORTED",
                `Render connection does not allow network policy "${input.networkPolicy}"`,
              );

            if (input.region !== undefined && input.region !== region)
              throw new AdapterError(
                "UNSUPPORTED",
                `Render sandbox group ${sandboxGroupId} runs in region "${region}", not "${input.region}"`,
              );

            if (input.labels && Object.keys(input.labels).length > 0)
              throw new AdapterError(
                "UNSUPPORTED",
                "Render sandboxes do not support key-value labels",
              );

            if (input.mounts && input.mounts.length > 0)
              throw new AdapterError(
                "UNSUPPORTED",
                "Render shared filesystems are alpha with no delete API and are unsupported",
              );

            if (input.requirements?.snapshot) {
              const plan = resolveSnapshot(snapshotSupport, input.requirements.snapshot, "running");

              if (plan.status !== "supported") throw new AdapterError("UNSUPPORTED", plan.reason);
            }

            checkEnv(input.env);

            // Verify non-default prepared image belongs to this sandbox group and succeeded.
            if (input.image.value !== DEFAULT_BASE_IMAGE) {
              try {
                const img = await render.sandboxes.images.get(
                  { sandboxGroupId, imageId: input.image.value },
                  ctx.signal,
                );

                if (img.sandboxGroupId !== sandboxGroupId)
                  throw new AdapterError("FORBIDDEN", "Image belongs to another sandbox group");

                if (img.status !== "succeeded")
                  throw new AdapterError(
                    "CONFLICT",
                    `Render image ${img.id} is ${img.status}, not succeeded`,
                  );
              } catch (error) {
                throw mapRenderError(error, "Could not verify Render image").error;
              }
            }

            return input;
          },
          async submit(input, ctx) {
            const renderNetwork = toRenderNetworkPolicy(input.networkPolicy, config.allowlist);

            // Render reads a timeout of 0 as no expiry.
            const effectiveLifetime = input.noExpiry
              ? 0
              : (input.lifetimeSeconds ?? lifetimeSeconds);

            let created: RenderSandbox;

            try {
              const createInput: Parameters<typeof render.sandboxes.create>[0] = {
                ownerId,
                sandboxGroupId,
                plan: selectedPlan.plan,
                networkPolicy: renderNetwork,
                timeoutSeconds: effectiveLifetime,
                idleTimeoutSeconds: input.idleSeconds ?? idleSeconds ?? 0,
              };

              if (input.image.value !== DEFAULT_BASE_IMAGE) createInput.image = input.image.value;

              if (input.env) createInput.env = input.env;

              if (configuredPorts) createInput.exposePorts = configuredPorts;

              created = await render.sandboxes.create(createInput);
            } catch (error) {
              const mapped = mapRenderError(error, "Render sandbox creation was not confirmed");

              return mapped.refusedBeforeEffect
                ? ctx.reject(mapped.error.code, mapped.error.message)
                : ctx.unknown(mapped.error.message);
            }

            if (!SandboxId.safeParse(created.id).success)
              return ctx.unknown("Render create response did not contain a valid sandbox ID");

            if (created.sandboxGroupId && created.sandboxGroupId !== sandboxGroupId)
              return ctx.unknown(
                `Render sandbox ${created.id} belongs to another sandbox group (${created.sandboxGroupId})`,
              );

            const token: z.output<typeof CreateToken> = {
              id: created.id,
              networkPolicy: input.networkPolicy,
            };

            if (config.allowlist) token.allowlist = config.allowlist;

            await ctx.checkpoint(token);

            if (created.status === "running") {
              if (
                !networkPolicyMatches(created.networkPolicy, input.networkPolicy, config.allowlist)
              )
                return ctx.unknown(
                  `Render sandbox ${created.id} network policy did not match requested ${input.networkPolicy}`,
                );

              return {
                id: created.id,
                reference: makeSandboxRef(created.id, {
                  operation: ctx.operationId,
                  submission: ctx.submissionId,
                }),
                state: "running",
              };
            }

            const settled = await waitForSandboxRunning(
              created.id,
              input.networkPolicy,
              config.allowlist,
              { operation: ctx.operationId, submission: ctx.submissionId },
              ctx.signal,
            );

            if (settled.kind === "ready") return settled.value;

            if (settled.kind === "failed") return ctx.unknown(settled.reason);

            return ctx.pending(token, { pollAfterMs: pollMs });
          },
          async observe(attempt, ctx) {
            const parsed = CreateToken.safeParse(attempt.token);

            if (!parsed.success)
              return ctx.unknown("Render create identity is unavailable; do not replay");

            const current = await getScopedSandbox(parsed.data.id, ctx.signal);

            if (!current)
              return ctx.unknown(`Render sandbox ${parsed.data.id} was not found during recovery`);

            if (current.status === "running") {
              if (
                !networkPolicyMatches(
                  current.networkPolicy,
                  parsed.data.networkPolicy,
                  parsed.data.allowlist,
                )
              )
                return ctx.unknown(
                  `Render sandbox ${current.id} network policy did not match requested ${parsed.data.networkPolicy}`,
                );

              return {
                id: current.id,
                reference: makeSandboxRef(current.id, {
                  operation: attempt.operationId,
                  submission: attempt.submissionId,
                }),
                state: "running",
              };
            }

            if (current.status === "creating")
              return ctx.pending(parsed.data, { pollAfterMs: pollMs });

            return ctx.unknown(`Render sandbox ${current.id} is in state ${current.status}`);
          },
        },

        destroy: {
          async prepare(input) {
            checkSandboxRef(input);

            return input;
          },
          async submit(
            sandbox,
            ctx,
          ): Promise<
            DestroyValue | ReturnType<typeof ctx.reject> | ReturnType<typeof ctx.unknown>
          > {
            const id = checkSandboxRef(sandbox);

            try {
              await render.sandboxes.terminate(id, ownerId);
            } catch (error) {
              if (!isNotFoundError(error)) {
                const mapped = mapRenderError(error, `Could not terminate Render sandbox ${id}`);

                return mapped.refusedBeforeEffect
                  ? ctx.reject(mapped.error.code, mapped.error.message)
                  : ctx.unknown(mapped.error.message);
              }
            }

            heldSandboxes.delete(id);

            // Confirm compute termination before reporting computeStopped: true.
            const deadline = Date.now() + settleMs;

            while (!ctx.signal.aborted && Date.now() < deadline) {
              const current = await getScopedSandbox(id, ctx.signal).catch(() => undefined);

              if (current === null || current?.status === "terminated") {
                return { computeStopped: true, retainedResources: [] };
              }

              await sleep(pollMs, ctx.signal);
            }

            return ctx.unknown(`Render sandbox ${id} termination was not confirmed in time`);
          },
        },

        async reopen(reference, ctx) {
          assertResourceScope(reference, { provider: "render", scope });

          if (!SandboxId.safeParse(reference.nativeId).success)
            throw new AdapterError("INVALID_ARGUMENT", "Invalid Render sandbox reference ID");

          const current = await getScopedSandbox(reference.nativeId, ctx.signal);

          if (!current)
            throw new AdapterError(
              "NOT_FOUND",
              `Render sandbox ${reference.nativeId} was not found`,
            );

          if (current.status === "suspended" || current.status === "suspending")
            heldSandboxes.add(current.id);

          return toSandboxInfo(current, reference);
        },

        async inspect(box, ctx) {
          const id = checkSandboxRef(box);
          const current = await getScopedSandbox(id, ctx.signal);

          if (!current) return null;

          return { id: current.id, ...toSandboxInfo(current, box.reference) };
        },

        async inventory(input, _ctx) {
          try {
            const limit = Math.min(Math.max(1, input.limit), 100);

            const page = await render.sandboxes.list({
              ownerId,
              sandboxGroupId,
              cursor: input.cursor,
              limit,
            });

            const items = page.flatMap(({ sandbox }) =>
              sandbox.sandboxGroupId && sandbox.sandboxGroupId !== sandboxGroupId
                ? []
                : [
                    {
                      id: sandbox.id,
                      state:
                        sandbox.status === "running"
                          ? ("running" as const)
                          : sandbox.status === "terminated"
                            ? ("destroyed" as const)
                            : ("unknown" as const),
                    },
                  ],
            );

            const nextCursor = page.length >= limit ? page.at(-1)?.cursor : undefined;

            return nextCursor ? { items, nextCursor } : { items };
          } catch (error) {
            throw mapRenderError(error, "Could not list Render sandboxes").error;
          }
        },

        async sandboxList(input, _ctx) {
          try {
            const limit = Math.min(Math.max(1, input.limit), 100);

            const page = await render.sandboxes.list({
              ownerId,
              sandboxGroupId,
              cursor: input.cursor,
              limit,
            });

            const items = page.map(({ sandbox }) => ({
              id: sandbox.id,
              state: mapSandboxState(sandbox.status),
              reference: makeSandboxRef(sandbox.id),
              labels: null,
              createdAt: listedTime(sandbox.createdAt),
            }));

            const nextCursor = page.length >= limit ? page.at(-1)?.cursor : undefined;

            return nextCursor
              ? { items, coverage: "provider-scope" as const, nextCursor }
              : { items, coverage: "provider-scope" as const };
          } catch (error) {
            throw mapRenderError(error, "Could not list Render sandboxes").error;
          }
        },

        exec: {
          finiteStdin: "bytes",
          async prepare(input) {
            const id = checkSandboxRef(input.sandbox);

            if (heldSandboxes.has(id))
              throw new AdapterError(
                "CONFLICT",
                "Render sandbox is suspended; resume it before running commands",
              );

            checkEnv(input.env);

            if (input.command.kind === "argv" && input.command.argv.length === 0)
              throw new AdapterError("INVALID_ARGUMENT", "argv must name a program");

            return input;
          },
          async submit(input, ctx) {
            const id = checkSandboxRef(input.sandbox);
            const signal = combinedSignal(ctx.signal, input.deadlineSeconds * 1000);
            let stdinPath: string | undefined;

            if (input.stdin !== undefined) {
              stdinPath = `/tmp/beachside-stdin.${randomUUID()}`;

              try {
                await render.sandboxes.upload(id, stdinPath, input.stdin, ownerId, { signal });
              } catch (error) {
                const mapped = mapRenderError(error, "Could not stage stdin for Render command");

                return mapped.refusedBeforeEffect
                  ? ctx.reject(mapped.error.code, mapped.error.message)
                  : ctx.unknown(mapped.error.message);
              }
            }

            const script = wrapperScript({
              command: input.command,
              cwd: input.cwd,
              env: input.env,
              stdinPath,
              maxBytes: Math.min(input.maxOutputBytes, MAX_OUTPUT_BYTES),
            });

            let result: { stdout: string; stderr: string; exitCode: number };

            try {
              result = await render.sandboxes.exec(id, script, ownerId, signal).result();
            } catch (error) {
              const mapped = mapRenderError(error, "Render command execution did not complete");

              return mapped.refusedBeforeEffect
                ? ctx.reject(mapped.error.code, mapped.error.message)
                : ctx.unknown(mapped.error.message);
            }

            const parsed = parseWrapper(result.stdout);

            if (!parsed)
              return ctx.unknown("Render command wrapper did not return a valid completion record");

            return {
              exitCode: parsed.exitCode,
              stdout: parsed.stdout,
              stderr: parsed.stderr,
              truncated: parsed.truncated,
            };
          },
        },

        processes: {
          supports: {
            sustainedOutput: true,
            binaryOutput: true,
            signals: ["SIGTERM", "SIGKILL"],
            reopen: true,
            stdin: "bytes",
            status: true,
            execCapture: "bytes",
          },
          async start(input, ctx: ProcessStartContext) {
            if (input.terminal)
              throw new AdapterError(
                "UNSUPPORTED",
                "Render does not support interactive terminals",
              );

            const id = checkSandboxRef(input.sandbox);
            checkEnv(input.env);
            const run = guestRunnerFor(input.sandbox);

            const launched = await run(launcherScript(input), {
              signal: ctx.signal,
              deadline: ctx.deadline,
            });

            const directory = parseLauncher(launched.stdout);

            if (!directory)
              throw new AdapterError(
                "UNAVAILABLE",
                "Render process launcher returned an invalid record",
              );

            const reference: ProcessReference = {
              version: 1,
              kind: "render-job",
              sandbox: id,
              directory,
              stdin: input.stdin ?? "closed",
            };

            const proc = await observeJob(
              {
                run,
                pollMs,
                requestSeconds: 30,
                held: async () => heldSandboxes.has(id),
              },
              reference,
              {
                format: input.output?.format ?? "text",
                capture: input.capture,
                fromEnd: false,
              },
              ctx,
            );

            activeProcesses.add(proc);
            const origDetach = proc.detach.bind(proc);
            proc.detach = async () => {
              activeProcesses.delete(proc);
              await origDetach();
            };

            return proc;
          },
          async reopen(input, ctx) {
            if (input.profile === "terminal")
              throw new AdapterError(
                "UNSUPPORTED",
                "Render does not support interactive terminals",
              );

            const id = checkSandboxRef(input.sandbox);
            const parsed = ProcessReference.safeParse(input.reference);

            if (!parsed.success || parsed.data.sandbox !== id)
              throw new AdapterError("INVALID_ARGUMENT", "Invalid Render process reference");

            const run = guestRunnerFor(input.sandbox);

            const proc = await observeJob(
              {
                run,
                pollMs,
                requestSeconds: 30,
                held: async () => heldSandboxes.has(id),
              },
              parsed.data,
              {
                format: input.output.format,
                fromEnd: true,
              },
              ctx,
            );

            activeProcesses.add(proc);
            const origDetach = proc.detach.bind(proc);
            proc.detach = async () => {
              activeProcesses.delete(proc);
              await origDetach();
            };

            return proc;
          },
        },

        files,

        async preview(input, _ctx) {
          if (!config.preview)
            throw new AdapterError(
              "UNSUPPORTED",
              "Render previews require preview: { access: 'public' } in adapter setup",
            );

          if (configuredPorts && !configuredPorts.includes(input.port))
            throw new AdapterError(
              "UNSUPPORTED",
              `Port ${input.port} is not in configured Render preview ports`,
            );

          const id = checkSandboxRef(input.sandbox);

          try {
            const exposed = configuredPorts
              ? await render.sandboxes.ports.get({ sandboxId: id, port: input.port, ownerId })
              : await render.sandboxes.ports.expose({ sandboxId: id, port: input.port, ownerId });

            return { access: "public" as const, url: exposed.url };
          } catch (error) {
            throw mapRenderError(error, `Could not resolve Render preview for port ${input.port}`)
              .error;
          }
        },

        async suspensionCapabilities() {
          return {
            status: "supported",
            value: {
              preserve: "filesystem+memory",
              processes: "preserved",
              connections: "dropped",
            },
          };
        },

        async resumeCapabilities() {
          return {
            status: "supported",
            value: {
              sourceStates: ["suspended", "running"],
              setsSessionTimeout: false,
            },
          };
        },

        suspend: {
          recovery: { version: 1, token: LifecycleToken },
          async prepare(input, ctx) {
            const id = checkSandboxRef(input.sandbox);
            const current = await getScopedSandbox(id, ctx.signal);

            if (!current) throw new AdapterError("NOT_FOUND", `Render sandbox ${id} was not found`);

            return {
              ...input,
              intent: { action: "suspend" as const, preserve: "filesystem+memory" as const },
            };
          },
          async submit(input, ctx) {
            const id = checkSandboxRef(input.sandbox);
            const token = { id, action: "suspend" as const };
            await ctx.checkpoint(token);
            heldSandboxes.add(id);

            try {
              await render.sandboxes.suspend(id, ownerId);
            } catch (error) {
              const mapped = mapRenderError(error, `Could not suspend Render sandbox ${id}`);

              if (mapped.refusedBeforeEffect) {
                heldSandboxes.delete(id);

                return ctx.reject(mapped.error.code, mapped.error.message);
              }

              return ctx.pending(token, { pollAfterMs: pollMs });
            }

            const deadline = Date.now() + settleMs;

            while (!ctx.signal.aborted && Date.now() < deadline) {
              const current = await getScopedSandbox(id, ctx.signal).catch(() => undefined);

              if (current?.status === "suspended") {
                return {
                  reference: input.sandbox.reference ?? makeSandboxRef(id),
                  preserve: "filesystem+memory",
                  processes: "preserved",
                  connections: "dropped",
                  observation: toSandboxInfo(current, input.sandbox.reference),
                };
              }

              if (
                current === null ||
                current?.status === "terminated" ||
                current?.status === "errored"
              ) {
                heldSandboxes.delete(id);

                return ctx.unknown(`Render sandbox ${id} ended while suspending`);
              }

              await sleep(pollMs, ctx.signal);
            }

            return ctx.pending(token, { pollAfterMs: pollMs });
          },
          async observe(attempt, ctx) {
            const parsed = LifecycleToken.safeParse(attempt.token);

            if (!parsed.success || parsed.data.action !== "suspend")
              return ctx.unknown("Render suspend identity is unavailable");

            const current = await getScopedSandbox(parsed.data.id, ctx.signal);

            if (!current) return ctx.unknown(`Render sandbox ${parsed.data.id} was not found`);

            if (current.status === "suspended") {
              heldSandboxes.add(current.id);

              return {
                reference: attempt.sandbox?.reference ?? makeSandboxRef(current.id),
                preserve: "filesystem+memory",
                processes: "preserved",
                connections: "dropped",
                observation: toSandboxInfo(current, attempt.sandbox?.reference),
              };
            }

            if (current.status === "suspending") {
              heldSandboxes.add(current.id);

              return ctx.pending(parsed.data, { pollAfterMs: pollMs });
            }

            return ctx.unknown(`Render sandbox ${current.id} is in state ${current.status}`);
          },
        },

        resume: {
          recovery: { version: 1, token: LifecycleToken },
          async prepare(input, ctx) {
            const id = checkSandboxRef(input.sandbox);
            const current = await getScopedSandbox(id, ctx.signal);

            if (!current) throw new AdapterError("NOT_FOUND", `Render sandbox ${id} was not found`);

            if (current.status !== "suspended" && current.status !== "running")
              throw new AdapterError(
                "CONFLICT",
                `Render sandbox ${id} cannot be resumed from state ${current.status}`,
              );

            return {
              ...input,
              intent: { action: "resume" as const },
            };
          },
          async submit(input, ctx) {
            const id = checkSandboxRef(input.sandbox);
            const token = { id, action: "resume" as const };
            await ctx.checkpoint(token);

            // Render resumes a suspended sandbox on the next connection.
            try {
              await render.sandboxes.exec(id, "true", ownerId, ctx.signal).result();
            } catch (error) {
              const mapped = mapRenderError(error, `Could not resume Render sandbox ${id}`);

              return mapped.refusedBeforeEffect
                ? ctx.reject(mapped.error.code, mapped.error.message)
                : ctx.pending(token, { pollAfterMs: pollMs });
            }

            const current = await getScopedSandbox(id, ctx.signal);

            if (current?.status === "running") {
              heldSandboxes.delete(id);

              return {
                reference: input.sandbox.reference ?? makeSandboxRef(id),
                execution: "resumed" as const,
                executionIdentity: {
                  status: "unknown" as const,
                  reason: "Render does not expose a separate execution identity",
                },
                connections: "dropped" as const,
                observation: toSandboxInfo(current, input.sandbox.reference),
              };
            }

            return ctx.pending(token, { pollAfterMs: pollMs });
          },
          async observe(attempt, ctx) {
            const parsed = LifecycleToken.safeParse(attempt.token);

            if (!parsed.success || parsed.data.action !== "resume")
              return ctx.unknown("Render resume identity is unavailable");

            const current = await getScopedSandbox(parsed.data.id, ctx.signal);

            if (!current) return ctx.unknown(`Render sandbox ${parsed.data.id} was not found`);

            if (current.status === "running") {
              heldSandboxes.delete(current.id);

              return {
                reference: attempt.sandbox?.reference ?? makeSandboxRef(current.id),
                execution: "resumed" as const,
                executionIdentity: {
                  status: "unknown" as const,
                  reason: "Render does not expose a separate execution identity",
                },
                connections: "dropped" as const,
                observation: toSandboxInfo(current, attempt.sandbox?.reference),
              };
            }

            if (current.status === "resuming")
              return ctx.pending(parsed.data, { pollAfterMs: pollMs });

            return ctx.unknown(`Render sandbox ${current.id} is in state ${current.status}`);
          },
        },

        snapshotProfiles: async () => snapshotSupport,

        async resourceCapabilities() {
          return {
            restore: { status: "supported", value: restoreSupport },
            volumes: {
              status: "unsupported",
              reason: "Render shared filesystems are alpha with no delete API",
            },
            mounts: {
              status: "unsupported",
              reason: "Render shared filesystems are alpha with no delete API",
            },
          };
        },

        snapshotCapture: {
          recovery: { version: 1, token: CaptureToken },
          async prepare(input, ctx) {
            const id = checkSandboxRef(input.sandbox);
            const current = await getScopedSandbox(id, ctx.signal);

            if (!current) throw new AdapterError("NOT_FOUND", `Render sandbox ${id} was not found`);

            const plan = resolveSnapshot(
              snapshotSupport,
              input.request,
              mapSandboxState(current.status),
            );

            if (plan.status !== "supported") throw new AdapterError("UNSUPPORTED", plan.reason);

            if (input.request.retention?.cleanupAfterSeconds !== undefined)
              throw new AdapterError(
                "UNSUPPORTED",
                "Render snapshots do not support scheduled cleanupAfterSeconds via this adapter",
              );

            return {
              ...input,
              expectation: { profile: plan.value.profile, sourceState: plan.value.sourceState },
            };
          },
          async submit(input, ctx) {
            const sourceSandboxId = checkSandboxRef(input.sandbox);

            const kind =
              input.expectation?.profile.id === "runtime"
                ? ("runtime" as const)
                : ("filesystem" as const);

            let created: RenderSnapshot;

            try {
              created = await render.sandboxes.snapshots.create({
                sandboxId: sourceSandboxId,
                kind,
                ownerId,
              });
            } catch (error) {
              const mapped = mapRenderError(error, "Render snapshot capture was not confirmed");

              return mapped.refusedBeforeEffect
                ? ctx.reject(mapped.error.code, mapped.error.message)
                : ctx.unknown(mapped.error.message);
            }

            const token: z.output<typeof CaptureToken> = {
              id: created.id,
              sandboxGroupId: created.sandboxGroupId,
              sourceSandboxId,
              kind,
            };

            await ctx.checkpoint(token);

            const deadline = Date.now() + settleMs;

            while (!ctx.signal.aborted && Date.now() < deadline) {
              let snap: RenderSnapshot;

              try {
                snap = await render.sandboxes.snapshots.get(
                  { sandboxGroupId: token.sandboxGroupId, snapshotId: token.id, ownerId },
                  ctx.signal,
                );
              } catch {
                return ctx.pending(token, { pollAfterMs: pollMs });
              }

              if (snap.status === "available") {
                const profile = snapshotProfileByKind[token.kind];
                const ref = makeSnapshotRef(snap.id, "verified-created");

                return {
                  snapshot: toSnapshotInfo(snap, ref),
                  capture: {
                    preserve: profile.preserve,
                    interruption: profile.interruption,
                    restoreExecution: profile.restoreExecution,
                  },
                  source: {
                    state: "running",
                    connections: profile.connections,
                    observedAt: new Date().toISOString(),
                  },
                  retainedResources: [ref],
                } satisfies SnapshotCaptureValue;
              }

              if (snap.status === "failed")
                return ctx.unknown(snap.error ?? `Render snapshot ${snap.id} failed`);

              await sleep(pollMs, ctx.signal);
            }

            return ctx.pending(token, { pollAfterMs: pollMs });
          },
          async observe(attempt, ctx) {
            const parsed = CaptureToken.safeParse(attempt.token);

            if (!parsed.success)
              return ctx.unknown("Render snapshot capture identity is unavailable; do not replay");

            let snap: RenderSnapshot;

            try {
              snap = await render.sandboxes.snapshots.get(
                {
                  sandboxGroupId: parsed.data.sandboxGroupId,
                  snapshotId: parsed.data.id,
                  ownerId,
                },
                ctx.signal,
              );
            } catch (error) {
              if (isNotFoundError(error))
                return ctx.unknown(`Render snapshot ${parsed.data.id} was not found`);

              return ctx.pending(parsed.data, { pollAfterMs: pollMs });
            }

            if (snap.status === "available") {
              const profile = snapshotProfileByKind[parsed.data.kind];
              const ref = makeSnapshotRef(snap.id, "verified-created");

              return {
                snapshot: toSnapshotInfo(snap, ref),
                capture: {
                  preserve: profile.preserve,
                  interruption: profile.interruption,
                  restoreExecution: profile.restoreExecution,
                },
                source: {
                  state: "running",
                  connections: profile.connections,
                  observedAt: new Date().toISOString(),
                },
                retainedResources: [ref],
              } satisfies SnapshotCaptureValue;
            }

            if (snap.status === "creating")
              return ctx.pending(parsed.data, { pollAfterMs: pollMs });

            return ctx.unknown(snap.error ?? `Render snapshot ${snap.id} failed`);
          },
        },

        snapshotRestore: {
          recovery: { version: 1, token: CreateToken },
          options: {
            env: true,
            lifetime: { minSeconds: MIN_LIFETIME_SECONDS, maxSeconds: MAX_LIFETIME_SECONDS },
          },
          async prepare(input, ctx) {
            assertResourceScope(input.snapshot, { provider: "render", scope });

            if (!SnapshotId.safeParse(input.snapshot.nativeId).success)
              throw new AdapterError("INVALID_ARGUMENT", "Invalid Render snapshot ID");

            if (input.request.resources || input.request.mounts?.length)
              throw new AdapterError(
                "UNSUPPORTED",
                "Render snapshot restore does not accept per-restore resources or mounts",
              );

            if (!networkPolicies.includes(input.request.networkPolicy))
              throw new AdapterError(
                "UNSUPPORTED",
                `Render connection does not allow network policy "${input.request.networkPolicy}"`,
              );

            checkEnv(input.request.env);

            try {
              const snap = await render.sandboxes.snapshots.get(
                { sandboxGroupId, snapshotId: input.snapshot.nativeId, ownerId },
                ctx.signal,
              );

              if (snap.status !== "available")
                throw new AdapterError(
                  "CONFLICT",
                  `Render snapshot ${snap.id} is ${snap.status}, not available`,
                );

              if (snap.kind === "runtime" && snap.plan !== selectedPlan.plan)
                throw new AdapterError(
                  "INVALID_ARGUMENT",
                  `Runtime snapshot ${snap.id} requires plan ${snap.plan}, but adapter is configured for ${selectedPlan.plan}`,
                );
            } catch (error) {
              throw mapRenderError(error, "Could not verify Render snapshot for restore").error;
            }

            return input;
          },
          async submit(input, ctx) {
            const renderNetwork = toRenderNetworkPolicy(
              input.request.networkPolicy,
              config.allowlist,
            );

            const effectiveLifetime = input.request.lifetimeSeconds ?? lifetimeSeconds;

            let created: RenderSandbox;

            try {
              const restoreInput: Parameters<typeof render.sandboxes.create>[0] = {
                ownerId,
                sandboxGroupId,
                snapshotId: input.snapshot.nativeId,
                plan: selectedPlan.plan,
                networkPolicy: renderNetwork,
                timeoutSeconds: effectiveLifetime,
                idleTimeoutSeconds: idleSeconds ?? 0,
              };

              if (input.request.env) restoreInput.env = input.request.env;

              if (configuredPorts) restoreInput.exposePorts = configuredPorts;

              created = await render.sandboxes.create(restoreInput);
            } catch (error) {
              const mapped = mapRenderError(error, "Render snapshot restore was not confirmed");

              return mapped.refusedBeforeEffect
                ? ctx.reject(mapped.error.code, mapped.error.message)
                : ctx.unknown(mapped.error.message);
            }

            const token: z.output<typeof CreateToken> = {
              id: created.id,
              networkPolicy: input.request.networkPolicy,
            };

            if (config.allowlist) token.allowlist = config.allowlist;

            await ctx.checkpoint(token);

            const settled = await waitForSandboxRunning(
              created.id,
              input.request.networkPolicy,
              config.allowlist,
              { operation: ctx.operationId, submission: ctx.submissionId },
              ctx.signal,
            );

            if (settled.kind === "ready") return settled.value;

            if (settled.kind === "failed") return ctx.unknown(settled.reason);

            return ctx.pending(token, { pollAfterMs: pollMs });
          },
          async observe(attempt, ctx) {
            const parsed = CreateToken.safeParse(attempt.token);

            if (!parsed.success)
              return ctx.unknown("Render restore identity is unavailable; do not replay");

            const current = await getScopedSandbox(parsed.data.id, ctx.signal);

            if (!current)
              return ctx.unknown(`Render restored sandbox ${parsed.data.id} was not found`);

            if (current.status === "running") {
              if (
                !networkPolicyMatches(
                  current.networkPolicy,
                  parsed.data.networkPolicy,
                  parsed.data.allowlist,
                )
              )
                return ctx.unknown(
                  `Render restored sandbox ${current.id} network policy did not match requested ${parsed.data.networkPolicy}`,
                );

              return {
                id: current.id,
                reference: makeSandboxRef(current.id, {
                  operation: attempt.operationId,
                  submission: attempt.submissionId,
                }),
                state: "running",
              };
            }

            if (current.status === "creating")
              return ctx.pending(parsed.data, { pollAfterMs: pollMs });

            return ctx.unknown(`Render restored sandbox ${current.id} is ${current.status}`);
          },
        },

        async snapshotInspect(ref, ctx) {
          assertResourceScope(ref, { provider: "render", scope });

          if (ref.kind !== "snapshot" || !SnapshotId.safeParse(ref.nativeId).success)
            throw new AdapterError("INVALID_ARGUMENT", "Invalid Render snapshot reference");

          try {
            const snap = await render.sandboxes.snapshots.get(
              { sandboxGroupId, snapshotId: ref.nativeId, ownerId },
              ctx.signal,
            );

            // SAFETY: ref.kind === "snapshot" was checked above.
            return toSnapshotInfo(snap, ref as ResourceReference<"snapshot">);
          } catch (error) {
            throw mapRenderError(error, `Could not inspect Render snapshot ${ref.nativeId}`).error;
          }
        },

        snapshotListCoverage: "provider-scope",

        async snapshotList(input, _ctx) {
          try {
            const limit = Math.min(Math.max(1, input.limit), 100);

            const page = await render.sandboxes.snapshots.list({
              sandboxGroupId,
              ownerId,
              cursor: input.cursor,
              limit,
            });

            const items = page.map(({ snapshot }) => toSnapshotInfo(snapshot));
            const nextCursor = page.length >= limit ? page.at(-1)?.cursor : undefined;

            return nextCursor
              ? { items, coverage: "provider-scope" as const, nextCursor }
              : { items, coverage: "provider-scope" as const };
          } catch (error) {
            throw mapRenderError(error, "Could not list Render snapshots").error;
          }
        },

        snapshotDelete: {
          async prepare(ref) {
            assertResourceScope(ref, { provider: "render", scope });

            if (ref.kind !== "snapshot" || !SnapshotId.safeParse(ref.nativeId).success)
              throw new AdapterError("INVALID_ARGUMENT", "Invalid Render snapshot reference");

            return ref;
          },
          async submit(ref, ctx) {
            try {
              await render.sandboxes.snapshots.delete({
                sandboxGroupId,
                snapshotId: ref.nativeId,
                ownerId,
              });

              return { deleted: true as const, reference: ref };
            } catch (error) {
              if (isNotFoundError(error)) return { deleted: true as const, reference: ref };

              const mapped = mapRenderError(
                error,
                `Could not delete Render snapshot ${ref.nativeId}`,
              );

              return mapped.refusedBeforeEffect
                ? ctx.reject(mapped.error.code, mapped.error.message)
                : ctx.unknown(mapped.error.message);
            }
          },
        },

        imageBuild: {
          recovery: { version: 1, token: ImageToken },
          async prepare(input) {
            if (!input.source.value.trim() || input.source.value.length > 1024)
              throw new AdapterError("INVALID_ARGUMENT", "Invalid OCI image reference");

            return input;
          },
          async submit(input, ctx) {
            let imported: RenderImage;

            try {
              imported = await render.sandboxes.images.import({
                sandboxGroupId,
                name: imageNameForImport(ctx.submissionId),
                source: input.source.value,
              });
            } catch (error) {
              const mapped = mapRenderError(error, "Render OCI image import was not confirmed");

              return mapped.refusedBeforeEffect
                ? ctx.reject(mapped.error.code, mapped.error.message)
                : ctx.unknown(mapped.error.message);
            }

            const token: z.output<typeof ImageToken> = {
              id: imported.id,
              sandboxGroupId: imported.sandboxGroupId,
              source: input.source.value,
            };

            await ctx.checkpoint(token);

            const deadline = Date.now() + settleMs;

            while (!ctx.signal.aborted && Date.now() < deadline) {
              let current: RenderImage;

              try {
                current = await render.sandboxes.images.get(
                  { sandboxGroupId: token.sandboxGroupId, imageId: token.id },
                  ctx.signal,
                );
              } catch {
                return ctx.pending(token, { pollAfterMs: pollMs });
              }

              if (current.status === "succeeded") {
                const ref = makeImageRef(current.id, "unknown");

                return {
                  preparedId: current.id,
                  image: ref,
                  retainedResources: [
                    {
                      kind: "image",
                      id: current.id,
                      ownership: "unknown",
                      cleanup: "manual",
                    },
                  ],
                };
              }

              if (current.status === "failed")
                return ctx.unknown(
                  current.failureReason ?? `Render image import ${current.id} failed`,
                );

              await sleep(pollMs, ctx.signal);
            }

            return ctx.pending(token, { pollAfterMs: pollMs });
          },
          async observe(attempt, ctx) {
            const parsed = ImageToken.safeParse(attempt.token);

            if (!parsed.success)
              return ctx.unknown("Render image import identity is unavailable; do not replay");

            let current: RenderImage;

            try {
              current = await render.sandboxes.images.get(
                { sandboxGroupId: parsed.data.sandboxGroupId, imageId: parsed.data.id },
                ctx.signal,
              );
            } catch (error) {
              if (isNotFoundError(error))
                return ctx.unknown(`Render image ${parsed.data.id} was not found`);

              return ctx.pending(parsed.data, { pollAfterMs: pollMs });
            }

            if (current.status === "succeeded") {
              const ref = makeImageRef(current.id, "unknown");

              return {
                preparedId: current.id,
                image: ref,
                retainedResources: [
                  {
                    kind: "image",
                    id: current.id,
                    ownership: "unknown",
                    cleanup: "manual",
                  },
                ],
              };
            }

            if (current.status === "pending" || current.status === "running")
              return ctx.pending(parsed.data, { pollAfterMs: pollMs });

            return ctx.unknown(current.failureReason ?? `Render image ${current.id} failed`);
          },
        },

        async imageInspect(ref, ctx) {
          assertResourceScope(ref, { provider: "render", scope });

          if (ref.kind !== "image" || !ImageId.safeParse(ref.nativeId).success)
            throw new AdapterError("INVALID_ARGUMENT", "Invalid Render image reference");

          try {
            const img = await render.sandboxes.images.get(
              { sandboxGroupId, imageId: ref.nativeId },
              ctx.signal,
            );

            // SAFETY: ref.kind === "image" was checked above.
            return toImageInfo(img, ref as ResourceReference<"image">);
          } catch (error) {
            throw mapRenderError(error, `Could not inspect Render image ${ref.nativeId}`).error;
          }
        },

        imageListCoverage: "provider-scope",

        async imageList(input, _ctx) {
          try {
            const limit = Math.min(Math.max(1, input.limit), 100);

            const page = await render.sandboxes.images.list({
              sandboxGroupId,
              cursor: input.cursor,
              limit,
            });

            const items = page.map(({ image }) => toImageInfo(image));
            const nextCursor = page.length >= limit ? page.at(-1)?.cursor : undefined;

            return nextCursor
              ? { items, coverage: "provider-scope" as const, nextCursor }
              : { items, coverage: "provider-scope" as const };
          } catch (error) {
            throw mapRenderError(error, "Could not list Render images").error;
          }
        },

        imageDelete: {
          async prepare(ref) {
            assertResourceScope(ref, { provider: "render", scope });

            if (ref.kind !== "image" || !ImageId.safeParse(ref.nativeId).success)
              throw new AdapterError("INVALID_ARGUMENT", "Invalid Render image reference");

            return ref;
          },
          async submit(ref, ctx) {
            try {
              await render.sandboxes.images.delete({
                sandboxGroupId,
                imageId: ref.nativeId,
              });

              return { deleted: true as const, reference: ref };
            } catch (error) {
              if (isNotFoundError(error)) return { deleted: true as const, reference: ref };

              const mapped = mapRenderError(error, `Could not delete Render image ${ref.nativeId}`);

              return mapped.refusedBeforeEffect
                ? ctx.reject(mapped.error.code, mapped.error.message)
                : ctx.unknown(mapped.error.message);
            }
          },
        },
      };
    },
  });
}

export const renderAdapter = createRenderAdapter();
