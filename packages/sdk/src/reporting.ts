import { z } from "zod";

/**
 * What the CLI and SDK report to Beachside Cloud about a sandbox they created: a slice of the
 * CLI's sandbox record. It carries the provider's reference and labels, never keys, tokens,
 * commands or output.
 */
export const ObservedSandboxRecord = z.strictObject({
  format: z.literal(1),
  kind: z.literal("sandbox"),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  status: z.enum(["creating", "created", "unknown"]),
  provider: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  createdAt: z.iso.datetime({ offset: true }),
  labels: z
    .record(z.string().min(1).max(128), z.string().max(512))
    .refine((labels) => Object.keys(labels).length <= 64),
  image: z.string().min(1).max(512).optional(),
  reference: z
    .strictObject({
      version: z.literal(1),
      kind: z.literal("sandbox"),
      provider: z.string().min(1).max(128),
      scope: z.strictObject({
        authority: z.strictObject({ kind: z.string().min(1).max(64), id: z.string().max(512) }),
        partition: z
          .record(z.string().min(1).max(64), z.string().max(512))
          .refine((partition) => Object.keys(partition).length <= 32),
      }),
      nativeId: z.string().min(1).max(512),
      generation: z.string().min(1).max(512).optional(),
      ownership: z.enum(["borrowed", "verified-created", "unknown"]),
    })
    .nullable(),
  adopted: z.literal(true).optional(),
});

export type ObservedSandboxRecord = z.infer<typeof ObservedSandboxRecord>;

export type StateRecordKind = ObservedSandboxRecord["kind"];

/**
 * The client's own id for a record, such as the CLI's `sbx_…`. Unlike a name it is never reused,
 * so a record from another machine or a removed sandbox's late report cannot land on this one.
 */
export const RecordRef = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);

export type StateClientOptions = {
  /** The Beachside Cloud origin that issued the token; the token is sent nowhere else. */
  url: string;
  /** The org's id. */
  org: string;
  /** The session or API token, read when the first call needs it. */
  token: () => string | Promise<string>;
  userAgent?: string;
  /** Per call; defaults to 5 seconds. */
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export type StateClientErrorCode = "CONFLICT" | "UNAUTHENTICATED" | "REFUSED" | "UNAVAILABLE";

export class StateClientError extends Error {
  constructor(
    readonly code: StateClientErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "StateClientError";
  }
}

/**
 * The state store contract over HTTP: per-record get, create, compare-and-swap, unconditional
 * put and remove, for the caller's own records in one org, addressed by the client's ref. The
 * cloud gives each record an id of its own, returned as `id`.
 */
export class StateClient {
  private token?: Promise<string>;

  constructor(private readonly options: StateClientOptions) {}

  private address(kind: StateRecordKind, ref?: string, query?: URLSearchParams): URL {
    const org = encodeURIComponent(this.options.org);
    const path = `/api/orgs/${org}/state/${kind}${ref === undefined ? "" : `/${encodeURIComponent(RecordRef.parse(ref))}`}`;
    const url = new URL(path, this.options.url);

    if (query) url.search = query.toString();

    return url;
  }

  private async call(
    url: URL,
    init: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    this.token ??= Promise.resolve(this.options.token());
    let response: Response;

    try {
      response = await (this.options.fetch ?? fetch)(url, {
        method: init.method ?? "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${await this.token}`,
          ...(this.options.userAgent && { "user-agent": this.options.userAgent }),
          ...(init.body !== undefined && { "content-type": "application/json" }),
          ...init.headers,
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.any([
          AbortSignal.timeout(this.options.timeoutMs ?? 5000),
          ...(init.signal ? [init.signal] : []),
        ]),
        redirect: "error",
      });
    } catch (cause) {
      throw new StateClientError(
        "UNAVAILABLE",
        `Cannot reach Beachside Cloud: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }

    if (response.ok || response.status === 404) return response;
    await response.body?.cancel();

    const code: StateClientErrorCode =
      response.status === 409 || response.status === 412
        ? "CONFLICT"
        : response.status === 401
          ? "UNAUTHENTICATED"
          : response.status >= 500 || response.status === 429
            ? "UNAVAILABLE"
            : "REFUSED";

    throw new StateClientError(
      code,
      `Beachside Cloud answered ${response.status}`,
      response.status,
    );
  }

  async get(
    kind: StateRecordKind,
    ref: string,
  ): Promise<{ id: string; record: ObservedSandboxRecord; version: string } | null> {
    const response = await this.call(this.address(kind, ref));

    if (response.status === 404) return null;

    return z
      .object({ id: z.string().min(1), record: ObservedSandboxRecord, version: z.string().min(1) })
      .parse(await response.json());
  }

  /** `create` claims the ref; `version` compares and swaps; neither writes unconditionally. */
  async put(
    ref: string,
    record: ObservedSandboxRecord,
    condition: { create?: true; version?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ id: string; version: string }> {
    const response = await this.call(this.address(record.kind, ref), {
      method: "PUT",
      signal,
      body: { record: ObservedSandboxRecord.parse(record) },
      headers: {
        ...(condition.create && { "if-none-match": "*" }),
        ...(condition.version && { "if-match": condition.version }),
      },
    });

    if (response.status === 404) throw new StateClientError("REFUSED", "No such org", 404);

    return z
      .object({ id: z.string().min(1), version: z.string().min(1) })
      .parse(await response.json());
  }

  async remove(
    kind: StateRecordKind,
    ref: string,
    version?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await this.call(this.address(kind, ref), {
      method: "DELETE",
      signal,
      ...(version && { headers: { "if-match": version } }),
    });

    await response.body?.cancel();
  }

  async list(
    kind: StateRecordKind,
    cursor?: string,
    limit?: number,
  ): Promise<{ refs: string[]; cursor?: string }> {
    const query = new URLSearchParams();

    if (cursor) query.set("cursor", cursor);

    if (limit) query.set("limit", String(limit));
    const response = await this.call(this.address(kind, undefined, query));

    return z
      .object({ refs: z.array(z.string()), cursor: z.string().optional() })
      .parse(await response.json());
  }
}

/**
 * Fire-and-forget reporting: writes run one at a time in the order given, and a failure is
 * passed to `onError` and never thrown, so reporting cannot block or fail the work it reports.
 */
export class SandboxReporter {
  private queue: Promise<void> = Promise.resolve();
  private readonly stopped = new AbortController();
  private failed = false;

  constructor(
    private readonly client: StateClient,
    private readonly onError: (error: StateClientError) => void = () => {},
  ) {}

  private enqueue(action: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.stopped.signal.aborted) return;

      try {
        await action();
      } catch (cause) {
        this.failed = true;

        const error =
          cause instanceof StateClientError
            ? cause
            : new StateClientError(
                "REFUSED",
                cause instanceof Error ? cause.message : String(cause),
              );

        try {
          this.onError(error);
        } catch {
          // A failing callback must not stop later reports or fail the caller.
        }
      }
    });
  }

  /** The record as it is now, under the client's ref for it. */
  report(ref: string, record: ObservedSandboxRecord): void {
    this.enqueue(async () => {
      await this.client.put(ref, record, {}, this.stopped.signal);
    });
  }

  /** The sandbox with this ref is gone; a later sandbox with the same name has another ref. */
  removed(ref: string): void {
    this.enqueue(() => this.client.remove("sandbox", ref, undefined, this.stopped.signal));
  }

  /**
   * Waits up to `timeoutMs` for the reports sent so far, then abandons any still in flight and
   * stops sending, so nothing is written after the caller has finished. Answers whether every
   * report so far was delivered and accepted.
   */
  async flush(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const drained = await Promise.race([
      this.queue.then(() => true),
      new Promise<false>((done) => {
        timer = setTimeout(() => done(false), timeoutMs);
      }),
    ]);

    clearTimeout(timer);

    if (!drained) this.stopped.abort();

    return drained && !this.failed;
  }
}
