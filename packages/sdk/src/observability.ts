import { AsyncLocalStorage } from "node:async_hooks";
import { certifiedRecoveryAvailable, certifiedOperationReference } from "./recovery-diagnostics";
import packageMetadata from "../package.json";
/* oxlint-disable anti-slop/no-runtime-typeof -- This bounded allowlist helper checks primitives in memory without serializing arbitrary values or allocating a schema per span. */
/* oxlint-disable anti-slop/no-unknown-returns -- The heterogeneous instance wrapper is internal and preserves the target method's existing generic return type. */
/* oxlint-disable anti-slop/no-unknown-parameters -- Telemetry boundaries accept arbitrary thrown values and heterogeneous SDK results without serializing them. */
import {
  context,
  trace,
  ProxyTracerProvider,
  ROOT_CONTEXT,
  SpanStatusCode,
  SpanKind,
  type Context,
  type Span,
  type SpanContext,
  type TracerProvider,
  type Attributes,
  metrics,
  type Counter,
  type Histogram,
  type MeterProvider,
  type UpDownCounter,
} from "@opentelemetry/api";
import {
  type BuiltInTracer,
  activeBuiltInContext,
  discardBuiltInSpan,
  withBuiltInContext,
} from "./builtin-tracer";
import {
  ALLOWED_ERROR_CODES,
  activeOperationContext,
  sanitizeCloudSandboxId,
  sanitizeMemoryMiB,
  sanitizeRegion,
  sanitizeSetupCache,
  sanitizeVcpus,
  type OperationSummaryBatcher,
  type OperationSummaryOutcome,
  type OperationSummaryPhase,
  type OperationSummaryPhaseDurations,
  type OperationSummarySetupCache,
} from "./operation-summaries";
import { BeachsideError, NonzeroExitError, NoExitCodeError } from "./resource";
import { providerLabel } from "./provider-labels";

export interface ObservabilityOptions {
  /** Omission uses the application provider. Beachside never owns provider shutdown. */
  tracing?: false | { tracerProvider?: TracerProvider };
  /**
   * Omission uses the application's global meter provider; `false` disables Beachside metrics.
   * Independent of tracing: either signal can be on without the other.
   */
  metrics?: false | { meterProvider?: MeterProvider };
}

interface Instruments {
  duration: Histogram;
  phase: Histogram;
  active: UpDownCounter;
  bytes: Counter;
}

// Seconds: sandbox calls range from millisecond file reads to multi-minute image builds.
const durationBuckets = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600,
];

// Keyed by provider so a global provider registered after connect still receives metrics.
const instrumentCache = new WeakMap<MeterProvider, Instruments>();

function instrumentsFor(provider: MeterProvider): Instruments {
  const cached = instrumentCache.get(provider);

  if (cached) return cached;
  const meter = provider.getMeter("beachside", packageMetadata.version);
  const advice = { explicitBucketBoundaries: durationBuckets };

  const created: Instruments = {
    duration: meter.createHistogram("beachside.operation.duration", {
      unit: "s",
      description: "Duration of public Beachside SDK calls.",
      advice,
    }),
    phase: meter.createHistogram("beachside.phase.duration", {
      unit: "s",
      description: "Duration of Beachside call phases: prepare, submit, wait and observe.",
      advice,
    }),
    active: meter.createUpDownCounter("beachside.operation.active", {
      unit: "{call}",
      description: "Public Beachside SDK calls in flight in this process.",
    }),
    bytes: meter.createCounter("beachside.file.bytes", {
      unit: "By",
      description: "Bytes moved by Beachside file reads and writes.",
    }),
  };

  instrumentCache.set(provider, created);

  return created;
}

export interface DiagnosticContext {
  errorCode?: string;
  effect?: "none" | "possible" | "applied" | "partial" | "unknown";
  operationId?: string;
  submissionId?: string;
  operationState?: "pending" | "completed" | "rejected" | "failed" | "unknown";
  recoveryAvailable: boolean;
  traceId?: string;
}

const recordedTraceIds = new WeakMap<object, string>();

export function noteTraceId(value: unknown, traceId: string | undefined): void {
  if (!traceId || !value || typeof value !== "object") return;

  if (!recordedTraceIds.has(value)) recordedTraceIds.set(value, traceId);
}

export function recordedTraceId(value: unknown): string | undefined {
  return value && typeof value === "object" ? recordedTraceIds.get(value) : undefined;
}

const retainedCounts = new WeakMap<object, number>();

export function noteRetainedResources<T extends object>(value: T, count: number): void {
  retainedCounts.set(value, Math.min(count, 100));
}

const operationFacts = new WeakMap<
  object,
  { state: NonNullable<DiagnosticContext["operationState"]>; effect: DiagnosticContext["effect"] }
>();

export function noteOperation<T extends object>(
  value: T,
  state: NonNullable<DiagnosticContext["operationState"]>,
  effect: DiagnosticContext["effect"],
): void {
  const facts = operationFacts.get(value);

  if (facts) {
    facts.state = state;
    facts.effect = effect;
  } else operationFacts.set(value, { state, effect });
}

const codes = ALLOWED_ERROR_CODES;

// Only Beachside-generated identities, never native locators, are eligible for telemetry.
export function safeIdentity(value: unknown): string | undefined {
  return typeof value === "string" && /^(sdk|op|sub)_[0-9a-f]{32}$/.test(value) ? value : undefined;
}

function safeCloudSandboxId(value: unknown): string | undefined {
  return typeof value === "string" ? sanitizeCloudSandboxId(value) : undefined;
}

/** Pure correlation data; the original handle/error retains recovery authority. */
export function diagnosticContext(value?: unknown): Readonly<DiagnosticContext> {
  const record: DiagnosticContext = { recoveryAvailable: false };

  try {
    if (value instanceof BeachsideError) {
      const code = Object.getOwnPropertyDescriptor(value, "code")?.value;
      const effect = Object.getOwnPropertyDescriptor(value, "effect")?.value;

      record.errorCode = typeof code === "string" && codes.has(code) ? code : "INTERNAL";

      if (
        effect === "none" ||
        effect === "possible" ||
        effect === "applied" ||
        effect === "partial" ||
        effect === "unknown"
      )
        record.effect = effect;

      if (code === "OUTCOME_UNKNOWN") record.operationState = "unknown";

      if (value instanceof NonzeroExitError || value instanceof NoExitCodeError)
        record.operationState = "completed";
    }

    if (value && typeof value === "object") {
      const state = operationFacts.get(value);

      if (state) {
        record.operationState = state.state;
        record.effect = state.effect;
      }

      // Data properties only: diagnostic collection never invokes application accessors.
      const ref =
        certifiedOperationReference(value) ??
        Object.getOwnPropertyDescriptor(value, "reference")?.value;

      if (ref && typeof ref === "object") {
        record.operationId = safeIdentity(
          Object.getOwnPropertyDescriptor(ref, "operationId")?.value,
        );
        record.submissionId = safeIdentity(
          Object.getOwnPropertyDescriptor(ref, "submissionId")?.value,
        );
        record.recoveryAvailable = certifiedRecoveryAvailable(ref);
      }
    }

    const traceId = recordedTraceId(value) ?? activeTraceId();

    if (traceId) record.traceId = traceId;
  } catch {
    // Malformed objects/getters are not a diagnostic failure path.
  }

  return Object.freeze(record);
}

function diagnosticAttributes(value: unknown): Attributes {
  const d = diagnosticContext(value);
  const attrs: Attributes = {};

  if (d.errorCode) attrs["beachside.error.code"] = d.errorCode;

  if (d.effect) attrs["beachside.effect"] = d.effect;

  if (d.operationId) attrs["beachside.operation.id"] = d.operationId;

  if (d.submissionId) attrs["beachside.submission.id"] = d.submissionId;

  if (d.operationState) attrs["beachside.operation.state"] = d.operationState;
  attrs["beachside.recovery.available"] = d.recoveryAvailable;

  if (value && typeof value === "object") {
    const retained = retainedCounts.get(value);

    if (retained !== undefined) attrs["beachside.retained_resource.count"] = retained;
  }

  return attrs;
}

/** W3C version 00 only; fixed size, no tracestate or baggage. */
export function parseTraceParent(value: unknown): SpanContext | undefined {
  if (typeof value !== "string" || value.length !== 55) return;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-(00|01)$/.exec(value);

  if (!match || /^0+$/.test(match[1]!) || /^0+$/.test(match[2]!)) return;

  return { traceId: match[1]!, spanId: match[2]!, traceFlags: Number(match[3]), isRemote: true };
}

function attempt<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}

export function activeTraceId(): string | undefined {
  return attempt(() => {
    const sc =
      trace.getSpanContext(activeBuiltInContext() ?? ROOT_CONTEXT) ??
      trace.getSpanContext(context.active());

    if (!sc || !trace.isSpanContextValid(sc)) return;

    return sc.traceId;
  });
}

export function activeTraceParent(): string | undefined {
  return attempt(() => {
    const sc =
      trace.getSpanContext(activeBuiltInContext() ?? ROOT_CONTEXT) ??
      trace.getSpanContext(context.active());

    if (!sc || !trace.isSpanContextValid(sc)) return;

    return `00-${sc.traceId}-${sc.spanId}-${sc.traceFlags & 1 ? "01" : "00"}`;
  });
}

function hasRegisteredGlobalTracerProvider(): boolean {
  const globalProvider = trace.getTracerProvider();

  if (globalProvider instanceof ProxyTracerProvider) {
    return globalProvider.getDelegateTracer("beachside", packageMetadata.version) !== undefined;
  }

  // SAFETY: Cross-instance ProxyTracerProvider exposes getDelegateTracer as an optional method.
  const maybeProxy = globalProvider as {
    getDelegateTracer?: (name: string, version?: string) => unknown;
  };

  if (typeof maybeProxy.getDelegateTracer === "function") {
    return maybeProxy.getDelegateTracer("beachside", packageMetadata.version) !== undefined;
  }

  return globalProvider.constructor?.name !== "NoopTracerProvider";
}

const operationKinds = new Set([
  "create",
  "exec",
  "destroy",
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
]);

function operationKind(value: unknown): string | undefined {
  return typeof value === "string" && operationKinds.has(value) ? value : undefined;
}

function identityKind(value: unknown): string | undefined {
  return attempt(() => {
    if (!value || typeof value !== "object") return;

    const reference =
      certifiedOperationReference(value) ??
      Object.getOwnPropertyDescriptor(value, "reference")?.value;

    if (!reference || typeof reference !== "object") return;

    return operationKind(Object.getOwnPropertyDescriptor(reference, "kind")?.value);
  });
}

const callTypes = {
  "beachside.sandbox.with": "sandbox",
  "beachside.sandbox.create": "create",
  "beachside.sandbox.submit_create": "create",
  "beachside.sandbox.check_create": "create",
  "beachside.exec": "exec",
  "beachside.exec.submit": "exec",
  "beachside.image.build": "image_build",
  "beachside.image.submit_build": "image_build",
  "beachside.image.delete": "image_delete",
  "beachside.image.submit_delete": "image_delete",
  "beachside.file.write": "file_write",
  "beachside.file.mkdir": "file_mkdir",
  "beachside.file.remove": "file_remove",
  "beachside.sandbox.destroy": "destroy",
  "beachside.sandbox.submit_destroy": "destroy",
  "beachside.sandbox.suspend": "sandbox_suspend",
  "beachside.sandbox.submit_suspend": "sandbox_suspend",
  "beachside.sandbox.resume": "sandbox_resume",
  "beachside.sandbox.submit_resume": "sandbox_resume",
  "beachside.sandbox.renew": "sandbox_renew",
  "beachside.sandbox.submit_renew": "sandbox_renew",
  "beachside.sandbox.snapshot": "snapshot_capture",
  "beachside.sandbox.submit_snapshot": "snapshot_capture",
  "beachside.sandbox.fork": "sandbox_fork",
  "beachside.sandbox.submit_fork": "sandbox_fork",
  "beachside.snapshot.restore": "snapshot_restore",
  "beachside.snapshot.submit_restore": "snapshot_restore",
  "beachside.snapshot.delete": "snapshot_delete",
  "beachside.snapshot.submit_delete": "snapshot_delete",
  "beachside.volume.create": "volume_create",
  "beachside.volume.submit_create": "volume_create",
  "beachside.volume.delete": "volume_delete",
  "beachside.volume.submit_delete": "volume_delete",
} as const satisfies Record<string, string>;

function callType(name: string): string | undefined {
  return Object.entries(callTypes).find(([call]) => call === name)?.[1];
}

export interface OperationMetadata {
  region?: string;
  vcpus?: number;
  memoryMiB?: number;
  sandboxId?: string;
  setupCache?: OperationSummarySetupCache;
}

interface CallState {
  name: string;
  operationType?: string;
  phase: boolean;
  polls: number;
  transitions: number;
  last?: string;
  effect: "none" | "possible" | "applied";
  dropped: number;
  span?: Span;
  sandboxId?: string;
  region?: string;
  vcpus?: number;
  memoryMiB?: number;
  setupCache?: OperationSummarySetupCache;
  phases: OperationSummaryPhaseDurations;
  parent?: CallState;
}

function asPhaseName(name: string): OperationSummaryPhase | undefined {
  const phase = name.slice("beachside.".length);

  if (phase === "prepare" || phase === "submit" || phase === "wait" || phase === "observe")
    return phase;

  return undefined;
}

function applyMetadataToSpan(
  span: Span | undefined,
  metadata: {
    sandboxId?: string;
    region?: string;
    vcpus?: number;
    memoryMiB?: number;
    setupCache?: OperationSummarySetupCache;
  },
): void {
  if (!span || !span.isRecording()) return;

  if (metadata.sandboxId !== undefined)
    span.setAttribute("beachside.sandbox.id", metadata.sandboxId);

  if (metadata.region !== undefined) span.setAttribute("beachside.region", metadata.region);

  if (metadata.vcpus !== undefined) span.setAttribute("beachside.vcpus", metadata.vcpus);

  if (metadata.memoryMiB !== undefined)
    span.setAttribute("beachside.memory_mib", metadata.memoryMiB);

  if (metadata.setupCache !== undefined)
    span.setAttribute("beachside.setup_cache", metadata.setupCache);
}

/** Internal direct SDK instrumentation; never configures OTel globals. */
export class Telemetry {
  private readonly owner = Symbol("beachside.call");
  private readonly callStorage = new AsyncLocalStorage<CallState>();
  private warnedExternalOtel = false;
  private warnedExplicitSplit = false;
  private defaultRegion?: string;
  private defaultVcpus?: number;
  private defaultMemoryMiB?: number;
  constructor(
    options: ObservabilityOptions = {},
    private readonly mode: "direct" = "direct",
    private readonly provider = "custom",
    private readonly builtInTracer: BuiltInTracer | null = null,
    private readonly onTraceWarning?: (message: string) => void,
    private readonly explicitCloudTraces = false,
    private readonly ownsBuiltInTracer = builtInTracer !== null,
    private readonly summaryBatcher: OperationSummaryBatcher | null = null,
    private readonly ownsSummaryBatcher = summaryBatcher !== null,
    defaultMetadata?: { region?: string; vcpus?: number; memoryMiB?: number },
  ) {
    this.options = { tracing: options.tracing, metrics: options.metrics };

    if (defaultMetadata) this.setDefaultMetadata(defaultMetadata);
  }
  private readonly options: ObservabilityOptions;
  /** Set connection-level default sizing/region metadata (used when per-operation values are unknown). */
  setDefaultMetadata(metadata: { region?: string; vcpus?: number; memoryMiB?: number }): void {
    const region = sanitizeRegion(metadata.region);
    const vcpus = sanitizeVcpus(metadata.vcpus);
    const memoryMiB = sanitizeMemoryMiB(metadata.memoryMiB);

    if (region !== undefined) this.defaultRegion = region;

    if (vcpus !== undefined) this.defaultVcpus = vcpus;

    if (memoryMiB !== undefined) this.defaultMemoryMiB = memoryMiB;
  }
  /** Tracing (spans and trace propagation); metrics are controlled separately. */
  get enabled(): boolean {
    return this.options.tracing !== false;
  }
  /** Whether an external OTel TracerProvider (explicit or global) is active instead of the built-in tracer. */
  get hasExternalTracerProvider(): boolean {
    return Boolean(
      (this.options.tracing && this.options.tracing.tracerProvider) ||
      (attempt(() => hasRegisteredGlobalTracerProvider()) ?? false),
    );
  }
  /** Emit a one-time warning when Cloud tracing defers to or splits with an external OTel provider. */
  noteExternalOtelWarning(explicit = this.explicitCloudTraces): void {
    if (!this.enabled || !this.onTraceWarning || !this.hasExternalTracerProvider) return;

    if (explicit) {
      if (this.warnedExplicitSplit) return;
      this.warnedExplicitSplit = true;
      this.warnedExternalOtel = true;
      attempt(() =>
        this.onTraceWarning!(
          "An external OpenTelemetry TracerProvider is registered alongside explicit Cloud tracing: host SDK spans go to your OTel provider while guest sandbox spans go to Beachside Cloud.",
        ),
      );

      return;
    }

    if (!this.builtInTracer || this.warnedExternalOtel) return;
    this.warnedExternalOtel = true;
    attempt(() =>
      this.onTraceWarning!(
        "Beachside Cloud host tracing is deferred because an external OpenTelemetry TracerProvider is registered; SDK spans are routed to your OTel provider instead.",
      ),
    );
  }
  /** Whether the client's built-in Beachside Cloud tracer is active (no global OTel provider). */
  get usesBuiltInTracer(): boolean {
    return (
      this.enabled &&
      this.builtInTracer !== null &&
      this.builtInTracer.shouldRecordSpan() &&
      !(this.options.tracing && this.options.tracing.tracerProvider) &&
      !hasRegisteredGlobalTracerProvider()
    );
  }
  /** Wait briefly for queued built-in spans and operation summaries to flush without stalling close. */
  async flush(maxWaitMs = 500): Promise<void> {
    const tasks: Promise<void>[] = [];

    if (this.builtInTracer && this.ownsBuiltInTracer)
      tasks.push(this.builtInTracer.flushBounded(maxWaitMs));

    if (this.summaryBatcher && this.ownsSummaryBatcher)
      tasks.push(this.summaryBatcher.flushBounded(maxWaitMs));

    if (tasks.length > 0) await Promise.allSettled(tasks);
  }
  /** Flush all queued built-in spans and operation summaries until complete. */
  async flushAll(): Promise<void> {
    const tasks: Promise<void>[] = [];

    if (this.builtInTracer) tasks.push(this.builtInTracer.flush());

    if (this.summaryBatcher) tasks.push(this.summaryBatcher.flush());

    if (tasks.length > 0) await Promise.allSettled(tasks);
  }
  /** Flush and release any built-in tracer and summary batcher resources owned by this client. */
  dispose(): void {
    if (this.builtInTracer && this.ownsBuiltInTracer) attempt(() => this.builtInTracer!.dispose());

    if (this.summaryBatcher && this.ownsSummaryBatcher)
      attempt(() => this.summaryBatcher!.dispose());
  }
  private currentCall(): CallState | undefined {
    // SAFETY: This private context key is set only by this Telemetry instance with a CallState.
    return (this.callStorage.getStore() ??
      activeBuiltInContext()?.getValue(this.owner) ??
      context.active().getValue(this.owner)) as CallState | undefined;
  }
  private instruments(): Instruments | undefined {
    const option = this.options.metrics;

    if (option === false) return;

    return attempt(() => instrumentsFor(option?.meterProvider ?? metrics.getMeterProvider()));
  }
  correlate(value: unknown): void {
    if (!this.enabled) return;
    attempt(() => {
      const call = this.currentCall();

      if (call?.span && call.span.isRecording())
        call.span.setAttributes(diagnosticAttributes(value));
    });
  }
  /** Stamp bounded operation metadata (`region`, `vcpus`, `memoryMiB`, `sandboxId`, `setupCache`) onto the active call and span. */
  noteMetadata(metadata: OperationMetadata): void {
    const sandboxId = safeCloudSandboxId(metadata.sandboxId);
    const region = sanitizeRegion(metadata.region);
    const vcpus = sanitizeVcpus(metadata.vcpus);
    const memoryMiB = sanitizeMemoryMiB(metadata.memoryMiB);
    const setupCache = sanitizeSetupCache(metadata.setupCache);

    if (
      sandboxId === undefined &&
      region === undefined &&
      vcpus === undefined &&
      memoryMiB === undefined &&
      setupCache === undefined
    )
      return;

    attempt(() => {
      const current = this.currentCall();

      if (!current) return;

      const apply = (target: CallState) => {
        if (sandboxId !== undefined) target.sandboxId = sandboxId;

        if (region !== undefined) target.region = region;

        if (vcpus !== undefined) target.vcpus = vcpus;

        if (memoryMiB !== undefined) target.memoryMiB = memoryMiB;

        if (setupCache !== undefined) target.setupCache = setupCache;

        applyMetadataToSpan(target.span, {
          sandboxId,
          region,
          vcpus,
          memoryMiB,
          setupCache,
        });
      };

      apply(current);

      if (current.phase) {
        let ancestor = current.parent;

        while (ancestor && ancestor.phase) ancestor = ancestor.parent;

        if (ancestor) apply(ancestor);
      }

      if (sandboxId !== undefined) {
        let call = current.parent;

        while (call) {
          if (call.sandboxId) break;

          if (call.name === "beachside.sandbox.with") {
            call.sandboxId = sandboxId;
            applyMetadataToSpan(call.span, { sandboxId });
          }

          call = call.parent;
        }
      }
    });
  }
  /** Stamp the Beachside Cloud sandbox ref (`sbx_…`) onto the active call span and unlabeled `sandboxes.with` ancestors. */
  noteSandbox(sandboxId: string | undefined): void {
    if (!sandboxId) return;
    this.noteMetadata({ sandboxId });
  }
  submitted(): void {
    if (!this.enabled) return;
    attempt(() => {
      const call = this.currentCall();

      if (call) call.effect = "possible";
    });
  }
  poll(state: "pending" | "completed" | "rejected" | "unknown"): void {
    if (!this.enabled) return;
    attempt(() => {
      const call = this.currentCall();

      if (!call) return;
      call.polls++;

      if (call.last === state) return;
      call.last = state;

      if (call.transitions++ < 8)
        attempt(() =>
          call.span?.addEvent("beachside.state", { "beachside.operation.state": state }),
        );
      else call.dropped++;
    });
  }
  async *iterate(
    name: string,
    source: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
    sandboxId?: string | (() => string | undefined),
    metadata?: OperationMetadata | (() => OperationMetadata | undefined),
  ): AsyncIterable<Uint8Array> {
    let complete!: (bytes: number) => void;
    let failed!: (error: unknown) => void;

    const completion = new Promise<number>((resolve, reject) => {
      complete = resolve;
      failed = reject;
    });

    let bytes = 0;

    // A failed or abandoned stream still delivered the chunks it yielded.
    const span = this.run(name, () => completion, {
      signal,
      bytes: () => bytes,
      sandboxId,
      metadata,
    });

    let ended = false;

    const cancelled = () => {
      if (!ended) failed(new BeachsideError("WAIT_ABORTED", "File stream cancelled"));
    };

    signal?.addEventListener("abort", cancelled, { once: true });

    if (signal?.aborted) cancelled();
    // The iterator owns the error; observing the promise here prevents unhandled rejections while paused.
    void span.catch(() => undefined);

    try {
      for await (const chunk of source) {
        bytes += chunk.length;
        yield chunk;
      }

      ended = true;
      complete(bytes);
      await span.catch(() => undefined);
    } catch (error) {
      ended = true;
      failed(error);
      await span.catch(() => undefined);
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancelled);

      if (!ended) {
        failed(new BeachsideError("WAIT_ABORTED", "File stream consumption ended"));
        await span.catch(() => undefined);
      }
    }
  }
  async run<T>(
    name: string,
    work: () => Promise<T>,
    options: {
      phase?: boolean;
      effect?: "none" | "possible" | "applied";
      origin?: unknown;
      parent?: Context;
      kind?: SpanKind;
      identity?: unknown;
      operationType?: string;
      signal?: AbortSignal;
      /**
       * Bytes moved by a call whose result does not report them: a number for a file write,
       * or a live count for a stream, which is also recorded when the stream fails.
       */
      bytes?: number | (() => number);
      /** Beachside Cloud sandbox ref (`sbx_…`) for linking the span to its sandbox record. */
      sandboxId?: string | (() => string | undefined);
      /** Bounded operation metadata (`region`, `vcpus`, `memoryMiB`, `setupCache`). */
      metadata?: OperationMetadata | (() => OperationMetadata | undefined);
      /** Skip exporting standalone root built-in spans when the call succeeds. */
      omitRootOnSuccess?: boolean;
      /** Runs after the call and its span finish, even when tracing is disabled or span creation fails. */
      afterEnd?: () => void;
    } = {},
  ): Promise<T> {
    const meters = this.instruments();
    const summaries = this.summaryBatcher;

    if (!this.enabled && !meters && !summaries) {
      if (!options.afterEnd) return work();

      try {
        return await work();
      } finally {
        attempt(() => options.afterEnd!());
      }
    }

    const builtInActive = attempt(() => activeBuiltInContext());

    // SAFETY: Only this instance writes the owner key with a CallState.
    const builtInEnclosing = attempt(() => builtInActive?.getValue(this.owner)) as
      | CallState
      | undefined;

    const otelActive = attempt(() => context.active()) ?? ROOT_CONTEXT;

    // SAFETY: Only this instance writes the owner key with a CallState.
    const otelEnclosing = attempt(() => otelActive.getValue(this.owner)) as CallState | undefined;

    const provider = this.options.tracing && this.options.tracing.tracerProvider;

    const effectiveBuiltIn = this.builtInTracer;

    const useBuiltIn =
      this.enabled &&
      effectiveBuiltIn !== null &&
      effectiveBuiltIn.shouldRecordSpan(options.parent) &&
      !provider &&
      (builtInEnclosing !== undefined ||
        (otelEnclosing === undefined &&
          !(attempt(() => hasRegisteredGlobalTracerProvider()) ?? false)));

    if (this.enabled && this.builtInTracer !== null && !useBuiltIn) {
      this.noteExternalOtelWarning();
    }

    const parent = options.parent ?? (useBuiltIn ? (builtInActive ?? otelActive) : otelActive);
    const parentSpanContext = attempt(() => trace.getSpanContext(parent));
    const hasParentSpan = Boolean(parentSpanContext && trace.isSpanContextValid(parentSpanContext));

    // SAFETY: Only this instance writes the owner key with a CallState.
    const enclosing =
      (attempt(() => parent.getValue(this.owner)) as CallState | undefined) ??
      this.callStorage.getStore();

    const operationType =
      operationKind(options.operationType) ??
      identityKind(options.identity) ??
      callType(name) ??
      enclosing?.operationType;

    const scope = "beachside";
    const label = providerLabel(this.provider);
    const started = performance.now();
    let outcome: "success" | "error" | "cancelled" = "success";
    let resultUnknown = false;
    let errorCode: string | undefined;
    let fileBytes: number | undefined;

    const metricAttributes: Attributes = {
      "beachside.operation.name": name,
      "beachside.provider": label,
      "beachside.mode": this.mode,
    };

    if (operationType) metricAttributes["beachside.operation.type"] = operationType;

    if (options.phase) metricAttributes["beachside.phase"] = name.slice("beachside.".length);

    // Decrement only what was counted, so a faulty meter cannot skew the in-flight gauge.
    const counted =
      meters && !options.phase
        ? (attempt(() => {
            meters.active.add(1, metricAttributes);

            return true;
          }) ?? false)
        : false;

    const ctxHint = attempt(() => activeOperationContext());

    const metadataOption = options.metadata;

    const resolvedMetadata =
      metadataOption instanceof Function ? attempt(() => metadataOption()) : metadataOption;

    const sandboxIdOption = options.sandboxId;

    const createsNewSandbox =
      name === "beachside.sandbox.create" ||
      name === "beachside.sandbox.fork" ||
      name === "beachside.snapshot.restore";

    const explicitSandboxId = safeCloudSandboxId(
      (sandboxIdOption instanceof Function ? attempt(() => sandboxIdOption()) : sandboxIdOption) ??
        resolvedMetadata?.sandboxId ??
        (createsNewSandbox ? ctxHint?.sandboxId : undefined),
    );

    const resolvedSandboxId =
      explicitSandboxId ??
      (sandboxIdOption !== undefined || createsNewSandbox ? undefined : enclosing?.sandboxId);

    const resolvedRegion =
      sanitizeRegion(resolvedMetadata?.region) ??
      (createsNewSandbox ? undefined : enclosing?.region) ??
      this.defaultRegion;

    const resolvedVcpus =
      sanitizeVcpus(resolvedMetadata?.vcpus) ??
      (createsNewSandbox ? undefined : enclosing?.vcpus) ??
      this.defaultVcpus;

    const resolvedMemoryMiB =
      sanitizeMemoryMiB(resolvedMetadata?.memoryMiB) ??
      (createsNewSandbox ? undefined : enclosing?.memoryMiB) ??
      this.defaultMemoryMiB;

    const isCreateOp = name === "beachside.sandbox.create";

    const resolvedSetupCache = isCreateOp
      ? (sanitizeSetupCache(resolvedMetadata?.setupCache ?? ctxHint?.setupCache) ?? "none")
      : name === "beachside.snapshot.restore"
        ? sanitizeSetupCache(resolvedMetadata?.setupCache ?? ctxHint?.setupCache)
        : undefined;

    const span = !this.enabled
      ? undefined
      : attempt(() => {
          const origin = parseTraceParent(options.origin);

          const attributes: Attributes = {
            "beachside.mode": this.mode,
            "beachside.provider": label,
            "beachside.operation.type": operationType ?? name.replace(/^beachside\./, ""),
          };

          if (options.phase) attributes["beachside.phase"] = name.slice("beachside.".length);

          if (resolvedSandboxId) attributes["beachside.sandbox.id"] = resolvedSandboxId;

          if (!options.phase) {
            if (resolvedRegion !== undefined) attributes["beachside.region"] = resolvedRegion;

            if (resolvedVcpus !== undefined) attributes["beachside.vcpus"] = resolvedVcpus;

            if (resolvedMemoryMiB !== undefined)
              attributes["beachside.memory_mib"] = resolvedMemoryMiB;

            if (resolvedSetupCache !== undefined)
              attributes["beachside.setup_cache"] = resolvedSetupCache;
          }

          if (options.identity) Object.assign(attributes, diagnosticAttributes(options.identity));

          const spanOptions = {
            kind: options.kind ?? SpanKind.INTERNAL,
            attributes,
            links: origin ? [{ context: origin }] : [],
          };

          if (useBuiltIn && effectiveBuiltIn) {
            return effectiveBuiltIn.startSpan(name, spanOptions, parent);
          }

          const tracer = provider
            ? provider.getTracer(scope, packageMetadata.version)
            : trace.getTracer(scope, packageMetadata.version);

          return tracer.startSpan(name, spanOptions, parent);
        });

    const state: CallState = {
      name,
      operationType,
      phase: Boolean(options.phase),
      polls: 0,
      transitions: 0,
      effect: options.identity ? "possible" : "none",
      dropped: 0,
      span,
      sandboxId: resolvedSandboxId,
      region: resolvedRegion,
      vcpus: resolvedVcpus,
      memoryMiB: resolvedMemoryMiB,
      setupCache: resolvedSetupCache,
      phases: {},
      parent: enclosing,
    };

    const noteBytes = (result: unknown) => {
      if (options.phase || !name.startsWith("beachside.file.")) return;

      const bytes =
        result instanceof Uint8Array
          ? result.byteLength
          : typeof result === "number"
            ? result
            : options.bytes instanceof Function
              ? options.bytes()
              : options.bytes;

      if (bytes !== undefined && Number.isSafeInteger(bytes) && bytes >= 0) fileBytes = bytes;
    };

    const noteResultOutcome = (result: unknown) => {
      if (result && typeof result === "object" && "kind" in result && result.kind === "unknown") {
        resultUnknown = true;

        return;
      }

      if (diagnosticContext(result).operationState === "unknown") resultUnknown = true;
    };

    const classify = (error: unknown) => {
      if (options.bytes instanceof Function) noteBytes(undefined);
      // Non-Beachside errors (adapter bugs, raw throws) keep a bounded code too.
      errorCode = diagnosticContext(error).errorCode ?? "INTERNAL";
      outcome = options.signal?.aborted || errorCode === "WAIT_ABORTED" ? "cancelled" : "error";
    };

    // Metrics and operation summaries come from the measured call, never from spans, so sampling cannot change them.
    const finish = () => {
      const durationMs = Math.max(0, performance.now() - started);

      if (options.phase) {
        const phaseName = asPhaseName(name);

        if (phaseName) {
          let target = enclosing;

          while (target && target.phase) target = target.parent;

          if (target) target.phases[phaseName] = (target.phases[phaseName] ?? 0) + durationMs;
        }
      } else if (summaries && !(name === "beachside.close" && outcome === "success")) {
        const summaryOutcome: OperationSummaryOutcome =
          outcome === "cancelled"
            ? "cancelled"
            : errorCode === "OUTCOME_UNKNOWN" || (outcome === "success" && resultUnknown)
              ? "unknown"
              : outcome;

        attempt(() =>
          summaries.record({
            at: new Date().toISOString(),
            name,
            type: operationType ?? name.replace(/^beachside\./, ""),
            mode: this.mode,
            provider: this.provider,
            region: state.region,
            vcpus: state.vcpus,
            memoryMiB: state.memoryMiB,
            outcome: summaryOutcome,
            ...(errorCode && { errorCode }),
            durationMs,
            phases: state.phases,
            sandbox: state.sandboxId,
            ...(state.setupCache !== undefined && { setupCache: state.setupCache }),
          }),
        );
      }

      if (!meters) return;
      const seconds = durationMs / 1000;
      const attrs: Attributes = { ...metricAttributes, "beachside.call.outcome": outcome };

      if (errorCode) attrs["beachside.error.code"] = errorCode;

      // Each instrument is isolated: one throwing recorder cannot skip the others.
      if (options.phase) {
        attempt(() => meters.phase.record(seconds, attrs));

        return;
      }

      attempt(() => meters.duration.record(seconds, attrs));

      if (counted) attempt(() => meters.active.add(-1, metricAttributes));

      if (fileBytes !== undefined) {
        const bytes = fileBytes;
        attempt(() => meters.bytes.add(bytes, metricAttributes));
      }
    };

    const trackCallContext = !options.phase || name === "beachside.wait";

    if (!span) {
      if (!meters && !summaries) {
        if (!options.afterEnd) return work();

        try {
          return await work();
        } finally {
          attempt(() => options.afterEnd!());
        }
      }

      const execute = () => work();

      try {
        const result = await (trackCallContext ? this.callStorage.run(state, execute) : execute());
        noteBytes(result);
        noteResultOutcome(result);

        return result;
      } catch (error) {
        classify(error);
        throw error;
      } finally {
        finish();

        if (options.afterEnd) attempt(() => options.afterEnd!());
      }
    }

    const recording = attempt(() => span.isRecording()) ?? false;

    const spanTraceId = attempt(() => {
      const sc = span.spanContext();

      return trace.isSpanContextValid(sc) ? sc.traceId : undefined;
    });

    let active = attempt(() => trace.setSpan(parent, span)) ?? parent;

    if (trackCallContext) active = attempt(() => active.setValue(this.owner, state)) ?? parent;
    // Call work once even if a custom context manager throws before/after invoking it.
    let promise: Promise<T> | undefined;
    let invoked = false;

    const invoke = () => {
      if (!invoked) {
        invoked = true;

        try {
          promise = Promise.resolve(work());
        } catch (error) {
          promise = Promise.reject(error);
        }
      }

      return promise!;
    };

    const runWithContext = () => {
      if (useBuiltIn) attempt(() => withBuiltInContext(active, invoke));
      else attempt(() => context.with(active, invoke));
    };

    try {
      if (trackCallContext) attempt(() => this.callStorage.run(state, runWithContext));
      else runWithContext();
      const result = await (promise ?? invoke());
      noteTraceId(result, spanTraceId);
      noteBytes(result);
      noteResultOutcome(result);

      if (recording)
        attempt(() => {
          span.setAttributes({
            "beachside.call.outcome": "success",
            "beachside.effect": options.effect ?? "none",
            ...diagnosticAttributes(result),
          });

          if (
            name.startsWith("beachside.file.") &&
            typeof result === "number" &&
            Number.isSafeInteger(result)
          )
            span.setAttribute("beachside.file.bytes", result);

          if (name === "beachside.wait" || name === "beachside.operation.wait")
            span.setAttributes({
              ...diagnosticAttributes(options.identity),
              "beachside.operation.state": "completed",
            });

          if (name === "beachside.operation.observe")
            span.setAttributes({
              ...diagnosticAttributes(options.identity),
              "beachside.operation.state": result === null ? "pending" : "completed",
              "beachside.effect": result === null ? "possible" : "applied",
            });

          if (
            result &&
            typeof result === "object" &&
            "reference" in result &&
            name.includes("submit")
          ) {
            const facts = diagnosticContext(result);

            if (!facts.operationState) span.setAttribute("beachside.effect", "possible");
          }

          if (
            result &&
            typeof result === "object" &&
            "exitCode" in result &&
            Number.isSafeInteger(result.exitCode)
          )
            span.setAttribute("beachside.exec.exit_code", Number(result.exitCode));

          if (result && typeof result === "object" && "kind" in result) {
            if (result.kind === "unknown")
              span.setAttributes({
                "beachside.operation.state": "unknown",
                "beachside.effect": "possible",
              });

            if (result.kind === "pending")
              span.setAttributes({
                "beachside.operation.state": "pending",
                "beachside.effect": "possible",
              });

            if (result.kind === "rejected")
              span.setAttributes({
                "beachside.effect": "none",
                "beachside.operation.state": "rejected",
              });

            if (result.kind === "completed") {
              span.setAttributes({
                "beachside.operation.state": "completed",
                "beachside.effect": "applied",
              });

              if (
                "value" in result &&
                result.value &&
                typeof result.value === "object" &&
                "retainedResources" in result.value &&
                Array.isArray(result.value.retainedResources)
              )
                span.setAttribute(
                  "beachside.retained_resource.count",
                  Math.min(result.value.retainedResources.length, 100),
                );
            }
          }
        });

      return result;
    } catch (error) {
      noteTraceId(error, spanTraceId);
      classify(error);

      if (recording)
        attempt(() => {
          const attrs = diagnosticAttributes(error);

          const cancelled =
            options.signal?.aborted || attrs["beachside.error.code"] === "WAIT_ABORTED";

          const identityAttrs: Attributes =
            name === "beachside.wait" ||
            name === "beachside.operation.wait" ||
            name === "beachside.operation.observe"
              ? diagnosticAttributes(options.identity)
              : {};

          span.setAttributes({
            ...identityAttrs,
            "beachside.call.outcome": cancelled ? "cancelled" : "error",
            "beachside.effect": state.effect,
            ...attrs,
          });

          if (identityAttrs["beachside.recovery.available"])
            span.setAttribute("beachside.recovery.available", true);

          if (!cancelled)
            span.setStatus({ code: SpanStatusCode.ERROR, message: "Beachside call failed" });

          if (!options.phase)
            span.recordException({
              name: "BeachsideError",
              message: String(attrs["beachside.error.code"] ?? "INTERNAL"),
            });

          if (error instanceof NonzeroExitError || error instanceof NoExitCodeError) {
            if (error.result.exitCode !== null)
              span.setAttribute("beachside.exec.exit_code", error.result.exitCode);
          }
        });
      throw error;
    } finally {
      if (recording && (name === "beachside.wait" || name === "beachside.operation.wait"))
        attempt(() =>
          span.setAttributes({
            "beachside.wait.poll_count": state.polls,
            "beachside.events.dropped": state.dropped,
          }),
        );

      const omitSpan =
        useBuiltIn && !hasParentSpan && outcome === "success" && options.omitRootOnSuccess;

      if (omitSpan) attempt(() => discardBuiltInSpan(span));
      else attempt(() => span.end());

      finish();

      if (options.afterEnd) attempt(() => options.afterEnd!());
    }
  }
}

/** Wrap an instance method; the original receiver, arguments and results are preserved. */
export function instrument<T extends object, K extends keyof T>(
  target: T,
  key: K,
  telemetry: Telemetry,
  name: string,
  options: {
    phase?: boolean;
    effect?: "none" | "possible" | "applied";
    identity?: unknown;
    origin?: string;
    sandboxId?: string | (() => string | undefined);
    metadata?: OperationMetadata | (() => OperationMetadata | undefined);
    omitRootOnSuccess?: boolean;
    afterEnd?: () => void;
  } = {},
): void {
  // SAFETY: Call sites select an existing async instance method; arguments and result types are preserved by T[K].
  const original = target[key] as (...args: unknown[]) => Promise<unknown>;

  const invoke = async (...args: unknown[]) => {
    try {
      const result = await original.apply(target, args);

      if (name === "beachside.operation.observe" || name === "beachside.operation.wait") {
        noteOperation(
          target,
          result === null ? "pending" : "completed",
          result === null ? "possible" : "applied",
        );
      }

      return result;
    } catch (error) {
      if (
        (name === "beachside.operation.observe" || name === "beachside.operation.wait") &&
        error instanceof BeachsideError
      ) {
        if (error.code === "OUTCOME_UNKNOWN") noteOperation(target, "unknown", "possible");

        if (error.effect === "applied") noteOperation(target, "completed", "applied");
      }

      throw error;
    }
  };

  const wrapped = (...args: unknown[]) => {
    const identity =
      name === "beachside.operation.recover" || name === "beachside.observe"
        ? { reference: args[0] }
        : options.identity;

    const operationType = name === "beachside.prepare" ? operationKind(args[0]) : undefined;

    // SAFETY: The operation.wait wrapper retains its typed first options argument.
    const signal =
      name === "beachside.operation.wait"
        ? attempt(() => (args[0] as { signal?: AbortSignal } | undefined)?.signal)
        : undefined;

    const bytes =
      name === "beachside.file.write" && args[1] instanceof Uint8Array
        ? args[1].byteLength
        : undefined;

    return telemetry.run(name, () => invoke(...args), {
      ...options,
      identity,
      operationType,
      signal,
      bytes,
    });
  };

  methodBodies.set(wrapped, invoke);
  // SAFETY: Both wrappers preserve the receiver, arguments and original Promise result type.
  target[key] = wrapped as T[K];
}

const methodBodies = new WeakMap<object, object>();

/** Only explicit library delegation bypasses public tracing; user calls always get a span. */
export function internalMethod<F extends (...args: never[]) => Promise<unknown>>(method: F): F {
  // SAFETY: instrument stores a bound implementation with the exact same method signature.
  return (methodBodies.get(method) ?? method) as F;
}

export function waitFor<T>(
  telemetry: Telemetry,
  operation: { wait(options?: { signal?: AbortSignal; pollMs?: number }): Promise<T> },
  options: { signal?: AbortSignal; pollMs?: number } = {},
): Promise<T> {
  return telemetry.run("beachside.wait", () => internalMethod(operation.wait)(options), {
    phase: true,
    identity: operation,
    effect: "applied",
    signal: options.signal,
  });
}
