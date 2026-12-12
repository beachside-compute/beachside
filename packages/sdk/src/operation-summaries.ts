import { AsyncLocalStorage } from "node:async_hooks";
import packageMetadata from "../package.json";
import { providerLabel } from "./provider-labels";
import { cloudReportingDisabledReason, parseTraceEnvValue } from "./trace";

export type OperationSummaryPhase = "prepare" | "submit" | "wait" | "observe";

export type OperationSummaryPhaseDurations = {
  prepare?: number;
  submit?: number;
  wait?: number;
  observe?: number;
};

export type OperationSummaryOutcome = "success" | "error" | "cancelled" | "unknown";

export type OperationSummarySetupCache = "hit" | "miss" | "none";

export type OperationSummaryClient = {
  kind: "sdk" | "cli";
  version: string;
};

export type OperationSummary = {
  at: string;
  name: string;
  type: string;
  mode: string;
  provider: string;
  region?: string;
  vcpus?: number;
  memoryMiB?: number;
  outcome: OperationSummaryOutcome;
  errorCode?: string;
  durationMs: number;
  phases: OperationSummaryPhaseDurations;
  sandbox?: string;
  setupCache?: OperationSummarySetupCache;
  client: OperationSummaryClient;
};

export type OperationSummaryInput = {
  at?: string;
  name: string;
  type?: string;
  mode?: string;
  provider: string;
  region?: string;
  vcpus?: number;
  memoryMiB?: number;
  outcome: OperationSummaryOutcome;
  errorCode?: string;
  durationMs: number;
  phases?: OperationSummaryPhaseDurations;
  sandbox?: string;
  setupCache?: OperationSummarySetupCache;
  client?: OperationSummaryClient;
};

export type OperationContextHint = {
  sandboxId?: string;
  setupCache?: OperationSummarySetupCache;
};

export const DEFAULT_SUMMARY_FLUSH_COUNT = 100;
export const DEFAULT_SUMMARY_FLUSH_INTERVAL_MS = 10_000;
export const MAX_SUMMARY_BATCH_ITEMS = 500;
export const MAX_SUMMARY_BATCH_BYTES = 256 * 1024;
export const MAX_SUMMARY_QUEUE_SIZE = 2048;
export const DEFAULT_SUMMARY_TIMEOUT_MS = 5000;
export const MAX_OPERATION_DURATION_MS = 86_400_000;

export const ALLOWED_ERROR_CODES: ReadonlySet<string> = new Set([
  "CREDENTIAL_REVOCATION_FAILED",
  "INVALID_ARGUMENT",
  "INVALID_RESPONSE",
  "UNSUPPORTED",
  "UNAVAILABLE",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "CLOUD_REFUSED",
  "LIMIT_REACHED",
  "CONFLICT",
  "NOT_FOUND",
  "CAPACITY",
  "RATE_LIMIT",
  "INPUT_CAPACITY",
  "OUTPUT_CAPACITY",
  "OUTPUT_UNAVAILABLE",
  "INVOCATION_EXPIRED",
  "CLIENT_CLOSED",
  "WAIT_ABORTED",
  "OUTCOME_UNKNOWN",
  "CLOUD_WRITE_FAILED",
  "REFERENCE_SAVE_FAILED",
  "SANDBOX_CLEANUP_FAILED",
  "SETUP_FAILED",
  "SOURCE_RESTART_FAILED",
  "NONZERO_EXIT",
  "EXIT_STATUS_UNKNOWN",
  "TIMEOUT",
  "HTTP_ERROR",
  "OPERATION_FAILED",
  "INTERNAL",
]);

export const ALLOWED_OPERATION_NAMES: ReadonlySet<string> = new Set([
  "beachside.capabilities",
  "beachside.close",
  "beachside.connect",
  "beachside.credentials.acquire",
  "beachside.credentials.renew",
  "beachside.credentials.revoke",
  "beachside.exec",
  "beachside.exec.submit",
  "beachside.file.copy",
  "beachside.file.exists",
  "beachside.file.list",
  "beachside.file.mkdir",
  "beachside.file.move",
  "beachside.file.read",
  "beachside.file.read_directory",
  "beachside.file.read_stream",
  "beachside.file.remove",
  "beachside.file.stat",
  "beachside.file.write",
  "beachside.file.write_stream",
  "beachside.image.build",
  "beachside.image.delete",
  "beachside.image.get",
  "beachside.image.inspect",
  "beachside.image.list",
  "beachside.image.submit_build",
  "beachside.image.submit_delete",
  "beachside.operation.continue",
  "beachside.operation.observe",
  "beachside.operation.recover",
  "beachside.operation.wait",
  "beachside.process.disconnect",
  "beachside.process.reopen",
  "beachside.process.signal",
  "beachside.process.start",
  "beachside.process.status",
  "beachside.process.terminate",
  "beachside.process.wait",
  "beachside.sandbox.check_create",
  "beachside.sandbox.create",
  "beachside.sandbox.destroy",
  "beachside.sandbox.fork",
  "beachside.sandbox.fork.check",
  "beachside.sandbox.get",
  "beachside.sandbox.inspect",
  "beachside.sandbox.inventory",
  "beachside.sandbox.list",
  "beachside.sandbox.preview",
  "beachside.sandbox.renew",
  "beachside.sandbox.resume",
  "beachside.sandbox.run_setup",
  "beachside.sandbox.snapshot",
  "beachside.sandbox.ssh_target",
  "beachside.sandbox.submit_create",
  "beachside.sandbox.submit_destroy",
  "beachside.sandbox.submit_fork",
  "beachside.sandbox.submit_renew",
  "beachside.sandbox.submit_resume",
  "beachside.sandbox.submit_snapshot",
  "beachside.sandbox.submit_suspend",
  "beachside.sandbox.suspend",
  "beachside.sandbox.with",
  "beachside.snapshot.check",
  "beachside.snapshot.delete",
  "beachside.snapshot.get",
  "beachside.snapshot.inspect",
  "beachside.snapshot.list",
  "beachside.snapshot.restore",
  "beachside.snapshot.submit_delete",
  "beachside.snapshot.submit_restore",
  "beachside.terminal.disconnect",
  "beachside.terminal.reopen",
  "beachside.terminal.signal",
  "beachside.terminal.start",
  "beachside.terminal.status",
  "beachside.terminal.terminate",
  "beachside.terminal.wait",
  "beachside.volume.create",
  "beachside.volume.delete",
  "beachside.volume.get",
  "beachside.volume.inspect",
  "beachside.volume.list",
  "beachside.volume.submit_create",
  "beachside.volume.submit_delete",
]);

export const ALLOWED_OPERATION_TYPES: ReadonlySet<string> = new Set([
  "create",
  "exec",
  "destroy",
  "file_write",
  "file_mkdir",
  "file_remove",
  "image_build",
  "image_delete",
  "sandbox",
  "sandbox_suspend",
  "sandbox_resume",
  "sandbox_renew",
  "snapshot_capture",
  "snapshot_restore",
  "sandbox_fork",
  "snapshot_delete",
  "volume_create",
  "volume_delete",
  ...[...ALLOWED_OPERATION_NAMES].map((name) => name.replace(/^beachside\./, "")),
]);

const ALLOWED_MODES: ReadonlySet<string> = new Set(["direct"]);

const ALLOWED_OUTCOMES: ReadonlySet<OperationSummaryOutcome> = new Set([
  "success",
  "error",
  "cancelled",
  "unknown",
]);

const CLOUD_SANDBOX_ID_PATTERN = /^sbx_[0-9a-zA-Z_-]{16,32}$/;
const REGION_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;

const MAX_VCPUS = 4096;
const MAX_MEMORY_MIB = 64 * 1024 * 1024;

const operationContextStorage = new AsyncLocalStorage<OperationContextHint>();

/** Run `fn` with bounded operation context hints (e.g. CLI create sandboxId / setupCache). */
export function withOperationContext<T>(hint: OperationContextHint, fn: () => T): T {
  const previous = operationContextStorage.getStore();

  const merged: OperationContextHint = {
    ...(previous?.sandboxId && { sandboxId: previous.sandboxId }),
    ...(previous?.setupCache && { setupCache: previous.setupCache }),
    ...(hint.sandboxId && { sandboxId: hint.sandboxId }),
    ...(hint.setupCache && { setupCache: hint.setupCache }),
  };

  return operationContextStorage.run(merged, fn);
}

/** Active operation context hint from an enclosing `withOperationContext` call, if any. */
export function activeOperationContext(): OperationContextHint | undefined {
  return operationContextStorage.getStore();
}

export function sanitizeRegion(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();

  if (!trimmed || !REGION_PATTERN.test(trimmed)) return undefined;

  return trimmed;
}

export function sanitizeVcpus(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0 || value > MAX_VCPUS)
    return undefined;

  return value;
}

export function sanitizeMemoryMiB(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isSafeInteger(value) || value <= 0 || value > MAX_MEMORY_MIB)
    return undefined;

  return value;
}

export function sanitizeSetupCache(
  value: string | undefined,
): OperationSummarySetupCache | undefined {
  if (value === "hit" || value === "miss" || value === "none") return value;

  return undefined;
}

export function sanitizeCloudSandboxId(value: string | undefined): string | undefined {
  return value && CLOUD_SANDBOX_ID_PATTERN.test(value) ? value : undefined;
}

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;

  return Math.min(MAX_OPERATION_DURATION_MS, Math.round(value * 100) / 100);
}

function sanitizeClient(client: OperationSummaryClient | undefined): OperationSummaryClient {
  const kind = client?.kind === "cli" ? "cli" : "sdk";
  const rawVersion = client?.version?.trim();

  const version =
    rawVersion && VERSION_PATTERN.test(rawVersion) ? rawVersion : packageMetadata.version;

  return { kind, version };
}

function sanitizePhases(
  phases: OperationSummaryPhaseDurations | undefined,
): OperationSummaryPhaseDurations {
  const result: OperationSummaryPhaseDurations = {};

  if (!phases) return result;

  if (phases.prepare !== undefined && Number.isFinite(phases.prepare) && phases.prepare >= 0)
    result.prepare = roundMs(phases.prepare);

  if (phases.submit !== undefined && Number.isFinite(phases.submit) && phases.submit >= 0)
    result.submit = roundMs(phases.submit);

  if (phases.wait !== undefined && Number.isFinite(phases.wait) && phases.wait >= 0)
    result.wait = roundMs(phases.wait);

  if (phases.observe !== undefined && Number.isFinite(phases.observe) && phases.observe >= 0)
    result.observe = roundMs(phases.observe);

  return result;
}

/** Build a strictly bounded, allowlisted `OperationSummary` with no sensitive or unbounded fields. */
export function buildOperationSummary(input: OperationSummaryInput): OperationSummary {
  const name = ALLOWED_OPERATION_NAMES.has(input.name) ? input.name : "other";
  const rawType = input.type ?? input.name.replace(/^beachside\./, "");
  const type = ALLOWED_OPERATION_TYPES.has(rawType) ? rawType : "other";
  const mode = input.mode && ALLOWED_MODES.has(input.mode) ? input.mode : "direct";
  const provider = providerLabel(input.provider);

  const outcome: OperationSummaryOutcome = ALLOWED_OUTCOMES.has(input.outcome)
    ? input.outcome
    : "error";

  const errorCode =
    input.errorCode !== undefined
      ? ALLOWED_ERROR_CODES.has(input.errorCode)
        ? input.errorCode
        : "INTERNAL"
      : undefined;

  const region = sanitizeRegion(input.region);
  const vcpus = sanitizeVcpus(input.vcpus);
  const memoryMiB = sanitizeMemoryMiB(input.memoryMiB);
  const sandbox = sanitizeCloudSandboxId(input.sandbox);

  const allowSetupCache =
    name === "beachside.sandbox.create" ||
    type === "create" ||
    (name === "beachside.snapshot.restore" && input.setupCache !== undefined);

  const setupCache = allowSetupCache ? sanitizeSetupCache(input.setupCache) : undefined;

  const at =
    input.at !== undefined && !Number.isNaN(Date.parse(input.at))
      ? input.at
      : new Date().toISOString();

  return {
    at,
    name,
    type,
    mode,
    provider,
    ...(region !== undefined && { region }),
    ...(vcpus !== undefined && { vcpus }),
    ...(memoryMiB !== undefined && { memoryMiB }),
    outcome,
    ...(errorCode !== undefined && { errorCode }),
    durationMs: roundMs(input.durationMs),
    phases: sanitizePhases(input.phases),
    ...(sandbox !== undefined && { sandbox }),
    ...(setupCache !== undefined && { setupCache }),
    client: sanitizeClient(input.client),
  };
}

function readProcessEnv(): Record<string, string | undefined> {
  // SAFETY: `process` is absent outside Node-like runtimes, so it is read as optional.
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  );
}

export type OperationSummariesEnableOptions = {
  /** Fallback from local `beachside.json` (`cloud.operations`); overridden by env and explicit SDK options. */
  configOperations?: boolean;
};

/**
 * Whether operation summaries are enabled for a Cloud-connected client.
 * Defaults to ON when connected to Cloud; disabled by `cloud: false` or `BEACHSIDE_CLOUD_REPORTING=0`.
 * Precedence: explicit SDK option (`cloud.operations`) > `BEACHSIDE_CLOUD_OPERATIONS` env >
 * `beachside.json` `cloud.operations` (`options.configOperations`) > default `true`.
 */
export function isOperationSummariesEnabled(
  cloud: boolean | { operations?: boolean } | undefined,
  env: Readonly<Record<string, string | undefined>> = readProcessEnv(),
  options?: OperationSummariesEnableOptions,
): boolean {
  if (cloud === false) return false;

  if (cloudReportingDisabledReason(env)) return false;

  const explicit = cloud === undefined || cloud === true ? undefined : cloud.operations;

  if (explicit !== undefined) return explicit;

  const envValue = parseTraceEnvValue(env.BEACHSIDE_CLOUD_OPERATIONS);

  if (envValue !== undefined) return envValue;

  if (options?.configOperations !== undefined) return options.configOperations;

  return true;
}

type NodeProcessHooks = {
  on?: (event: string, listener: () => void) => void;
  off?: (event: string, listener: () => void) => void;
};

function processHooks(): NodeProcessHooks | undefined {
  // SAFETY: `process` is absent outside Node-like runtimes, so it is read as optional.
  return (globalThis as { process?: NodeProcessHooks }).process;
}

const pendingBatchers = new Set<OperationSummaryBatcher>();
let beforeExitAttached = false;

function handleBeforeExit(): void {
  for (const batcher of pendingBatchers) {
    batcher.flushOnExit();
  }
}

function trackPendingBatcher(batcher: OperationSummaryBatcher): void {
  pendingBatchers.add(batcher);

  if (!beforeExitAttached) {
    beforeExitAttached = true;
    processHooks()?.on?.("beforeExit", handleBeforeExit);
  }
}

function untrackPendingBatcher(batcher: OperationSummaryBatcher): void {
  pendingBatchers.delete(batcher);

  if (beforeExitAttached && pendingBatchers.size === 0) {
    beforeExitAttached = false;
    processHooks()?.off?.("beforeExit", handleBeforeExit);
  }
}

const textEncoder = new TextEncoder();
const ENVELOPE_OVERHEAD_BYTES = textEncoder.encode('{"operations":[]}').byteLength;

export interface OperationSummaryBatcherOptions {
  /** Fire-and-forget sender for a validated batch (`<= 500` items, `<= 256 KiB`). */
  send: (
    operations: readonly OperationSummary[],
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<void>;
  /** Client identity stamped onto summaries built for this batcher. */
  client?: OperationSummaryClient;
  /** Automatic flush threshold; defaults to 100 queued items. */
  flushCount?: number;
  /** Periodic flush interval in ms; defaults to 10_000 (10 seconds). */
  flushIntervalMs?: number;
  /** Per-request timeout in ms; defaults to 5000. */
  timeoutMs?: number;
  /** Maximum serialized JSON payload byte length per batch; defaults to 256 KiB. */
  maxBatchBytes?: number;
  /** Maximum in-memory queue depth before dropping oldest; defaults to 2048. */
  maxQueueSize?: number;
}

/**
 * In-memory fire-and-forget batcher for Beachside Cloud operation summaries.
 * Flushes every 10 seconds (unref'd timer), at 100 queued items, and on clean exit/dispose.
 * Never retries, never blocks operations, and never throws to callers.
 */
export class OperationSummaryBatcher {
  readonly client: OperationSummaryClient;
  private readonly sendFn: OperationSummaryBatcherOptions["send"];
  private readonly flushCount: number;
  private readonly flushIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly maxBatchBytes: number;
  private readonly maxQueueSize: number;
  private readonly queue: OperationSummary[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private inFlightController: AbortController | undefined;
  private pendingFlush = false;
  private disposed = false;
  private exiting = false;

  constructor(options: OperationSummaryBatcherOptions) {
    this.sendFn = options.send;
    this.client = sanitizeClient(options.client);
    this.flushCount = Math.max(
      1,
      Math.min(MAX_SUMMARY_BATCH_ITEMS, options.flushCount ?? DEFAULT_SUMMARY_FLUSH_COUNT),
    );
    this.flushIntervalMs = Math.max(
      10,
      options.flushIntervalMs ?? DEFAULT_SUMMARY_FLUSH_INTERVAL_MS,
    );
    this.timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS);
    this.maxBatchBytes = Math.max(1024, options.maxBatchBytes ?? MAX_SUMMARY_BATCH_BYTES);
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? MAX_SUMMARY_QUEUE_SIZE);
  }

  /** Number of summaries currently queued waiting for flush. */
  get pendingCount(): number {
    return this.queue.length;
  }

  /** Enqueue one completed operation summary; never blocks or throws. */
  record(input: OperationSummaryInput): void {
    if (this.disposed) return;

    try {
      const summary = buildOperationSummary({
        ...input,
        client: input.client ?? this.client,
      });

      if (this.queue.length >= this.maxQueueSize) this.queue.shift();
      this.queue.push(summary);
      trackPendingBatcher(this);

      if (this.queue.length >= this.flushCount) {
        void this.flush();

        return;
      }

      this.armTimer();
    } catch {
      // Fire-and-forget: summary recording never throws or disrupts SDK operations.
    }
  }

  /** Flush all queued summaries; never retries and never throws. */
  flush(): Promise<void> {
    this.clearTimer();

    if (this.queue.length === 0) {
      const current = this.inFlight;

      return current
        ? current.then(() => (this.inFlight ? this.flush() : undefined))
        : Promise.resolve();
    }

    if (this.inFlight) {
      this.pendingFlush = true;
      const current = this.inFlight;

      return current.then(() =>
        this.queue.length > 0 || this.inFlight ? this.flush() : undefined,
      );
    }

    const work = this.drain().then(
      (aborted) => {
        this.inFlight = undefined;

        if (aborted) {
          this.pendingFlush = false;
          this.queue.length = 0;
          untrackPendingBatcher(this);

          return;
        }

        if (this.pendingFlush || this.queue.length >= this.flushCount) {
          this.pendingFlush = false;

          if (this.queue.length > 0) void this.flush();
          else untrackPendingBatcher(this);
        } else if (this.queue.length > 0 && (this.disposed || this.exiting)) {
          void this.flush();
        } else if (this.queue.length > 0) {
          this.armTimer();
        } else {
          untrackPendingBatcher(this);
        }
      },
      () => {
        this.inFlight = undefined;
        untrackPendingBatcher(this);
      },
    );

    this.inFlight = work;

    return work;
  }

  /** Flush queued summaries, waiting at most `maxWaitMs` so close/exit never hangs. */
  async flushBounded(maxWaitMs = 500): Promise<void> {
    if (this.queue.length === 0 && !this.inFlight) return;

    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(
        () => {
          this.pendingFlush = false;
          this.queue.length = 0;
          this.inFlightController?.abort();
          untrackPendingBatcher(this);
          resolve();
        },
        Math.max(0, maxWaitMs),
      );

      if (timer instanceof Object && "unref" in timer) timer.unref();
    });

    try {
      await Promise.race([this.flush(), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Triggered by the shared Node/Bun `beforeExit` hook for clean exit flushing. */
  flushOnExit(): void {
    this.exiting = true;
    this.clearTimer();

    if (this.queue.length > 0) void this.flush();
    else untrackPendingBatcher(this);
  }

  /** Stop timers and trigger a fire-and-forget flush of any remaining summaries. */
  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.clearTimer();
    }

    if (this.queue.length > 0) void this.flush();
    else untrackPendingBatcher(this);
  }

  private armTimer(): void {
    if (this.timer !== undefined) return;

    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.flushIntervalMs);

    // Never keep Node/Bun alive waiting on a periodic flush timer.
    if (this.timer instanceof Object && "unref" in this.timer) this.timer.unref();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private takeBatch(): OperationSummary[] {
    const batch: OperationSummary[] = [];
    let bytes = ENVELOPE_OVERHEAD_BYTES;

    while (this.queue.length > 0 && batch.length < MAX_SUMMARY_BATCH_ITEMS) {
      const next = this.queue[0]!;
      const itemBytes = textEncoder.encode(JSON.stringify(next)).byteLength;
      const commaBytes = batch.length > 0 ? 1 : 0;

      if (batch.length > 0 && bytes + commaBytes + itemBytes > this.maxBatchBytes) break;

      this.queue.shift();
      batch.push(next);
      bytes += commaBytes + itemBytes;
    }

    return batch;
  }

  private async drain(): Promise<boolean> {
    while (this.queue.length > 0) {
      const batch = this.takeBatch();

      if (batch.length === 0) break;

      const controller = new AbortController();
      this.inFlightController = controller;

      try {
        await this.sendFn(batch, { timeoutMs: this.timeoutMs, signal: controller.signal });
      } catch {
        // Fire-and-forget: never retry, never throw.
      } finally {
        if (this.inFlightController === controller) this.inFlightController = undefined;
      }

      if (controller.signal.aborted) return true;
    }

    return false;
  }
}
