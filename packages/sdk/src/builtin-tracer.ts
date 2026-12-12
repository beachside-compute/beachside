/* oxlint-disable anti-slop/no-runtime-typeof -- OTLP JSON encoding inspects primitive attribute values in memory without external serialization dependencies. */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  createContextKey,
  trace,
  type AttributeValue,
  type Attributes,
  type Context,
  type Exception,
  type Link,
  type Span,
  type SpanContext,
  type SpanOptions,
  type SpanStatus,
  type TimeInput,
} from "@opentelemetry/api";
import packageMetadata from "../package.json";
import { resolveTracePolicy } from "./trace";
import { BeachsideError } from "./resource";

export const DEFAULT_OTLP_TRACES_URL = "https://otlp.beachside.sh/v1/traces";

const MAX_ATTRIBUTES = 128;
const MAX_EVENTS = 128;
const MAX_LINKS = 128;
const MAX_QUEUE_SIZE = 2048;
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_EXPORT_TIMEOUT_MS = 5000;

export type OtlpAnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: OtlpAnyValue[] } };

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export interface OtlpSpanEvent {
  timeUnixNano: string;
  name: string;
  attributes: OtlpKeyValue[];
  droppedAttributesCount?: number;
}

export interface OtlpSpanLink {
  traceId: string;
  spanId: string;
  attributes?: OtlpKeyValue[];
}

export interface OtlpSpanStatus {
  code: number;
  message?: string;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  droppedAttributesCount?: number;
  events?: OtlpSpanEvent[];
  droppedEventsCount?: number;
  links?: OtlpSpanLink[];
  droppedLinksCount?: number;
  status: OtlpSpanStatus;
}

export interface OtlpExportTraceServiceRequest {
  resourceSpans: Array<{
    resource: {
      attributes: OtlpKeyValue[];
    };
    scopeSpans: Array<{
      scope: {
        name: string;
        version: string;
      };
      spans: OtlpSpan[];
    }>;
  }>;
}

export type ResolvedBuiltInToken = string | { token: string; expiresAt?: string };

export interface BuiltInTracerOptions {
  url?: string;
  token?: string;
  defaultSandboxId?: string;
  resolveToken?: (options?: { refresh?: boolean }) => Promise<ResolvedBuiltInToken | undefined>;
  isEnabled?: () => Promise<boolean>;
  enabledFailureTtlMs?: number;
  onWarning?: (message: string) => void;
  serviceName?: string;
  /**
   * When `true`, SDK operations using this tracer only record spans while a parent span is already
   * active on the tracer (e.g. a CLI command root span started via `tracer.runSpan(...)`).
   */
  requireParentSpan?: boolean;
  fetch?: typeof fetch;
  batchSize?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
}

export interface BuiltInSpanRunOptions {
  kind?: SpanKind;
  attributes?: Attributes;
  sandboxId?: string;
  token?: string;
  flushTimeoutMs?: number;
}

export interface BuiltInTracesConfig {
  url?: string;
  trace?: boolean;
  /** @deprecated Use `trace`. */
  traces?: boolean;
  tracesUrl?: string;
  token?: string;
  onTraceWarning?: (message: string) => void;
  fetch?: typeof fetch;
}

interface BuiltInTraceScope {
  traceId: string;
  defaultSandboxId?: string;
  token?: string;
}

interface QueuedOtlpSpan {
  span: OtlpSpan;
  scope?: BuiltInTraceScope;
}

const TRACE_SCOPE_KEY = createContextKey("beachside.builtin.traceScope");

function activeTraceScope(ctx?: Context): BuiltInTraceScope | undefined {
  // SAFETY: This private context key is set only by BuiltInTracer with a BuiltInTraceScope.
  return (ctx ?? activeBuiltInContext())?.getValue(TRACE_SCOPE_KEY) as
    | BuiltInTraceScope
    | undefined;
}

const builtInContextStorage = new AsyncLocalStorage<Context>();

/** Active context for the built-in tracer, isolated from OTel globals. */
export function activeBuiltInContext(): Context | undefined {
  return builtInContextStorage.getStore();
}

/** Run `fn` with `ctx` active in the built-in tracer's private async context. */
export function withBuiltInContext<T>(ctx: Context, fn: () => T): T {
  return builtInContextStorage.run(ctx, fn);
}

/** End a built-in span without exporting it (no-op for non-built-in spans). */
export function discardBuiltInSpan(span: Span): boolean {
  if (span instanceof BuiltInSpan) {
    span.discard();

    return true;
  }

  return false;
}

function readProcessEnv(): Record<string, string | undefined> {
  // SAFETY: `process` is absent outside Node-like runtimes, so it is read as optional.
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  );
}

function tracesEndpoint(value: string): string {
  const trimmed = value.trim();
  let url: URL;

  try {
    url = new URL(trimmed);
  } catch {
    throw new BeachsideError("INVALID_ARGUMENT", `Beachside traces URL is not a URL: ${value}`);
  }

  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new BeachsideError(
      "INVALID_ARGUMENT",
      `Beachside traces URL must use https (http is allowed only for localhost): ${value}`,
    );
  }

  const cleanPath = url.pathname.replace(/\/+$/, "");

  url.pathname = cleanPath.endsWith("/v1/traces") ? cleanPath : `${cleanPath}/v1/traces`;

  return url.href;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);

  // Guard against the vanishingly unlikely all-zero trace/span ID forbidden by W3C Trace Context.
  do {
    globalThis.crypto.getRandomValues(bytes);
  } while (bytes.every((b) => b === 0));

  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function otlpSpanKind(kind: SpanKind | undefined): number {
  switch (kind) {
    case SpanKind.SERVER:
      return 2;
    case SpanKind.CLIENT:
      return 3;
    case SpanKind.PRODUCER:
      return 4;
    case SpanKind.CONSUMER:
      return 5;
    case SpanKind.INTERNAL:
    default:
      return 1;
  }
}

function encodeAnyValue(value: AttributeValue | undefined): OtlpAnyValue | undefined {
  if (typeof value === "string") return { stringValue: value };

  if (typeof value === "boolean") return { boolValue: value };

  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;

    return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }

  if (Array.isArray(value)) {
    const values: OtlpAnyValue[] = [];

    for (const item of value) {
      const encoded = encodeAnyValue(item);

      if (encoded) values.push(encoded);
    }

    return { arrayValue: { values } };
  }

  return undefined;
}

function encodeAttributes(input: Attributes | undefined) {
  const attributes: OtlpKeyValue[] = [];
  let dropped = 0;

  if (!input) return { attributes, dropped };

  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const encoded = encodeAnyValue(value);

    if (!encoded) continue;

    if (attributes.length >= MAX_ATTRIBUTES) {
      dropped++;
      continue;
    }

    attributes.push({ key, value: encoded });
  }

  return { attributes, dropped };
}

function nowUnixNano(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

function timeInputToUnixNano(time: TimeInput | undefined, fallback: () => bigint): bigint {
  if (time === undefined) return fallback();

  if (typeof time === "number") {
    if (!Number.isFinite(time)) return fallback();
    const ms = Math.trunc(time);
    const fracNanos = Math.round((time - ms) * 1_000_000);

    return BigInt(ms) * 1_000_000n + BigInt(fracNanos);
  }

  if (time instanceof Date) {
    const ms = time.getTime();

    return Number.isFinite(ms) ? BigInt(ms) * 1_000_000n : fallback();
  }

  if (Array.isArray(time)) {
    const [sec, nano] = time;

    if (!Number.isFinite(sec) || !Number.isFinite(nano)) return fallback();

    return BigInt(Math.trunc(sec)) * 1_000_000_000n + BigInt(Math.trunc(nano));
  }

  return fallback();
}

class BuiltInSpan implements Span {
  private readonly context: SpanContext;
  private readonly parentSpanId?: string;
  private readonly kind: number;
  private readonly startUnixNano: bigint;
  private readonly startPerf: number;
  private readonly attributes = new Map<string, OtlpAnyValue>();
  private readonly events: OtlpSpanEvent[] = [];
  private readonly links: OtlpSpanLink[] = [];
  private droppedAttributes = 0;
  private droppedEvents = 0;
  private droppedLinks = 0;
  private status: OtlpSpanStatus = { code: SpanStatusCode.UNSET };
  private name: string;
  private ended = false;

  constructor(
    name: string,
    options: SpanOptions,
    parentSpanContext: SpanContext | undefined,
    private readonly onEnd: (span: OtlpSpan) => void,
    private readonly onFinish?: (span: BuiltInSpan) => void,
  ) {
    this.name = name;
    this.kind = otlpSpanKind(options.kind);
    const hasParent = Boolean(parentSpanContext && trace.isSpanContextValid(parentSpanContext));

    this.context = {
      traceId: hasParent ? parentSpanContext!.traceId : randomHex(16),
      spanId: randomHex(8),
      traceFlags: TraceFlags.SAMPLED,
    };

    if (hasParent) this.parentSpanId = parentSpanContext!.spanId;

    this.startPerf = performance.now();
    this.startUnixNano = timeInputToUnixNano(options.startTime, nowUnixNano);

    if (options.attributes) this.setAttributes(options.attributes);

    if (options.links) this.addLinks(options.links);
  }

  hasAttribute(key: string): boolean {
    return this.attributes.has(key);
  }

  spanContext(): SpanContext {
    return this.context;
  }

  setAttribute(key: string, value: AttributeValue): this {
    if (this.ended) return this;
    const encoded = encodeAnyValue(value);

    if (!encoded) return this;

    if (!this.attributes.has(key) && this.attributes.size >= MAX_ATTRIBUTES) {
      this.droppedAttributes++;

      return this;
    }

    this.attributes.set(key, encoded);

    return this;
  }

  setAttributes(attributes: Attributes): this {
    if (this.ended) return this;

    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) this.setAttribute(key, value);
    }

    return this;
  }

  addEvent(
    name: string,
    attributesOrStartTime?: Attributes | TimeInput,
    startTime?: TimeInput,
  ): this {
    if (this.ended) return this;

    if (this.events.length >= MAX_EVENTS) {
      this.droppedEvents++;

      return this;
    }

    let rawAttributes: Attributes | undefined;
    let rawTime: TimeInput | undefined = startTime;

    if (
      attributesOrStartTime !== undefined &&
      typeof attributesOrStartTime === "object" &&
      !(attributesOrStartTime instanceof Date) &&
      !Array.isArray(attributesOrStartTime)
    ) {
      rawAttributes = attributesOrStartTime;
    } else if (attributesOrStartTime !== undefined && startTime === undefined) {
      rawTime = attributesOrStartTime;
    }

    const { attributes, dropped } = encodeAttributes(rawAttributes);

    const timeUnixNano = timeInputToUnixNano(rawTime, () => this.monotonicNowUnixNano());

    const event: OtlpSpanEvent = {
      timeUnixNano: timeUnixNano.toString(),
      name,
      attributes,
    };

    if (dropped > 0) event.droppedAttributesCount = dropped;
    this.events.push(event);

    return this;
  }

  addLink(link: Link): this {
    if (this.ended) return this;

    if (!trace.isSpanContextValid(link.context)) return this;

    if (this.links.length >= MAX_LINKS) {
      this.droppedLinks++;

      return this;
    }

    const { attributes } = encodeAttributes(link.attributes);

    const entry: OtlpSpanLink = {
      traceId: link.context.traceId,
      spanId: link.context.spanId,
    };

    if (attributes.length > 0) entry.attributes = attributes;
    this.links.push(entry);

    return this;
  }

  addLinks(links: Link[]): this {
    for (const link of links) this.addLink(link);

    return this;
  }

  setStatus(status: SpanStatus): this {
    if (this.ended) return this;

    this.status =
      status.message !== undefined
        ? { code: status.code, message: status.message }
        : { code: status.code };

    return this;
  }

  updateName(name: string): this {
    if (!this.ended) this.name = name;

    return this;
  }

  end(endTime?: TimeInput): void {
    if (this.ended) return;
    this.ended = true;

    const endUnixNano = timeInputToUnixNano(endTime, () => this.monotonicNowUnixNano());

    const safeEnd = endUnixNano < this.startUnixNano ? this.startUnixNano : endUnixNano;

    const attributes: OtlpKeyValue[] = [];

    for (const [key, value] of this.attributes) attributes.push({ key, value });

    const record: OtlpSpan = {
      traceId: this.context.traceId,
      spanId: this.context.spanId,
      ...(this.parentSpanId && { parentSpanId: this.parentSpanId }),
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: this.startUnixNano.toString(),
      endTimeUnixNano: safeEnd.toString(),
      attributes,
      ...(this.droppedAttributes > 0 && { droppedAttributesCount: this.droppedAttributes }),
      ...(this.events.length > 0 && { events: this.events }),
      ...(this.droppedEvents > 0 && { droppedEventsCount: this.droppedEvents }),
      ...(this.links.length > 0 && { links: this.links }),
      ...(this.droppedLinks > 0 && { droppedLinksCount: this.droppedLinks }),
      status: this.status,
    };

    this.onFinish?.(this);
    this.onEnd(record);
  }

  /** Mark the span ended without enqueuing it for export. */
  discard(): void {
    if (this.ended) return;
    this.ended = true;
    this.onFinish?.(this);
  }

  isRecording(): boolean {
    return !this.ended;
  }

  recordException(exception: Exception, time?: TimeInput): void {
    if (this.ended) return;
    const attributes: Attributes = {};

    if (typeof exception === "string") {
      attributes["exception.message"] = exception;
    } else {
      if (exception.name) attributes["exception.type"] = exception.name;

      if (exception.message) attributes["exception.message"] = exception.message;
    }

    this.addEvent("exception", attributes, time);
  }

  private monotonicNowUnixNano(): bigint {
    const elapsedNs = BigInt(
      Math.max(0, Math.round((performance.now() - this.startPerf) * 1_000_000)),
    );

    return this.startUnixNano + elapsedNs;
  }
}

type NodeProcessHooks = {
  on?: (event: string, listener: () => void) => void;
  off?: (event: string, listener: () => void) => void;
};

function processHooks(): NodeProcessHooks | undefined {
  // SAFETY: `process` is absent outside Node-like runtimes, so it is read as optional.
  return (globalThis as { process?: NodeProcessHooks }).process;
}

// One shared beforeExit hook across all tracers with queued spans, avoiding per-client listener leaks.
const pendingTracers = new Set<BuiltInTracer>();
let beforeExitAttached = false;

function handleBeforeExit(): void {
  for (const tracer of pendingTracers) {
    tracer.flushOnExit();
  }
}

function trackPendingTracer(tracer: BuiltInTracer): void {
  pendingTracers.add(tracer);

  if (!beforeExitAttached) {
    beforeExitAttached = true;
    processHooks()?.on?.("beforeExit", handleBeforeExit);
  }
}

function untrackPendingTracer(tracer: BuiltInTracer): void {
  pendingTracers.delete(tracer);

  if (beforeExitAttached && pendingTracers.size === 0) {
    beforeExitAttached = false;
    processHooks()?.off?.("beforeExit", handleBeforeExit);
  }
}

/**
 * Minimal span recorder, batcher, and fire-and-forget OTLP/HTTP JSON sender for Beachside SDK
 * spans. Never registered as a global OpenTelemetry provider.
 */
export class BuiltInTracer {
  private readonly url: string;
  private readonly serviceName: string;
  readonly requireParentSpan: boolean;
  private token: string | undefined;
  private tokenExpiresAtMs: number | undefined;
  private defaultSandboxId: string | undefined;
  private readonly resolveTokenFn:
    | ((options?: { refresh?: boolean }) => Promise<ResolvedBuiltInToken | undefined>)
    | undefined;
  private forceTokenRefresh = false;
  private readonly isEnabledFn: (() => Promise<boolean>) | undefined;
  private enabledResolved: boolean | undefined;
  private enabledRetryAfterMs = 0;
  private readonly enabledFailureTtlMs: number;
  private readonly onWarning: ((message: string) => void) | undefined;
  private readonly warnedCauses = new Set<string>();
  private tokenPromise: Promise<string | undefined> | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly activeSpans = new Set<BuiltInSpan>();
  private readonly queue: QueuedOtlpSpan[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private pendingFlush = false;
  private disposed = false;
  private exiting = false;

  constructor(options: BuiltInTracerOptions) {
    this.url = tracesEndpoint(options.url ?? DEFAULT_OTLP_TRACES_URL);
    this.serviceName = options.serviceName ?? "beachside";
    this.requireParentSpan = options.requireParentSpan ?? false;
    this.token = options.token;
    this.defaultSandboxId = options.defaultSandboxId;
    this.resolveTokenFn = options.resolveToken;
    this.isEnabledFn = options.isEnabled;
    this.enabledFailureTtlMs = Math.max(0, options.enabledFailureTtlMs ?? 30_000);
    this.onWarning = options.onWarning;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
    this.flushIntervalMs = Math.max(10, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS);
  }

  private warnOnce(key: string, message: string): void {
    if (!this.onWarning || this.warnedCauses.has(key)) return;
    this.warnedCauses.add(key);

    try {
      this.onWarning(message);
    } catch {
      // A failing warning callback must never break span export or SDK operations.
    }
  }

  /** Whether an SDK span should be recorded on this tracer in the given or active parent context. */
  shouldRecordSpan(parent?: Context): boolean {
    if (!this.requireParentSpan) return true;

    const ctx = parent ?? activeBuiltInContext();
    const sc = ctx ? trace.getSpanContext(ctx) : undefined;

    return Boolean(sc && trace.isSpanContextValid(sc));
  }

  /**
   * Update the bearer token used for subsequent OTLP exports. When called inside an active
   * `runSpan` trace, updates only that trace's token without affecting other traces' queued spans.
   */
  setToken(token: string): void {
    const scope = activeTraceScope();

    if (scope) {
      scope.token = token;

      return;
    }

    this.token = token;
    this.tokenExpiresAtMs = undefined;
  }

  /**
   * Stamp `beachside.sandbox.id` onto open spans, queued spans missing it, and future spans.
   * When called inside an active `runSpan` trace, only spans belonging to that trace are stamped.
   */
  stampSandboxId(sandboxId: string): void {
    if (!/^sbx_[0-9a-zA-Z_-]{16,32}$/.test(sandboxId)) return;

    const scope = activeTraceScope();

    if (scope) {
      scope.defaultSandboxId = sandboxId;
    } else {
      this.defaultSandboxId = sandboxId;
    }

    const targetTraceId = scope?.traceId;

    for (const span of this.activeSpans) {
      if (targetTraceId && span.spanContext().traceId !== targetTraceId) continue;

      if (span.isRecording() && !span.hasAttribute("beachside.sandbox.id")) {
        span.setAttribute("beachside.sandbox.id", sandboxId);
      }
    }

    for (const entry of this.queue) {
      if (targetTraceId && entry.span.traceId !== targetTraceId) continue;

      if (!entry.span.attributes.some((attr) => attr.key === "beachside.sandbox.id")) {
        entry.span.attributes.push({
          key: "beachside.sandbox.id",
          value: { stringValue: sandboxId },
        });
      }
    }
  }

  /**
   * Run `fn` inside a span on this tracer, propagating its context to nested SDK calls and guest
   * `TRACEPARENT`. Per-trace `sandboxId` and `token` are isolated to the active trace context so
   * sequential or concurrent root traces on a shared tracer never cross-contaminate.
   */
  async runSpan<T>(
    name: string,
    options: BuiltInSpanRunOptions,
    fn: (span: Span, traceparent: string) => Promise<T>,
  ): Promise<T> {
    const safeSandboxId =
      options.sandboxId && /^sbx_[0-9a-zA-Z_-]{16,32}$/.test(options.sandboxId)
        ? options.sandboxId
        : undefined;

    const parentCtx = activeBuiltInContext();
    const parentSc = parentCtx ? trace.getSpanContext(parentCtx) : undefined;
    const isNested = Boolean(parentSc && trace.isSpanContextValid(parentSc));
    const parentScope = isNested ? activeTraceScope(parentCtx) : undefined;

    const scope: BuiltInTraceScope = parentScope ?? {
      traceId: parentSc?.traceId ?? "",
      defaultSandboxId: safeSandboxId,
      token: options.token,
    };

    if (parentScope) {
      if (options.token) parentScope.token = options.token;

      if (safeSandboxId) this.stampSandboxId(safeSandboxId);
    }

    const span = this.startSpanWithScope(
      name,
      {
        kind: options.kind ?? SpanKind.CLIENT,
        attributes: {
          "beachside.operation.name": name,
          ...(safeSandboxId && { "beachside.sandbox.id": safeSandboxId }),
          ...options.attributes,
        },
      },
      parentCtx ?? ROOT_CONTEXT,
      scope,
    );

    const sc = span.spanContext();

    if (!scope.traceId) scope.traceId = sc.traceId;

    const traceparent = `00-${sc.traceId}-${sc.spanId}-${sc.traceFlags & 1 ? "01" : "00"}`;

    const childCtx = trace
      .setSpan(parentCtx ?? ROOT_CONTEXT, span)
      .setValue(TRACE_SCOPE_KEY, scope);

    try {
      const result = await withBuiltInContext(childCtx, () => fn(span, traceparent));
      span.setStatus({ code: SpanStatusCode.OK });

      return result;
    } catch (cause) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: cause instanceof Error ? cause.name : "Error",
      });
      throw cause;
    } finally {
      span.end();

      if (!isNested) {
        await this.flushBounded(options.flushTimeoutMs ?? 500);
      }
    }
  }

  /** Called by the shared process beforeExit hook when this tracer still holds queued spans. */
  flushOnExit(): void {
    this.exiting = true;

    if (this.queue.length > 0 && !this.inFlight) void this.flush();
    else if (this.queue.length === 0) untrackPendingTracer(this);
  }

  startSpan(name: string, options: SpanOptions = {}, parent?: Context): Span {
    return this.startSpanWithScope(name, options, parent, activeTraceScope(parent));
  }

  private startSpanWithScope(
    name: string,
    options: SpanOptions,
    parent: Context | undefined,
    scope: BuiltInTraceScope | undefined,
  ): Span {
    const parentSpanContext = parent ? trace.getSpanContext(parent) : undefined;

    const span = new BuiltInSpan(
      name,
      options,
      parentSpanContext,
      (record) => {
        this.enqueue(record, scope);
      },
      (finished) => {
        this.activeSpans.delete(finished);
      },
    );

    this.activeSpans.add(span);

    return span;
  }

  /** Build an OTLP/HTTP JSON ExportTraceServiceRequest payload for the given spans. */
  buildPayload(spans: OtlpSpan[]): OtlpExportTraceServiceRequest {
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: this.serviceName } },
              { key: "telemetry.sdk.name", value: { stringValue: "beachside" } },
              { key: "telemetry.sdk.version", value: { stringValue: packageMetadata.version } },
              { key: "telemetry.sdk.language", value: { stringValue: "nodejs" } },
            ],
          },
          scopeSpans: [
            {
              scope: {
                name: "beachside",
                version: packageMetadata.version,
              },
              spans,
            },
          ],
        },
      ],
    };
  }

  /** Flush all queued spans; never throws. */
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
      (progressed) => {
        this.inFlight = undefined;

        if (!progressed) {
          this.pendingFlush = false;

          if (this.queue.length > 0 && !this.disposed && !this.exiting) this.armTimer();
          else untrackPendingTracer(this);

          return;
        }

        if (this.pendingFlush || this.queue.length >= this.batchSize) {
          this.pendingFlush = false;

          if (this.queue.length > 0) void this.flush();
          else untrackPendingTracer(this);
        } else if (this.queue.length > 0 && (this.disposed || this.exiting)) {
          void this.flush();
        } else if (this.queue.length > 0) {
          this.armTimer();
        } else {
          untrackPendingTracer(this);
        }
      },
      () => {
        this.inFlight = undefined;
      },
    );

    this.inFlight = work;

    return work;
  }

  /** Flush queued spans, waiting at most `maxWaitMs` so close never stalls on a slow endpoint. */
  async flushBounded(maxWaitMs = 500): Promise<void> {
    if (this.queue.length === 0 && !this.inFlight) return;

    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, maxWaitMs));

      if (typeof timer === "object" && "unref" in timer) timer.unref();
    });

    try {
      await Promise.race([this.flush(), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Stop timers and trigger a fire-and-forget flush of remaining spans. */
  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.clearTimer();
    }

    if (this.queue.length > 0) void this.flush();
    else untrackPendingTracer(this);
  }

  private enqueue(span: OtlpSpan, scope?: BuiltInTraceScope): void {
    if (this.disposed) return;

    const defaultSandboxId = scope?.defaultSandboxId ?? this.defaultSandboxId;

    if (defaultSandboxId && !span.attributes.some((attr) => attr.key === "beachside.sandbox.id")) {
      span.attributes.push({
        key: "beachside.sandbox.id",
        value: { stringValue: defaultSandboxId },
      });
    }

    if (this.queue.length >= MAX_QUEUE_SIZE) this.queue.shift();
    this.queue.push({ span, scope });
    trackPendingTracer(this);

    if (this.queue.length >= this.batchSize) {
      void this.flush();

      return;
    }

    this.armTimer();
  }

  private armTimer(): void {
    if (this.timer !== undefined) return;

    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.flushIntervalMs);

    // Never keep the Node/Bun event loop alive waiting on a periodic flush timer.
    if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async ensureToken(): Promise<string | undefined> {
    if (
      this.token &&
      (this.tokenExpiresAtMs === undefined || Date.now() < this.tokenExpiresAtMs - 60_000)
    ) {
      return this.token;
    }

    if (!this.resolveTokenFn) return this.token;

    if (!this.tokenPromise) {
      const refresh = this.forceTokenRefresh;
      this.forceTokenRefresh = false;

      this.tokenPromise = this.resolveTokenFn(refresh ? { refresh: true } : undefined)
        .then((resolved) => {
          if (!resolved) return undefined;

          const nextToken = typeof resolved === "string" ? resolved : resolved.token;

          const nextExpiresAt =
            typeof resolved === "string" || !resolved.expiresAt
              ? undefined
              : Date.parse(resolved.expiresAt);

          if (nextToken) {
            this.token = nextToken;
            this.tokenExpiresAtMs = Number.isFinite(nextExpiresAt) ? nextExpiresAt : undefined;
          }

          return nextToken;
        })
        .catch(() => undefined)
        .finally(() => {
          this.tokenPromise = undefined;
        });
    }

    return this.tokenPromise;
  }

  private async postBatch(body: string, token: string): Promise<Response> {
    return this.fetchImpl(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: "error",
    });
  }

  private warnForStatus(status: number): void {
    this.warnOnce(`http_${status}`, `Beachside trace export rejected (HTTP ${status}).`);
  }

  private async drain(): Promise<boolean> {
    if (this.isEnabledFn) {
      if (this.enabledResolved === undefined && Date.now() >= this.enabledRetryAfterMs) {
        try {
          this.enabledResolved = await this.isEnabledFn();
        } catch {
          this.enabledRetryAfterMs = Date.now() + this.enabledFailureTtlMs;
        }
      }

      if (this.enabledResolved === false) {
        this.queue.length = 0;
        untrackPendingTracer(this);

        return false;
      }
    }

    let progressed = false;

    while (this.queue.length > 0) {
      const headToken = this.queue[0]!.scope?.token;
      let token: string | undefined;
      let fromScope = false;

      if (headToken) {
        token = headToken;
        fromScope = true;
      } else {
        token = await this.ensureToken();

        if (!token) {
          if (this.resolveTokenFn) {
            this.warnOnce(
              "token_unavailable",
              "Beachside trace export skipped: could not obtain a trace ingest token.",
            );
          }

          const firstScoped = this.queue.find((entry) => entry.scope?.token);

          if (firstScoped?.scope?.token) {
            token = firstScoped.scope.token;
            fromScope = true;
          } else {
            return progressed;
          }
        }
      }

      const batch: OtlpSpan[] = [];
      const remaining: QueuedOtlpSpan[] = [];

      for (const entry of this.queue) {
        const matches = fromScope ? entry.scope?.token === token : !entry.scope?.token;

        if (matches && batch.length < this.batchSize) {
          batch.push(entry.span);
        } else {
          remaining.push(entry);
        }
      }

      this.queue.length = 0;
      this.queue.push(...remaining);

      if (batch.length === 0) continue;

      progressed = true;

      try {
        const body = JSON.stringify(this.buildPayload(batch));
        let response = await this.postBatch(body, token);

        if (response.status === 401 && !fromScope && this.resolveTokenFn) {
          await response.body?.cancel?.().catch(() => undefined);
          this.token = undefined;
          this.tokenExpiresAtMs = undefined;
          this.forceTokenRefresh = true;

          const refreshed = await this.ensureToken();

          if (refreshed) {
            response = await this.postBatch(body, refreshed);

            if (!response.ok) this.warnForStatus(response.status);
          } else {
            this.warnOnce(
              "http_401",
              "Beachside trace export rejected (HTTP 401) and token refresh failed.",
            );

            continue;
          }
        } else if (!response.ok) {
          this.warnForStatus(response.status);
        }

        await response.body?.cancel?.().catch(() => undefined);
      } catch (cause) {
        // Fire-and-forget: export failures never throw or slow operations, but warn once.
        this.warnOnce(
          "network_error",
          `Beachside trace export failed (${cause instanceof Error ? cause.message : String(cause)}).`,
        );
      }
    }

    return progressed;
  }
}

/**
 * Create a built-in tracer when Beachside Cloud is enabled (static token or lazy token resolver
 * such as GitHub Actions OIDC), unless tracing is explicitly disabled (`cloud: false`,
 * `tracing: false`, `cloud.trace: false`, `BEACHSIDE_TRACES=0`, or `BEACHSIDE_CLOUD_REPORTING=0`,
 * which disables Cloud reporting and Cloud tracing outright) or an explicit provider is supplied.
 */
export function resolveBuiltInTracer(
  cloud: false | BuiltInTracesConfig | undefined,
  tracing: false | { tracerProvider?: unknown } | undefined,
  resolveToken?: (options?: { refresh?: boolean }) => Promise<ResolvedBuiltInToken | undefined>,
  options?: {
    isEnabled?: () => Promise<boolean>;
    onWarning?: (message: string) => void;
    configTrace?: boolean;
  },
): BuiltInTracer | null {
  if (cloud === false || tracing === false || (tracing && tracing.tracerProvider)) return null;

  const config = cloud;
  const env = readProcessEnv();
  const token = config?.token ?? env.BEACHSIDE_TOKEN;

  if (!token && !resolveToken) return null;

  const warn = options?.onWarning ?? config?.onTraceWarning;
  const configTracesUrl = config?.tracesUrl?.trim() || undefined;

  const policy = resolveTracePolicy({
    flag: config?.trace ?? config?.traces,
    flagReason: "cloud.trace",
    env,
    configTrace: options?.configTrace,
    signedIn: true,
    cloudUrl: config?.url,
    tracesUrl: configTracesUrl,
  });

  if (!policy.enabled || !policy.endpoint) {
    if (policy.source === "missing_traces_url") {
      if (configTracesUrl) {
        // Explicit programmatic cloud.tracesUrl fails fast with INVALID_ARGUMENT.
        tracesEndpoint(configTracesUrl);
      }

      const envTracesUrl = env.BEACHSIDE_TRACES_URL?.trim() || undefined;

      if (envTracesUrl) {
        try {
          warn?.(
            `Invalid BEACHSIDE_TRACES_URL (${envTracesUrl}); running untraced (use https, or http for localhost).`,
          );
        } catch {
          // Warning callback must not fail connect.
        }
      }
    }

    return null;
  }

  return new BuiltInTracer({
    url: policy.endpoint,
    ...(resolveToken ? { resolveToken } : { token }),
    ...(!policy.explicit && options?.isEnabled && { isEnabled: options.isEnabled }),
    ...(warn && { onWarning: warn }),
    ...(config?.fetch && { fetch: config.fetch }),
  });
}
