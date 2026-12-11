/* oxlint-disable anti-slop/no-runtime-typeof -- OTLP JSON encoding inspects primitive attribute values in memory without external serialization dependencies. */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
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
import { DEFAULT_CLOUD_URL, resolveTraceEndpoints } from "./trace";
import { BeachsideError } from "./resource";

export const DEFAULT_OTLP_TRACES_URL = "https://otlp.beachside.sh/v1/traces";

const MAX_ATTRIBUTES = 128;
const MAX_EVENTS = 128;
const MAX_LINKS = 128;
const MAX_QUEUE_SIZE = 2048;
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_EXPORT_TIMEOUT_MS = 5000;

const onValues = ["1", "true", "on", "yes", "y"];
const offValues = ["0", "false", "off", "no", "n"];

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
  fetch?: typeof fetch;
  batchSize?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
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

const builtInContextStorage = new AsyncLocalStorage<Context>();
const builtInTracerStorage = new AsyncLocalStorage<BuiltInTracer>();
const builtInRootSpanStorage = new AsyncLocalStorage<Span>();

/** Active context for the built-in tracer, isolated from OTel globals. */
export function activeBuiltInContext(): Context | undefined {
  return builtInContextStorage.getStore();
}

/** Active built-in tracer for a scoped CLI root trace, isolated from OTel globals. */
export function activeBuiltInTracer(): BuiltInTracer | undefined {
  return builtInTracerStorage.getStore();
}

/**
 * Stamp `beachside.sandbox.id` onto the active built-in span, the root span, and any
 * queued/future spans on the active built-in tracer (e.g. after `claimName` obtains a
 * Beachside Cloud sandbox id inside a unified `run` or `create` trace).
 */
export function noteBuiltInRootSandboxId(sandboxId: string | undefined): void {
  if (!sandboxId || !/^sbx_[0-9a-zA-Z_-]{16,32}$/.test(sandboxId)) return;

  const ctx = activeBuiltInContext();
  const activeSpan = ctx ? trace.getSpan(ctx) : undefined;

  if (activeSpan && activeSpan.isRecording()) {
    activeSpan.setAttribute("beachside.sandbox.id", sandboxId);
  }

  const rootSpan = builtInRootSpanStorage.getStore();

  if (rootSpan && rootSpan !== activeSpan && rootSpan.isRecording()) {
    rootSpan.setAttribute("beachside.sandbox.id", sandboxId);
  }

  activeBuiltInTracer()?.stampSandboxId(sandboxId);
}

/**
 * Update the bearer token used by the active built-in root tracer (e.g. after re-minting
 * a sandbox-scoped or longer-TTL token once the sandbox id is known).
 */
export function updateBuiltInRootToken(token: string | undefined): void {
  if (!token) return;
  activeBuiltInTracer()?.setToken(token);
}

/**
 * Run an operation inside a root span recorded by a scoped `BuiltInTracer`, sharing both the
 * tracer and its span context via `AsyncLocalStorage` so nested SDK operations and guest
 * `TRACEPARENT` propagation join the same trace. Flushes bounded before returning.
 */
export async function runWithBuiltInRootSpan<T>(
  options: {
    name: string;
    token: string;
    url?: string;
    serviceName?: string;
    sandboxId?: string;
    fetch?: typeof fetch;
    flushTimeoutMs?: number;
  },
  fn: (traceparent: string) => Promise<T>,
): Promise<T> {
  const safeSandboxId =
    options.sandboxId && /^sbx_[0-9a-zA-Z_-]{16,32}$/.test(options.sandboxId)
      ? options.sandboxId
      : undefined;

  const spanAttributes = {
    "beachside.operation.name": options.name,
    ...(safeSandboxId && { "beachside.sandbox.id": safeSandboxId }),
  };

  const existingTracer = activeBuiltInTracer();
  const existingCtx = activeBuiltInContext();

  if (existingTracer && existingCtx) {
    if (safeSandboxId) noteBuiltInRootSandboxId(safeSandboxId);

    const child = existingTracer.startSpan(
      options.name,
      {
        kind: SpanKind.CLIENT,
        attributes: spanAttributes,
      },
      existingCtx,
    );

    const sc = child.spanContext();
    const traceparent = `00-${sc.traceId}-${sc.spanId}-${sc.traceFlags & 1 ? "01" : "00"}`;
    const childCtx = trace.setSpan(existingCtx, child);

    try {
      const result = await builtInContextStorage.run(childCtx, () => fn(traceparent));

      child.setStatus({ code: SpanStatusCode.OK });

      return result;
    } catch (cause) {
      child.setStatus({
        code: SpanStatusCode.ERROR,
        message: cause instanceof Error ? cause.name : "Error",
      });
      throw cause;
    } finally {
      child.end();
    }
  }

  const env = readProcessEnv();
  const envTracesUrl = env.BEACHSIDE_TRACES_URL?.trim() || undefined;
  const url = options.url ?? envTracesUrl ?? DEFAULT_OTLP_TRACES_URL;

  const tracer = new BuiltInTracer({
    url,
    token: options.token,
    ...(safeSandboxId && { defaultSandboxId: safeSandboxId }),
    ...(options.serviceName && { serviceName: options.serviceName }),
    ...(options.fetch && { fetch: options.fetch }),
  });

  const span = tracer.startSpan(options.name, {
    kind: SpanKind.CLIENT,
    attributes: spanAttributes,
  });

  const sc = span.spanContext();
  const traceparent = `00-${sc.traceId}-${sc.spanId}-${sc.traceFlags & 1 ? "01" : "00"}`;
  const ctx = trace.setSpan(ROOT_CONTEXT, span);

  try {
    const result = await builtInTracerStorage.run(tracer, () =>
      builtInRootSpanStorage.run(span, () => builtInContextStorage.run(ctx, () => fn(traceparent))),
    );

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
    await tracer.flushBounded(options.flushTimeoutMs ?? 500);
    tracer.dispose();
  }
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

    this.onEnd(record);
  }

  /** Mark the span ended without enqueuing it for export. */
  discard(): void {
    this.ended = true;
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
  private readonly queue: OtlpSpan[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private pendingFlush = false;
  private disposed = false;
  private exiting = false;

  constructor(options: BuiltInTracerOptions) {
    this.url = tracesEndpoint(options.url ?? DEFAULT_OTLP_TRACES_URL);
    this.serviceName = options.serviceName ?? "beachside";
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

  /** Update the bearer token used for subsequent OTLP exports. */
  setToken(token: string): void {
    this.token = token;
    this.tokenExpiresAtMs = undefined;
  }

  /** Stamp `beachside.sandbox.id` onto all queued spans missing it and future spans on this tracer. */
  stampSandboxId(sandboxId: string): void {
    if (!/^sbx_[0-9a-zA-Z_-]{16,32}$/.test(sandboxId)) return;
    this.defaultSandboxId = sandboxId;

    for (const span of this.queue) {
      if (!span.attributes.some((attr) => attr.key === "beachside.sandbox.id")) {
        span.attributes.push({
          key: "beachside.sandbox.id",
          value: { stringValue: sandboxId },
        });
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
    const parentSpanContext = parent ? trace.getSpanContext(parent) : undefined;

    return new BuiltInSpan(name, options, parentSpanContext, (span) => {
      this.enqueue(span);
    });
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

    if (this.queue.length === 0) return this.inFlight ?? Promise.resolve();

    if (this.inFlight) {
      this.pendingFlush = true;

      return this.inFlight.then(() => (this.queue.length > 0 ? this.flush() : undefined));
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

  private enqueue(span: OtlpSpan): void {
    if (this.disposed) return;

    if (
      this.defaultSandboxId &&
      !span.attributes.some((attr) => attr.key === "beachside.sandbox.id")
    ) {
      span.attributes.push({
        key: "beachside.sandbox.id",
        value: { stringValue: this.defaultSandboxId },
      });
    }

    if (this.queue.length >= MAX_QUEUE_SIZE) this.queue.shift();
    this.queue.push(span);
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
      const token = await this.ensureToken();

      if (!token) {
        if (this.resolveTokenFn) {
          this.warnOnce(
            "token_unavailable",
            "Beachside trace export skipped: could not obtain a trace ingest token.",
          );
        }

        return progressed;
      }

      progressed = true;

      const batch = this.queue.splice(0, this.batchSize);

      try {
        const body = JSON.stringify(this.buildPayload(batch));
        let response = await this.postBatch(body, token);

        if (response.status === 401 && this.resolveTokenFn) {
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
 * `tracing: false`, `cloud.trace: false`, `BEACHSIDE_TRACES=0`, or `BEACHSIDE_CLOUD_REPORTING=0`
 * without explicit `trace: true` / `BEACHSIDE_TRACES=1`) or an explicit provider is supplied.
 */
export function resolveBuiltInTracer(
  cloud: false | BuiltInTracesConfig | undefined,
  tracing: false | { tracerProvider?: unknown } | undefined,
  resolveToken?: (options?: { refresh?: boolean }) => Promise<ResolvedBuiltInToken | undefined>,
  options?: { isEnabled?: () => Promise<boolean>; onWarning?: (message: string) => void },
): BuiltInTracer | null {
  if (cloud === false || tracing === false || (tracing && tracing.tracerProvider)) return null;

  const config = cloud;
  const traceOption = config?.trace ?? config?.traces;

  if (traceOption === false) return null;

  const env = readProcessEnv();
  const envTraces = env.BEACHSIDE_TRACES?.trim().toLowerCase() ?? "";
  const explicitOn = traceOption === true || onValues.includes(envTraces);
  const explicitOff = traceOption !== true && offValues.includes(envTraces);

  if (explicitOff) return null;

  const reportingOff = offValues.includes(
    env.BEACHSIDE_CLOUD_REPORTING?.trim().toLowerCase() ?? "",
  );

  if (!explicitOn && reportingOff) return null;

  const token = config?.token ?? env.BEACHSIDE_TOKEN;

  if (!token && !resolveToken) return null;

  const warn = options?.onWarning ?? config?.onTraceWarning;

  const configTracesUrl = config?.tracesUrl?.trim() || undefined;
  const envTracesUrl = env.BEACHSIDE_TRACES_URL?.trim() || undefined;

  let resolvedUrl = DEFAULT_OTLP_TRACES_URL;

  if (configTracesUrl) {
    resolvedUrl = tracesEndpoint(configTracesUrl);
  } else if (envTracesUrl) {
    const parsed = resolveTraceEndpoints({ tracesUrl: envTracesUrl });

    if (!parsed) {
      try {
        warn?.(
          `Invalid BEACHSIDE_TRACES_URL (${envTracesUrl}); running untraced (use https, or http for localhost).`,
        );
      } catch {
        // Warning callback must not fail connect.
      }

      return null;
    }

    resolvedUrl = parsed.tracesUrl;
  } else {
    // Never send a self-hosted or local dev control plane's token to hosted otlp.beachside.sh implicitly.
    const configuredCloudUrl = config?.url ?? (env.BEACHSIDE_CLOUD_URL || undefined);

    if (configuredCloudUrl) {
      let origin: string;

      try {
        origin = new URL(configuredCloudUrl).origin;
      } catch {
        return null;
      }

      if (origin !== new URL(DEFAULT_CLOUD_URL).origin) return null;
    }
  }

  return new BuiltInTracer({
    url: resolvedUrl,
    ...(resolveToken ? { resolveToken } : { token }),
    ...(!explicitOn && options?.isEnabled && { isEnabled: options.isEnabled }),
    ...(warn && { onWarning: warn }),
    ...(config?.fetch && { fetch: config.fetch }),
  });
}
