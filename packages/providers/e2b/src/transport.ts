import {
  Sandbox,
  SandboxError,
  SandboxNotFoundError,
  AuthenticationError,
  InvalidArgumentError,
  RateLimitError,
  ALL_TRAFFIC,
  Secret,
  SecretError,
  ServiceBusyError,
  Template,
  TemplateError,
  Volume,
} from "e2b";
import {
  AdapterError,
  type AdapterErrorCode,
  AdapterFilesystemError,
  type DirectoryResult,
  type FileStat,
  type NativeProcess,
  type ProcessStartContext,
} from "@beachside/adapter";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { startProcess } from "./process-native";
import type { E2BProcessOptions, E2BProcessReference } from "./process-contract";
import { guestFilesystem, directoryValue, statValue } from "./filesystem-native";
import {
  classifyWriteFailure,
  E2BWriteFailure,
  isOpenDenied,
  streamFailureReason,
  type StreamStep,
} from "./write-failure";

export const E2B_ENDPOINT = "https://api.e2b.app";

export const MAX_BYTES = 1_048_576;

/** A positive guest rejection, never inferred from error text. */
export class E2BDirectoryRejected extends AdapterError {
  constructor() {
    super("INVALID_ARGUMENT", "E2B path is not a directory");
  }
}

/** The Beachside code for an E2B status that refused a fork before any effect. */
function forkRefusal(status: number): AdapterErrorCode {
  if (status === 400) return "INVALID_ARGUMENT";

  if (status === 401) return "UNAUTHENTICATED";

  if (status === 403) return "FORBIDDEN";

  if (status === 404) return "NOT_FOUND";

  if (status === 409) return "CONFLICT";

  if (status === 429) return "RATE_LIMIT";

  return "UNAVAILABLE";
}

class NativeReadError extends AdapterError {
  constructor(readonly statusCode: number) {
    super(
      statusCode === 404
        ? "NOT_FOUND"
        : [401, 403].includes(statusCode)
          ? "FORBIDDEN"
          : "UNAVAILABLE",
      `E2B state read failed (${statusCode})`,
    );
  }
}

/** An E2B create refused before any sandbox existed; carries E2B's own reason. */
export class E2BCreateRejected extends AdapterError {}

const createRejections = new Map<number, ConstructorParameters<typeof AdapterError>[0]>([
  [400, "INVALID_ARGUMENT"],
  [403, "FORBIDDEN"],
  [404, "NOT_FOUND"],
  [422, "INVALID_ARGUMENT"],
]);

/**
 * Classify a Sandbox.create failure. The pinned SDK raises AuthenticationError (401),
 * RateLimitError (429) and InvalidArgumentError (local validation) before a sandbox
 * exists, and SandboxError.statusCode for other HTTP rejections. TemplateError follows
 * a created-then-killed sandbox, and 5xx or transport loss are uncertain.
 */
export function createRejection(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- thrown native values are classified here.
  error: unknown,
  apiKey: string,
  values: readonly string[] = [],
): E2BCreateRejected | undefined {
  if (!(error instanceof Error) || error instanceof TemplateError) return undefined;

  const code =
    error instanceof AuthenticationError
      ? "UNAUTHENTICATED"
      : error instanceof RateLimitError
        ? "RATE_LIMIT"
        : error instanceof InvalidArgumentError
          ? "INVALID_ARGUMENT"
          : error instanceof SandboxError && error.statusCode !== undefined
            ? createRejections.get(error.statusCode)
            : undefined;

  if (!code) return undefined;

  // Create-time environment values may be secrets; a native echo never reaches a message.
  const detail = [apiKey, ...values]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .reduce((message, secret) => message.replaceAll(secret, "[redacted]"), error.message)
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    .slice(0, 300);

  return new E2BCreateRejected(code, `E2B rejected sandbox creation${detail ? `: ${detail}` : ""}`);
}

/**
 * Classify a Secret.create failure. The pinned SDK raises AuthenticationError (401) and
 * RateLimitError (429), ServiceBusyError (503, nothing changed) and SecretError with the HTTP
 * status at the start of its message for other refusals. Anything else is uncertain.
 */
export function secretRejection(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- thrown native values are classified here.
  error: unknown,
  apiKey: string,
  value: string,
): E2BCreateRejected | undefined {
  if (!(error instanceof Error)) return undefined;

  const status = error instanceof SecretError ? Number(/^(\d{3}):/.exec(error.message)?.[1]) : NaN;

  const code =
    error instanceof AuthenticationError
      ? "UNAUTHENTICATED"
      : error instanceof RateLimitError
        ? "RATE_LIMIT"
        : error instanceof ServiceBusyError
          ? "UNAVAILABLE"
          : status === 409
            ? "CONFLICT"
            : createRejections.get(status);

  if (!code) return undefined;

  const detail = [apiKey, value]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .reduce((message, secret) => message.replaceAll(secret, "[redacted]"), error.message)
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    .slice(0, 300);

  return new E2BCreateRejected(
    code,
    `E2B rejected a brokered secret${detail ? `: ${detail}` : ""}`,
  );
}

export class E2BLifecycleRejected extends AdapterError {
  constructor(status: number) {
    super(
      status === 404
        ? "NOT_FOUND"
        : [401, 403].includes(status)
          ? "FORBIDDEN"
          : status === 429
            ? "RATE_LIMIT"
            : "INVALID_ARGUMENT",
      `E2B lifecycle mutation rejected (${status})`,
    );
  }
}

export class E2BRenewRejected extends AdapterError {
  constructor(status: number) {
    super(
      status === 404
        ? "NOT_FOUND"
        : [401, 403].includes(status)
          ? "FORBIDDEN"
          : status === 409
            ? "CONFLICT"
            : status === 429
              ? "RATE_LIMIT"
              : "INVALID_ARGUMENT",
      `E2B renewal rejected (${status})`,
    );
  }
}

/** Positive native rejection; messages and response bodies never enter recovery. */
export class E2BVolumeCreateRejected extends Error {
  constructor(readonly status: 400 | 401 | 403) {
    super(`E2B volume creation rejected (${status})`);
    this.name = "E2BVolumeCreateRejected";
  }
}

const Templates = z
  .array(
    z.object({
      templateID: z
        .string()
        .min(1)
        .max(128)
        .regex(/^[A-Za-z0-9_-]+$/),
      buildID: z.string().min(1).max(128),
      buildStatus: z.enum(["building", "waiting", "ready", "error"]),
      names: z.array(z.string().min(1).max(256)).max(100),
      /** Native size fixed at build: whole vCPUs and MiB of memory. */
      cpuCount: z.number().optional(),
      memoryMB: z.number().optional(),
    }),
  )
  .max(100);

export type E2BRecord = {
  id: string;
  templateId: string;
  metadata: Record<string, string>;
  state: string;
  /** When the sandbox started; listings report it, detail reads may not. */
  startedAt?: string;
  endAt?: string | null;
  domain?: string;
  allowPublicTraffic?: boolean;
  /** Native egress rules; an allowlist sandbox denies 0.0.0.0/0 and allows its entries. */
  allowOut?: string[];
  denyOut?: string[];
  lifecycle?: { onTimeout?: string; autoResume?: boolean };
  envdVersion?: string;
  /** Native detail proves guest IO can attach without resuming or changing lifetime. */
  attachmentReady?: boolean;
  volumeMounts?: { name: string; path: string }[];
  /** The sandbox's native size: whole vCPUs and MiB of memory. */
  cpuCount?: number;
  memoryMB?: number;
};

/** An E2B template build size; E2B fixes it when the template is built. */
export type E2BTemplateSize = { cpuCount?: number; memoryMB?: number };

export type E2BTemplateState = {
  templateId: string;
  names: string[];
  public: boolean;
  builds: { buildId: string; status: "building" | "waiting" | "ready" | "error" }[];
};

/** One team template from the native template inventory. */
export type E2BTemplateSummary = {
  templateId: string;
  buildId: string;
  buildStatus: "building" | "waiting" | "ready" | "error";
  names: string[];
};

/** A definitive native refusal to delete a template; nothing was deleted. */
export class E2BTemplateDeleteRejected extends Error {
  constructor(readonly status: 400 | 401 | 403) {
    super(`E2B template deletion rejected (${status})`);
  }
}

export type E2BStateTransport = {
  template(id: string): Promise<E2BTemplateState | null>;
  /** One bounded page of team templates; absent on transports without image inventory. */
  templates?(input: {
    teamId?: string;
    limit: number;
    cursor?: string;
  }): Promise<{ items: E2BTemplateSummary[]; nextCursor?: string }>;
  /** One native template DELETE; false when the template was already absent (404). */
  deleteTemplate?(id: string, signal?: AbortSignal): Promise<boolean>;
  verifyAddress(id: string, names?: string[]): Promise<void>;
  tags(id: string): Promise<{ tag: string; buildId: string }[]>;
  /**
   * One native fork of a running sandbox. `refused` means E2B started no fork; a thrown error
   * leaves the outcome uncertain.
   */
  fork?: (
    id: string,
    timeoutSeconds: number,
    signal: AbortSignal,
  ) => Promise<
    | { status: "forked"; id: string }
    | { status: "refused"; code: AdapterErrorCode; message: string }
  >;
  /** `memory: false` requests a filesystem-only snapshot; omitted captures memory too. */
  capture(
    id: string,
    name?: string,
    signal?: AbortSignal,
    memory?: boolean,
  ): Promise<{ snapshotId: string; names: string[] }>;
  snapshots(input: {
    limit: number;
    name?: string;
    sandboxId?: string;
    cursor?: string;
  }): Promise<{ items: { snapshotId: string; names: string[] }[]; nextCursor?: string }>;
  deleteSnapshot(id: string, signal?: AbortSignal): Promise<boolean>;
  createVolume(name: string, signal?: AbortSignal): Promise<{ volumeId: string; name: string }>;
  volume(id: string): Promise<{ volumeId: string; name: string }>;
  volumes(): Promise<{ volumeId: string; name: string }[]>;
  deleteVolume(id: string, signal?: AbortSignal): Promise<boolean>;
};

export type E2BTransport = {
  state?: E2BStateTransport;
  verifyAuth(): Promise<void>;
  verifyTeam(teamId: string): Promise<void>;
  verifyTemplate(teamId: string | undefined, templateId: string): Promise<string>;
  /** The size a ready team template was built with; null when it is not listed with one. */
  templateSize?(
    teamId: string | undefined,
    templateId: string,
  ): Promise<{ cpuCount: number; memoryMB: number } | null>;
  buildImage(
    reference: string,
    name: string,
    size?: E2BTemplateSize,
  ): Promise<{ templateId: string; buildId: string }>;
  findBuild(
    teamId: string | undefined,
    name: string,
  ): Promise<{ templateId: string; buildId: string; status: string } | null>;
  create(input: {
    templateId: string;
    metadata: Record<string, string>;
    timeoutMs: number;
    allowInternetAccess: boolean;
    allowPublicTraffic?: boolean;
    /** Egress allowlist: native `allowOut` over a `denyOut` of all traffic. */
    allowOut?: readonly string[];
    volumeMounts?: Record<string, string>;
    /** Native sandbox-wide `envs`; values may be secrets and never enter messages. */
    env?: Record<string, string>;
    /** Headers the egress proxy sets per host, holding E2B secret references, never values. */
    headerRules?: Map<string, Record<string, string>>;
    signal?: AbortSignal;
  }): Promise<string>;
  /** E2B's project secrets: write-only values, referenced from network rules by name. */
  secrets?: {
    create(name: string, value: string, metadata: Record<string, string>): Promise<void>;
    list(): Promise<{ name: string; metadata: Record<string, string>; createdAt: Date }[]>;
    /** False when the secret was already gone. */
    destroy(name: string): Promise<boolean>;
    /** The reference a header value uses for the named secret. */
    fill(name: string): string;
  };
  get(id: string): Promise<E2BRecord | null>;
  list(
    metadata: Record<string, string>,
    limit: number,
    nextToken?: string,
  ): Promise<{ items: E2BRecord[]; nextToken?: string }>;
  /** `memory: false` pauses filesystem-only; resume then cold-boots. */
  suspend?: (id: string, signal: AbortSignal, memory?: boolean) => Promise<void>;
  /** `memory: false` resumes from disk only, so the sandbox always boots fresh. */
  resume?: (id: string, seconds: number, signal: AbortSignal, memory?: boolean) => Promise<void>;
  renew?: (id: string, seconds: number, signal: AbortSignal) => Promise<void>;
  /**
   * Reads the private-traffic token of a running sandbox. E2B returns it only from connect.
   * On a running sandbox connect only extends the lifetime, so `timeoutSeconds` should be the
   * remaining lifetime; `resumed` is true when E2B resumed a sandbox that paused after the
   * caller's running check, which then runs for `timeoutSeconds` from now.
   */
  trafficAccessToken?: (
    id: string,
    signal: AbortSignal,
    timeoutSeconds: number,
  ) => Promise<{ token: string | undefined; resumed: boolean; sandboxId: string }>;
  kill(id: string, signal?: AbortSignal): Promise<boolean>;
  run(
    id: string,
    script: string,
    options: { cwd?: string; env?: Record<string, string>; timeoutMs: number },
  ): Promise<string>;
  startText?: (
    id: string,
    script: string,
    options: E2BProcessOptions & { sustained?: boolean },
    ctx: ProcessStartContext,
  ) => Promise<NativeProcess>;
  reopenProcess?: (
    id: string,
    reference: E2BProcessReference,
    options: E2BProcessOptions,
    ctx: ProcessStartContext,
  ) => Promise<NativeProcess>;
  read(
    id: string,
    path: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; truncated: boolean }>;
  write(id: string, path: string, bytes: Uint8Array): Promise<void>;
  directory?: (id: string, path: string, signal: AbortSignal) => Promise<DirectoryResult>;
  stat?: (id: string, path: string, follow: boolean, signal: AbortSignal) => Promise<FileStat>;
  readStream?: (
    id: string,
    path: string,
    signal: AbortSignal,
  ) => Promise<ReadableStream<Uint8Array>>;
  writeStream?: (
    id: string,
    path: string,
    bytes: AsyncIterable<Uint8Array>,
    overwrite: boolean,
    signal: AbortSignal,
    retain?: (details: { temporaryPaths?: string[]; bytesTransferred?: number }) => void,
  ) => Promise<{ bytesWritten: number }>;
  transfer?: (
    id: string,
    source: string,
    destination: string,
    overwrite: boolean,
    move: boolean,
    signal: AbortSignal,
    retain?: (details: { temporaryPaths?: string[]; bytesTransferred?: number }) => void,
  ) => Promise<void>;
  mkdir?: (id: string, path: string, recursive: boolean, signal: AbortSignal) => Promise<void>;
  unlink?: (id: string, path: string, recursive: boolean, signal: AbortSignal) => Promise<void>;
  exists?: (id: string, path: string, signal: AbortSignal) => Promise<boolean>;
  makeDirectory?: (id: string, path: string, signal: AbortSignal) => Promise<void>;
  removeEntry?: (id: string, path: string, signal: AbortSignal) => Promise<void>;
  remove(id: string, path: string): Promise<void>;
  close(): void;
};

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function collectBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const result = new Uint8Array(maxBytes);
  const reader = stream.getReader();
  let used = 0;

  try {
    for (;;) {
      signal?.throwIfAborted();
      const part = await readChunk(reader, signal);
      signal?.throwIfAborted();

      if (part.done) return { bytes: result.slice(0, used), truncated: false };

      if (!(part.value instanceof Uint8Array)) throw new Error("E2B returned non-binary file data");
      const copy = Math.min(part.value.length, maxBytes - used);
      result.set(part.value.subarray(0, copy), used);
      used += copy;

      if (copy < part.value.length) {
        return { bytes: result, truncated: true };
      }
    }
  } finally {
    disposeFileReader(reader);
  }
}

function disposeFileReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void reader.cancel().catch(() => undefined);
  } catch {
    // Native stream cleanup is best effort and must not hold local cancellation.
  } finally {
    reader.releaseLock();
  }
}

function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal) {
  const pending = reader.read();

  if (!signal) return pending;

  return new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };

    signal.addEventListener("abort", abort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );

    if (signal.aborted) abort();
  });
}

/** Pinned e2b@2.63.0. Every control-plane call explicitly disables its 429 retry loop. */
export function createSdkTransport(apiKey: string, fetcher: typeof fetch = fetch): E2BTransport {
  const opts = {
    apiKey,
    retries: 0,
    domain: "e2b.app",
    apiUrl: E2B_ENDPOINT,
    sandboxUrl: "https://sandbox.e2b.app",
    debug: false,
    requestTimeoutMs: 30_000,
  } as const;

  const attachmentVersions = new WeakMap<Sandbox, string>();
  const processCredentials = new WeakMap<Sandbox, { id: string; token: string; version: string }>();

  const Detail = z.object({
    sandboxID: z.string(),
    templateID: z.string(),
    metadata: z.record(z.string(), z.string()),
    state: z.string(),
    envdVersion: z.string().optional(),
    envdAccessToken: z.string().min(1).max(8192).optional(),
    domain: z.string().nullish(),
    network: z
      .object({
        allowPublicTraffic: z.boolean().optional(),
        allowOut: z.array(z.string()).nullish(),
        denyOut: z.array(z.string()).nullish(),
      })
      .optional(),
    lifecycle: z
      .object({ onTimeout: z.string().optional(), autoResume: z.boolean().optional() })
      .optional(),
    endAt: z.string().nullable().optional(),
    volumeMounts: z.array(z.object({ name: z.string(), path: z.string() })).optional(),
    cpuCount: z.number().optional(),
    memoryMB: z.number().optional(),
  });

  async function lifecyclePost(
    path: string,
    body: { memory: boolean } | { timeout: number; memory?: false },
    signal: AbortSignal,
  ): Promise<void> {
    const response = await fetcher(`${E2B_ENDPOINT}${path}`, {
      method: "POST",
      headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });

    void response.body?.cancel().catch(() => undefined);

    if ([400, 401, 403, 404, 422, 429].includes(response.status))
      throw new E2BLifecycleRejected(response.status);

    if (!response.ok) throw new AdapterError("UNAVAILABLE", "E2B lifecycle response uncertain");
  }

  async function attach(
    id: string,
    logger?: { error(label: string, status: number): void },
    signal?: AbortSignal,
  ): Promise<Sandbox> {
    const response = await controlGet(`/sandboxes/${encodeURIComponent(id)}`, signal);
    const detail = await readNative(response, Detail, signal);

    if (detail.sandboxID !== id) throw new AdapterError("CONFLICT", "E2B identity differs");

    if (detail.state !== "running")
      throw new AdapterError("UNAVAILABLE", "E2B guest attachment requires running compute");

    if (detail.lifecycle?.autoResume !== false)
      throw new AdapterError(
        "UNAVAILABLE",
        "E2B guest attachment auto-resume policy is unverified",
      );

    if (!detail.envdAccessToken)
      throw new AdapterError("UNAVAILABLE", "E2B guest attachment token is unavailable");

    if (!detail.envdVersion)
      throw new AdapterError("UNAVAILABLE", "E2B guest attachment version is unavailable");

    if ((detail.domain ?? opts.domain) !== opts.domain)
      throw new AdapterError("UNAVAILABLE", "E2B guest attachment routing is unsupported");

    const sandbox = new Sandbox({
      ...opts,
      logger,
      sandboxId: id,
      envdVersion: detail.envdVersion,
      envdAccessToken: detail.envdAccessToken,
      sandboxDomain: detail.domain ?? opts.domain,
    });

    attachmentVersions.set(sandbox, detail.envdVersion);
    processCredentials.set(sandbox, {
      id,
      token: detail.envdAccessToken,
      version: detail.envdVersion,
    });

    return sandbox;
  }

  async function get(id: string): Promise<E2BRecord | null> {
    try {
      const response = await controlGet(`/sandboxes/${encodeURIComponent(id)}`);

      if (response.status === 404) return null;
      const info = await readNative(response, Detail);

      const record: E2BRecord = {
        id: info.sandboxID,
        templateId: info.templateID,
        metadata: info.metadata,
        state: info.state,
        envdVersion: info.envdVersion,
        attachmentReady:
          info.state === "running" &&
          info.lifecycle?.autoResume === false &&
          !!info.envdAccessToken &&
          !!info.envdVersion &&
          (info.domain ?? opts.domain) === opts.domain,
        endAt: info.endAt,
        domain: info.domain ?? opts.domain,
        allowPublicTraffic: info.network?.allowPublicTraffic,
        lifecycle: info.lifecycle,
        volumeMounts: info.volumeMounts,
        cpuCount: info.cpuCount,
        memoryMB: info.memoryMB,
      };

      if (info.network?.allowOut) record.allowOut = info.network.allowOut;

      if (info.network?.denyOut) record.denyOut = info.network.denyOut;

      return record;
    } catch (error) {
      if (error instanceof SandboxNotFoundError) return null;
      throw error;
    }
  }

  async function controlGet(path: string, signal?: AbortSignal): Promise<Response> {
    return fetcher(`${E2B_ENDPOINT}${path}`, {
      headers: { "X-API-Key": apiKey, Accept: "application/json" },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    });
  }

  async function readNative<S extends z.ZodType>(
    response: Response,
    schema: S,
    signal?: AbortSignal,
  ): Promise<z.output<S>> {
    if (!response.ok) throw new NativeReadError(response.status);

    if (!response.body) throw new Error("E2B returned no native data");
    const body = await collectBounded(response.body, MAX_BYTES, signal);

    if (body.truncated) throw new Error("E2B native response exceeded its byte bound");

    return schema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)));
  }

  async function readSnapshots(input: {
    limit: number;
    name?: string;
    sandboxId?: string;
    cursor?: string;
  }) {
    const query = new URLSearchParams({ limit: String(input.limit) });

    if (input.name) query.set("name", input.name);

    if (input.sandboxId) query.set("sandboxID", input.sandboxId);

    if (input.cursor) query.set("nextToken", input.cursor);
    const response = await controlGet(`/snapshots?${query}`);

    const values = await readNative(
      response,
      z
        .array(
          z.object({
            snapshotID: z.string().min(1).max(512),
            names: z.array(z.string().min(1).max(512)).max(100),
          }),
        )
        .max(input.limit),
    );

    return {
      items: values.map((value) => ({ snapshotId: value.snapshotID, names: value.names })),
      nextCursor: response.headers.get("X-Next-Token") ?? undefined,
    };
  }

  const readTemplates = (response: Response) => readNative(response, Templates);

  async function* teamTemplates(teamId: string | undefined) {
    let nextToken: string | undefined;
    const seen = new Set<string>();

    do {
      const query = new URLSearchParams({ limit: "100" });

      if (teamId) query.set("teamID", teamId);

      if (nextToken) query.set("nextToken", nextToken);
      const response = await controlGet(`/v2/templates?${query}`);

      if (!response.ok) throw new Error(`E2B template listing failed (${response.status})`);
      yield await readTemplates(response);
      nextToken = response.headers.get("X-Next-Token") ?? undefined;

      if (nextToken) {
        if (seen.has(nextToken) || seen.size >= 100)
          throw new Error("E2B template listing exceeded its page bound");
        seen.add(nextToken);
      }
    } while (nextToken);
  }

  return {
    state: {
      async template(id) {
        const response = await controlGet(`/templates/${encodeURIComponent(id)}?limit=100`);

        if (response.status === 404) {
          await response.body?.cancel();

          return null;
        }

        if (response.headers.get("X-Next-Token"))
          throw new Error("E2B template builds exceed the inspection bound");

        const value = await readNative(
          response,
          z.object({
            templateID: z.string().min(1).max(128),
            names: z.array(z.string().max(256)).max(100),
            public: z.boolean(),
            builds: z
              .array(
                z.object({
                  buildID: z.uuid(),
                  status: z.enum(["building", "waiting", "ready", "error"]),
                }),
              )
              .max(100),
          }),
        );

        return {
          templateId: value.templateID,
          names: value.names,
          public: value.public,
          builds: value.builds.map((build) => ({ buildId: build.buildID, status: build.status })),
        };
      },
      async verifyAddress(id, names = []) {
        for await (const templates of teamTemplates(undefined)) {
          for (const value of templates) {
            if (
              value.templateID !== id &&
              value.names.some((name) => {
                const local = name.slice(name.lastIndexOf("/") + 1).replace(/:default$/, "");

                return local === id || name.replace(/:default$/, "") === id;
              })
            )
              throw new Error("E2B raw template identity is shadowed by an alias");
          }
        }

        let cursor: string | undefined;
        let foundSnapshot = false;
        const seen = new Set<string>();
        const withoutTag = (value: string) => value.split(":")[0]!;

        for (let count = 0; count < 100; count++) {
          const page = await readSnapshots({ limit: 100, cursor });

          for (const value of page.items) {
            if (
              withoutTag(value.snapshotId) === id ||
              value.names.some((name) => names.includes(withoutTag(name)))
            ) {
              foundSnapshot = true;
              continue;
            }

            if (
              value.names.some((name) => {
                const local = name.slice(name.lastIndexOf("/") + 1).replace(/:default$/, "");

                return local === id || name.replace(/:default$/, "") === id;
              })
            )
              throw new Error("E2B raw snapshot identity is shadowed by an alias");
          }

          cursor = page.nextCursor;

          if (!cursor) {
            if (!foundSnapshot) throw new Error("Native snapshot kind is unverified");

            return;
          }

          if (seen.has(cursor)) throw new Error("E2B snapshot inventory repeated a cursor");
          seen.add(cursor);
        }

        throw new Error("E2B snapshot address inventory exceeds its page bound");
      },
      async tags(id) {
        const tags = await readNative(
          await controlGet(`/templates/${encodeURIComponent(id)}/tags`),
          z
            .array(
              z.object({ tag: z.string().min(1).max(128), buildID: z.string().min(1).max(128) }),
            )
            .max(100),
        );

        return tags.map((tag) => ({ tag: tag.tag, buildId: tag.buildID }));
      },
      async capture(id, name, signal, memory = true) {
        if (memory) return Sandbox.createSnapshot(id, { ...opts, name, signal });
        // The pinned SDK cannot request a filesystem-only snapshot; the API takes `memory: false`.
        const request = name ? { name, memory: false } : { memory: false };

        const response = await fetcher(
          `${E2B_ENDPOINT}/sandboxes/${encodeURIComponent(id)}/snapshots`,
          {
            method: "POST",
            headers: {
              "X-API-Key": apiKey,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify(request),
            redirect: "error",
            signal: signal
              ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
              : AbortSignal.timeout(30_000),
          },
        );

        const created = await readNative(
          response,
          z.object({
            snapshotID: z.string().min(1).max(256),
            names: z.array(z.string().max(256)).max(100),
          }),
          signal,
        );

        return { snapshotId: created.snapshotID, names: created.names };
      },
      async fork(id, timeoutSeconds, signal) {
        const response = await fetcher(`${E2B_ENDPOINT}/sandboxes/${encodeURIComponent(id)}/fork`, {
          method: "POST",
          headers: {
            "X-API-Key": apiKey,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ count: 1, timeout: timeoutSeconds }),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        });

        // E2B documents a non-201 status as a failure before any fork was attempted.
        if (response.status !== 201) {
          await response.body?.cancel().catch(() => undefined);

          return {
            status: "refused",
            code: forkRefusal(response.status),
            message: `E2B refused the fork (${response.status})`,
          };
        }

        const [result] = await readNative(
          response,
          z
            .array(
              z.object({
                sandbox: z.object({ sandboxID: z.string().min(1).max(512) }).optional(),
                error: z.object({ code: z.number(), message: z.string().max(4096) }).optional(),
              }),
            )
            .length(1),
          signal,
        );

        if (result?.sandbox) return { status: "forked", id: result.sandbox.sandboxID };

        return {
          status: "refused",
          code: "UNAVAILABLE",
          message: `E2B could not start the fork (${result?.error?.code ?? "no result"})`,
        };
      },
      snapshots: readSnapshots,
      deleteSnapshot: (id, signal) => Sandbox.deleteSnapshot(id, { ...opts, signal }),
      async templates(input) {
        const query = new URLSearchParams({ limit: String(input.limit) });

        if (input.teamId) query.set("teamID", input.teamId);

        if (input.cursor) query.set("nextToken", input.cursor);
        const response = await controlGet(`/v2/templates?${query}`);
        const values = await readTemplates(response);

        if (values.length > input.limit)
          throw new Error("E2B template inventory exceeded its requested bound");

        return {
          items: values.map((value) => ({
            templateId: value.templateID,
            buildId: value.buildID,
            buildStatus: value.buildStatus,
            names: value.names,
          })),
          nextCursor: response.headers.get("X-Next-Token") ?? undefined,
        };
      },
      async deleteTemplate(id, signal) {
        // One native request: the template API has no retry here and a failure is never replayed.
        const response = await fetcher(`${E2B_ENDPOINT}/templates/${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: { "X-API-Key": apiKey },
          redirect: "error",
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
            : AbortSignal.timeout(30_000),
        });

        void response.body?.cancel().catch(() => undefined);

        if (response.status === 400 || response.status === 401 || response.status === 403)
          throw new E2BTemplateDeleteRejected(response.status);

        if (response.status === 404) return false;

        if (!response.ok)
          throw new Error(`E2B template delete acknowledgement unavailable (${response.status})`);

        return true;
      },
      async createVolume(name, signal) {
        const response = await fetcher(`${E2B_ENDPOINT}/volumes`, {
          method: "POST",
          headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
            : AbortSignal.timeout(30_000),
        });

        if (response.status === 400 || response.status === 401 || response.status === 403) {
          void response.body?.cancel().catch(() => undefined);
          throw new E2BVolumeCreateRejected(response.status);
        }

        if (response.status !== 201)
          throw new Error(`E2B volume create acknowledgement unavailable (${response.status})`);

        const volume = await readNative(
          response,
          z.object({ volumeID: z.string().min(1).max(128), name: z.string().min(1).max(128) }),
        );

        return { volumeId: volume.volumeID, name: volume.name };
      },
      async volume(id) {
        const v = await Volume.getInfo(id, opts);

        return { volumeId: v.volumeId, name: v.name };
      },
      async volumes() {
        const values = await readNative(
          await controlGet("/volumes"),
          z.array(
            z.object({ volumeID: z.string().min(1).max(128), name: z.string().min(1).max(128) }),
          ),
        );

        return values.map((value) => ({ volumeId: value.volumeID, name: value.name }));
      },
      deleteVolume: (id, signal) => Volume.destroy(id, { ...opts, signal }),
    },
    async verifyAuth() {
      const response = await controlGet("/v2/templates?limit=1");

      if (!response.ok) throw new NativeReadError(response.status);
      const templates = await readTemplates(response);

      if (templates.length > 1) throw new Error("E2B authentication exceeded its item bound");
    },
    async verifyTeam(teamId) {
      const response = await controlGet(
        `/teams/${encodeURIComponent(teamId)}/metrics/max?metric=concurrent_sandboxes`,
      );

      if (!response.ok) throw new NativeReadError(response.status);
      await response.body?.cancel();
    },
    async verifyTemplate(teamId, templateId) {
      let resolved: string | undefined;

      for await (const templates of teamTemplates(teamId)) {
        for (const value of templates) {
          const matches =
            value.templateID === templateId ||
            value.names.some((name) => {
              if (name.includes(":") && !name.endsWith(":default")) return false;
              const localName = name.slice(name.lastIndexOf("/") + 1);

              return [
                name,
                localName,
                name.replace(/:default$/, ""),
                localName.replace(/:default$/, ""),
              ].includes(templateId);
            });

          if (!matches || value.buildStatus !== "ready") continue;

          if (resolved && resolved !== value.templateID)
            throw new Error("E2B template selector is ambiguous");
          resolved = value.templateID;
        }
      }

      if (resolved) return resolved;

      throw new Error("E2B template is not a ready template in the verified team");
    },
    async templateSize(teamId, templateId) {
      for await (const templates of teamTemplates(teamId)) {
        const found = templates.find(
          (value) => value.templateID === templateId && value.buildStatus === "ready",
        );

        if (found)
          return found.cpuCount !== undefined && found.memoryMB !== undefined
            ? { cpuCount: found.cpuCount, memoryMB: found.memoryMB }
            : null;
      }

      return null;
    },
    async buildImage(reference, name, size) {
      const result = await Template.build(Template().fromImage(reference), name, {
        ...opts,
        ...size,
      });

      return { templateId: result.templateId, buildId: result.buildId };
    },
    async findBuild(teamId, name) {
      for await (const templates of teamTemplates(teamId)) {
        const found = templates.find((value) =>
          value.names.some((candidate) => {
            const localName = candidate.slice(candidate.lastIndexOf("/") + 1);

            return localName === name || localName === `${name}:default`;
          }),
        );

        if (found)
          return {
            templateId: found.templateID,
            buildId: found.buildID,
            status: found.buildStatus,
          };
      }

      return null;
    },
    async create(input) {
      try {
        const sandbox = await Sandbox.create(input.templateId, {
          ...opts,
          metadata: input.metadata,
          timeoutMs: input.timeoutMs,
          lifecycle: { onTimeout: "kill", autoResume: false },
          allowInternetAccess: input.allowOut ? false : input.allowInternetAccess,
          network: {
            allowPublicTraffic: input.allowPublicTraffic ?? false,
            ...(input.allowOut && { allowOut: [...input.allowOut], denyOut: [ALL_TRAFFIC] }),
            // Rules carry secret references; they open nothing, egress stays as set above.
            ...(input.headerRules?.size && {
              rules: Object.fromEntries(
                [...input.headerRules].map(([host, headers]) => [
                  host,
                  [{ transform: { headers } }],
                ]),
              ),
            }),
          },
          volumeMounts: input.volumeMounts,
          envs: input.env,
          signal: input.signal,
        });

        return sandbox.sandboxId;
      } catch (error) {
        throw createRejection(error, apiKey, Object.values(input.env ?? {})) ?? error;
      }
    },
    get,
    async list(metadata, limit, nextToken) {
      const paginator = Sandbox.list({
        ...opts,
        limit,
        nextToken,
        query: Object.keys(metadata).length ? { metadata } : undefined,
      });

      const items = (await paginator.nextItems()).map((info) => ({
        id: info.sandboxId,
        templateId: info.templateId,
        metadata: info.metadata,
        state: info.state,
        envdVersion: info.envdVersion,
        startedAt: info.startedAt?.toISOString(),
        endAt: info.endAt?.toISOString(),
        volumeMounts: info.volumeMounts,
      }));

      return { items, nextToken: paginator.nextToken };
    },
    async suspend(id, signal, memory = true) {
      await lifecyclePost(`/sandboxes/${encodeURIComponent(id)}/pause`, { memory }, signal);
    },
    async resume(id, seconds, signal, memory = true) {
      await lifecyclePost(
        `/v2/sandboxes/${encodeURIComponent(id)}/connect`,
        memory ? { timeout: seconds } : { timeout: seconds, memory: false },
        signal,
      );
    },
    async renew(id, seconds, signal) {
      const response = await fetcher(
        `${E2B_ENDPOINT}/sandboxes/${encodeURIComponent(id)}/timeout`,
        {
          method: "POST",
          headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ timeout: seconds }),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        },
      );

      void response.body?.cancel().catch(() => undefined);

      if ([400, 401, 403, 404, 409, 422, 429].includes(response.status))
        throw new E2BRenewRejected(response.status);

      if (!response.ok) throw new AdapterError("UNAVAILABLE", "E2B renewal response is uncertain");
    },
    async trafficAccessToken(id, signal, timeoutSeconds) {
      const response = await fetcher(
        `${E2B_ENDPOINT}/v2/sandboxes/${encodeURIComponent(id)}/connect`,
        {
          method: "POST",
          headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ timeout: timeoutSeconds }),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        },
      );

      if (response.status === 404) {
        void response.body?.cancel().catch(() => undefined);

        throw new AdapterError("NOT_FOUND", "E2B sandbox is outside the verified scope");
      }

      // E2B answers 409 when the sandbox can't be connected now, such as a guest agent that
      // stopped answering after a snapshot. The body is not read, so no token can leak.
      if (response.status === 409) {
        void response.body?.cancel().catch(() => undefined);

        throw new AdapterError(
          "UNAVAILABLE",
          "E2B could not connect to the sandbox (409); its guest agent may be unresponsive. Inspect it and request the preview again",
        );
      }

      const value = await readNative(
        response,
        z.object({
          sandboxID: z.string(),
          trafficAccessToken: z.string().min(1).max(8192).nullish(),
        }),
        signal,
      );

      return {
        sandboxId: value.sandboxID,
        token: value.trafficAccessToken ?? undefined,
        resumed: response.status === 201,
      };
    },
    async kill(id, signal) {
      return Sandbox.kill(id, { ...opts, signal });
    },
    secrets: {
      async create(name, value, metadata) {
        try {
          await Secret.create(name, value, { ...opts, metadata });
        } catch (error) {
          throw secretRejection(error, apiKey, value) ?? error;
        }
      },
      async list() {
        const paginator = Secret.list({ ...opts, limit: 100 });
        const items: { name: string; metadata: Record<string, string>; createdAt: Date }[] = [];

        while (paginator.hasNext)
          for (const item of await paginator.nextItems())
            items.push({ name: item.name, metadata: item.metadata, createdAt: item.createdAt });

        return items;
      },
      destroy: (name) => Secret.destroy(name, opts),
      fill: (name) => Secret.fill(name),
    },
    async startText(id, script, options, ctx) {
      const sandbox = await attach(id, undefined, ctx.signal);

      if (ctx.signal.aborted) throw new AdapterError("UNAVAILABLE", "Process setup stopped");

      return startProcess(sandbox, processCredentials.get(sandbox)!, script, options, ctx, fetcher);
    },
    async reopenProcess(id, reference, options, ctx) {
      const sandbox = await attach(id, undefined, ctx.signal);

      if (ctx.signal.aborted) throw new AdapterError("UNAVAILABLE", "Process attachment stopped");

      return startProcess(
        sandbox,
        processCredentials.get(sandbox)!,
        "",
        { ...options, reopen: reference },
        ctx,
        fetcher,
      );
    },
    async run(id, script, options) {
      const sandbox = await attach(id);

      const result = await sandbox.commands.run(script, {
        cwd: options.cwd,
        envs: options.env,
        timeoutMs: options.timeoutMs,
        requestTimeoutMs: options.timeoutMs,
        stdin: false,
      });

      return result.stdout;
    },
    async read(id, path, maxBytes, signal) {
      signal?.throwIfAborted();
      const sandbox = await attach(id, undefined, signal);
      signal?.throwIfAborted();

      const stream = await sandbox.files.read(path, {
        format: "stream",
        requestTimeoutMs: 30_000,
        signal,
      });

      return collectBounded(stream, maxBytes, signal);
    },
    async write(id, path, bytes) {
      let stage: "connect" | "upload" = "connect";
      let httpStatus: number | undefined;

      const logger = {
        // The pinned SDK exposes response status here even when its error drops statusCode.
        // Ignore status text, trace IDs, bodies and all other logger arguments.
        error(label: string, status: number) {
          if (label === "Response:" && Number.isInteger(status) && status >= 100 && status <= 599)
            httpStatus = status;
        },
      };

      try {
        const sandbox = await attach(id, logger);
        stage = "upload";
        httpStatus = undefined;
        await sandbox.files.write(path, new Blob([new Uint8Array(bytes)]), {
          requestTimeoutMs: 30_000,
        });
      } catch (error) {
        throw new E2BWriteFailure(
          classifyWriteFailure(error, stage, httpStatus),
          stage === "upload" && isOpenDenied(error, httpStatus),
        );
      }
    },
    async directory(id, path, signal) {
      const sandbox = await attach(id, undefined, signal);

      return directoryValue(await guestFilesystem(sandbox, "list", path, "", false, signal));
    },
    async stat(id, path, follow, signal) {
      const sandbox = await attach(id, undefined, signal);

      return statValue(await guestFilesystem(sandbox, "stat", path, "", follow, signal));
    },
    async mkdir(id, path, recursive, signal) {
      const sandbox = await attach(id, undefined, signal);
      await guestFilesystem(sandbox, "mkdir", path, "", recursive, signal);
    },
    async unlink(id, path, recursive, signal) {
      const sandbox = await attach(id, undefined, signal);
      await guestFilesystem(sandbox, "remove", path, "", recursive, signal);
    },
    async readStream(id, path, signal) {
      const sandbox = await attach(id, undefined, signal);

      return sandbox.files.read(path, {
        format: "stream",
        requestTimeoutMs: 30_000,
        streamIdleTimeoutMs: 0,
        signal,
      });
    },
    async writeStream(id, path, bytes, overwrite, signal, retain) {
      const sandbox = await attach(id, undefined, signal);
      // The pinned SDK otherwise falls back to a whole-file Blob on older envd.
      const rawVersion = attachmentVersions.get(sandbox);

      const version =
        rawVersion && /^\d+(?:\.\d+){0,2}$/.test(rawVersion)
          ? rawVersion.split(".").map(Number)
          : undefined;

      const [major, minor = 0, patch = 0] = version ?? [];

      if (
        !version ||
        version.some((part) => !Number.isSafeInteger(part)) ||
        (major === 0 && (minor < 5 || (minor === 5 && patch < 7)))
      )
        throw new AdapterError("UNSUPPORTED", "E2B streaming writes require envd 0.5.7 or later");
      const parent = path.slice(0, path.lastIndexOf("/")) || "/";
      const stage = `${parent}/.beachside-stream-${randomUUID()}`;
      let step: StreamStep = "upload";
      let dispatched = false;
      let published = false;
      let bytesWritten = 0;
      let sourceEnded = false;
      let failure: AdapterFilesystemError | undefined;
      const iterator = bytes[Symbol.asyncIterator]();

      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              signal.throwIfAborted();
              const part = await iterator.next();

              if (part.done) {
                sourceEnded = true;
                controller.close();
              } else {
                bytesWritten += part.value.byteLength;
                retain?.({ bytesTransferred: bytesWritten });
                controller.enqueue(part.value);
              }
            } catch (error) {
              controller.error(error);
            }
          },
          async cancel() {
            await iterator.return?.();
          },
        },
        { highWaterMark: 0 },
      );

      try {
        signal.throwIfAborted();
        retain?.({ temporaryPaths: [stage] });
        dispatched = true;
        // envd creates the stage itself. Pre-creating it as the sandbox user breaks uploads into
        // sticky directories such as /tmp: envd reopens it as root, which fs.protected_regular
        // refuses for a file owned by someone else.

        const receipt = await sandbox.files.write(stage, body, {
          useOctetStream: true,
          requestTimeoutMs: 0,
          signal,
        });

        signal.throwIfAborted();

        if (!sourceEnded || receipt.path !== stage)
          throw new AdapterFilesystemError(
            "UNAVAILABLE",
            "E2B upload acknowledgement does not match the staged transfer",
            {
              effect: "none",
              destination: path,
              temporaryPaths: [stage],
              bytesTransferred: bytesWritten,
            },
          );
        step = "verify";
        const stagedInfo = await sandbox.files.getInfo(stage, { requestTimeoutMs: 30_000, signal });

        if (
          stagedInfo.path !== stage ||
          stagedInfo.type !== "file" ||
          stagedInfo.symlinkTarget ||
          stagedInfo.size !== bytesWritten
        )
          throw new AdapterFilesystemError(
            "UNAVAILABLE",
            "E2B staged upload size could not be confirmed",
            {
              effect: "none",
              destination: path,
              temporaryPaths: [stage],
              bytesTransferred: bytesWritten,
            },
          );
        step = "publish";
        await guestFilesystem(sandbox, "publish", stage, path, overwrite, signal);
        published = true;
        retain?.({ temporaryPaths: [], bytesTransferred: bytesWritten });

        return { bytesWritten };
      } catch (error) {
        failure =
          error instanceof AdapterFilesystemError
            ? error
            : new AdapterFilesystemError("UNAVAILABLE", streamFailureReason(error, step), {
                effect: dispatched ? "possible" : "none",
                destination: path,
                temporaryPaths: dispatched && !published ? [stage] : [],
                bytesTransferred: bytesWritten,
              });

        // Keep the native failure for debugging without copying its text into the portable message.
        if (failure !== error) failure.cause = error;
        throw failure;
      } finally {
        void iterator.return?.().catch(() => undefined);

        if (dispatched && !published) {
          // Only the correlated, uniquely named staging artifact is eligible for cleanup.
          await guestFilesystem(sandbox, "remove", stage).then(
            () => {
              retain?.({ temporaryPaths: [] });

              if (failure) failure.details.temporaryPaths = [];
            },
            () => undefined,
          );
        }
      }
    },
    async transfer(id, source, destination, overwrite, move, signal, retain) {
      const sandbox = await attach(id, undefined, signal);
      const parent = destination.slice(0, destination.lastIndexOf("/")) || "/";
      const stage = move ? "" : `${parent}/.beachside-copy-${randomUUID()}`;

      try {
        signal.throwIfAborted();

        if (stage) retain?.({ temporaryPaths: [stage] });
        await guestFilesystem(
          sandbox,
          move ? "move" : "copy",
          source,
          destination,
          overwrite,
          signal,
          stage,
        );
        retain?.({ temporaryPaths: [] });
      } catch (error) {
        if (error instanceof AdapterFilesystemError) throw error;
        throw new AdapterFilesystemError(
          "UNAVAILABLE",
          "E2B filesystem mutation acknowledgement unavailable",
          { effect: "possible", source, destination, temporaryPaths: stage ? [stage] : [] },
        );
      }
    },
    async exists(id, path, signal) {
      // Attachment absence is a sandbox error, never a missing guest entry.
      const sandbox = await attach(id, undefined, signal);
      signal.throwIfAborted();

      try {
        return await sandbox.files.exists(path, { requestTimeoutMs: 30_000, signal });
      } catch (error) {
        if (error instanceof AuthenticationError)
          throw new AdapterError("FORBIDDEN", "E2B filesystem access rejected");
        throw new AdapterError("UNAVAILABLE", "E2B entry existence read failed");
      }
    },
    async makeDirectory(id, path, signal) {
      const sandbox = await attach(id, undefined, signal);
      signal.throwIfAborted();

      try {
        // The native call always creates ancestors; adapter preflight requires recursive:true.
        await sandbox.files.makeDir(path, { requestTimeoutMs: 30_000, signal });
      } catch (error) {
        if (error instanceof InvalidArgumentError) throw new E2BDirectoryRejected();
        throw error;
      }
    },
    async removeEntry(id, path, signal) {
      const sandbox = await attach(id, undefined, signal);
      signal.throwIfAborted();
      await sandbox.files.remove(path, { requestTimeoutMs: 30_000, signal });
    },
    async remove(id, path) {
      const sandbox = await attach(id);
      await sandbox.files.remove(path, { requestTimeoutMs: 30_000 });
    },
    close() {},
  };
}
