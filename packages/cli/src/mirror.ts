import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ObservedSandboxRecord,
  boundedLabels,
  cloudCause,
  fleetStatus,
  observedReference,
  StateClientError,
  type CallOptions,
  type StateClient,
} from "beachside/reporting";
import { z } from "zod";
import { CliError, type Output } from "./output";
import { descriptor } from "./providers";
import { SandboxRecord, sandboxId, type RecordKind, type StateStore } from "./store";

/** The slice of a sandbox record Beachside Cloud keeps: no addons, setup, grant or board. */
export function observedSandbox(record: SandboxRecord): ObservedSandboxRecord {
  return {
    format: 1,
    kind: "sandbox",
    name: record.name,
    status: record.status,
    // A custom adapter is named by its profile or module path, which stay on this machine.
    provider: descriptor(record.provider) ? record.provider : "custom",
    createdAt: record.createdAt,
    labels: boundedLabels(record.labels),
    ...(record.image && record.image.length <= 512 && { image: record.image }),
    // A reference with values beyond the cloud's limits is left out rather than losing the record.
    reference: observedReference(record.reference),
    ...(record.adopted && { adopted: true }),
  };
}

/** An update Beachside Cloud has not taken yet, kept until a later command delivers it. */
export const PendingUpdate = z.strictObject({
  url: z.string().min(1),
  org: z.string().min(1),
  ref: z.string().min(1),
  name: z.string().min(1),
  op: z.enum(["put", "delete"]),
  record: ObservedSandboxRecord.optional(),
  /** What went wrong the last time it was sent. */
  cause: z.string(),
  since: z.iso.datetime({ offset: true }),
  /** What the fleet shows until it arrives; null when it was never there. */
  shown: z.string().nullable(),
});

export type PendingUpdate = z.infer<typeof PendingUpdate>;

/**
 * Pending updates on disk, `<dir>/<org>/<ref>.json`, one per sandbox: the latest put wins and a
 * delete supersedes a put. A queue belongs to the org and address it was written for, and stays
 * through sign-out until a sign-in to that org delivers it.
 */
export class PendingQueue {
  constructor(readonly dir: string) {}

  private folder(org: string): string {
    return join(this.dir, encodeURIComponent(org));
  }

  private path(org: string, ref: string): string {
    return join(this.folder(org), `${encodeURIComponent(ref)}.json`);
  }

  async get(org: string, ref: string): Promise<PendingUpdate | null> {
    try {
      return PendingUpdate.parse(JSON.parse(await readFile(this.path(org, ref), "utf8")));
    } catch {
      return null;
    }
  }

  async list(org: string): Promise<PendingUpdate[]> {
    let files: string[];

    try {
      files = await readdir(this.folder(org));
    } catch {
      return [];
    }

    const found = await Promise.all(
      files
        .filter((file) => file.endsWith(".json"))
        .map((file) => this.get(org, decodeURIComponent(file.slice(0, -5)))),
    );

    return found
      .filter((entry): entry is PendingUpdate => entry !== null)
      .sort((a, b) => a.since.localeCompare(b.since));
  }

  /** Written whole and readable only by you. */
  async put(update: PendingUpdate): Promise<PendingUpdate> {
    const held = await this.get(update.org, update.ref);

    const kept =
      held?.op === "delete" && update.op === "put" ? { ...held, cause: update.cause } : update;

    const entry = PendingUpdate.parse({ ...kept, shown: held ? held.shown : kept.shown });

    await mkdir(this.folder(update.org), { recursive: true, mode: 0o700 });
    const path = this.path(update.org, update.ref);
    const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temporary, `${JSON.stringify(entry, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);

    return entry;
  }

  /** Clears the update unless another command queued a newer one after `sentAt`. */
  async clear(org: string, ref: string, sentAt: string): Promise<void> {
    const held = await this.get(org, ref);

    if (held && held.since > sentAt) return;
    await unlink(this.path(org, ref)).catch(() => undefined);
  }
}

function quoted(shown: string): string {
  return shown === "creating" ? `"creating"` : shown;
}

/** One line naming the sandbox, its real state, what the fleet still shows, the cause and the fix. */
export function pendingWarning(update: PendingUpdate, error?: StateClientError): string {
  const { name } = update;

  const real =
    update.op === "delete"
      ? `${name} was removed`
      : update.record?.status === "created"
        ? update.record.adopted && update.shown === null
          ? `${name} was adopted`
          : `${name} is running`
        : update.record?.status === "failed"
          ? `${name} was not created`
          : `${name}'s create has an unknown outcome`;

  const shows =
    update.shown === null
      ? "Beachside Cloud does not show it yet"
      : `Beachside Cloud still shows it as ${quoted(update.shown)}`;

  const fix =
    error?.code === "UNAUTHENTICATED"
      ? `Run \`beachside login\`, then \`beachside sync ${name}\`.`
      : `Run \`beachside sync ${name}\` to retry now. Otherwise it syncs with your next create, rm, ls or whoami.`;

  return `${real}, but ${shows} (${update.cause}). ${fix}`;
}

/** A foreground cloud failure, as the one-line error the command fails with. */
export function cloudError(error: StateClientError, name: string): CliError {
  if (error.code === "INTERRUPTED") return new CliError("INTERRUPTED", "Interrupted");

  if (error.retryable)
    return new CliError(
      "UNAVAILABLE",
      `Beachside Cloud is unreachable (${cloudCause(error)}); try again later, or turn Beachside Cloud sync off with \`cloud.reporting: false\``,
      undefined,
      undefined,
      "rejected",
      undefined,
      true,
    );

  if (error.code === "UNAUTHENTICATED")
    return new CliError(
      "UNAUTHENTICATED",
      "Beachside Cloud refused the session; run `beachside login`",
    );

  if (error.code === "NOT_FOUND")
    return new CliError(
      "NOT_FOUND",
      "Beachside Cloud does not know the current org, or you are no longer in it; pick one with `beachside org use <slug>`",
    );

  if (error.code === "FORBIDDEN")
    return new CliError(
      "FORBIDDEN",
      `Beachside Cloud refused ${name} (${cloudCause(error)}); check your role with \`beachside whoami\`, or turn Beachside Cloud sync off with \`cloud.reporting: false\``,
    );

  return new CliError("CLOUD_REFUSED", `Beachside Cloud refused ${name} (${cloudCause(error)})`);
}

const CloudId = z.string().regex(/^sbx_[0-9A-Za-z]{20}$/);

export type ResendResult = {
  sent: PendingUpdate[];
  failed: { update: PendingUpdate; error: StateClientError }[];
};

/**
 * Beachside Cloud sync for one CLI invocation, signed in to one org at one address: registers a
 * create before the provider sees it, confirms it after, deletes after the provider destroyed,
 * and keeps whatever cannot be delivered as a pending update.
 */
export class CloudSync {
  /** Refs this invocation registered, so dropping such a claim confirms the create as failed. */
  readonly registered = new Set<string>();
  /** Refs this invocation sent or queued; a resend at the end leaves them alone. */
  private readonly touched = new Set<string>();
  /** A foreground call failed, so a resend at the end would only wait for the same failure. */
  failing = false;

  constructor(
    readonly client: StateClient,
    readonly url: string,
    readonly org: string,
    readonly queue: PendingQueue,
    private readonly out: Output,
    /** Whether this command calls the cloud; any other command only queues its updates. */
    private readonly foreground: () => boolean = () => true,
    /** Whether this machine still holds the sandbox with this name and ref. */
    private readonly holds: (name: string, ref: string) => Promise<boolean> = async () => true,
  ) {}

  /** Claims the record's ref with a `creating` record; answers the cloud's id for it. */
  async register(record: SandboxRecord): Promise<string | undefined> {
    const ref = sandboxId(record);
    this.touched.add(ref);

    try {
      const { id } = await this.client.register(ref, observedSandbox(record));
      this.registered.add(ref);

      return CloudId.safeParse(id).data;
    } catch (cause) {
      this.failing = true;
      throw cause instanceof StateClientError ? cloudError(cause, record.name) : cause;
    }
  }

  /** Sends the record as it is now; one the cloud does not take is kept and named in a warning. */
  async update(record: SandboxRecord, previous: SandboxRecord | null): Promise<void> {
    const observed = observedSandbox(record);

    await this.deliver({
      ref: sandboxId(record),
      name: record.name,
      op: "put",
      record: observed,
      shown: previous ? fleetStatus(previous.status) : null,
    });
  }

  /** The create this invocation registered was refused before or at the provider. */
  async failed(record: SandboxRecord): Promise<void> {
    await this.deliver({
      ref: sandboxId(record),
      name: record.name,
      op: "put",
      record: { ...observedSandbox(record), status: "failed" },
      shown: "creating",
    });
  }

  /** The sandbox is gone at the provider (or its record dropped): delete its cloud record. */
  async removed(record: SandboxRecord): Promise<void> {
    await this.deliver({
      ref: sandboxId(record),
      name: record.name,
      op: "delete",
      shown: fleetStatus(record.status),
    });
  }

  private send(update: Pick<PendingUpdate, "ref" | "op" | "record">, options?: CallOptions) {
    return update.op === "delete"
      ? this.client.remove("sandbox", update.ref, undefined, options)
      : this.client.put(update.ref, update.record!, {}, options);
  }

  private async deliver(
    update: Pick<PendingUpdate, "ref" | "name" | "op" | "record" | "shown">,
  ): Promise<void> {
    this.touched.add(update.ref);

    // A local command, such as `inspect` settling an uncertain create, never waits on the cloud.
    if (!this.foreground()) {
      await this.queue.put({
        ...update,
        url: this.url,
        org: this.org,
        cause: "not sent yet",
        since: new Date().toISOString(),
      });

      return;
    }

    try {
      const sentAt = new Date().toISOString();
      await this.send(update);
      await this.queue.clear(this.org, update.ref, sentAt);

      return;
    } catch (thrown) {
      // Whatever went wrong (even reading the session), the local work stands and the update waits.
      const cause =
        thrown instanceof StateClientError
          ? thrown
          : new StateClientError(
              "REFUSED",
              thrown instanceof Error ? thrown.message : String(thrown),
            );

      this.failing = true;

      // The local work already happened, so an interrupted update is kept before giving up.
      const kept = await this.queue.put({
        ...update,
        url: this.url,
        org: this.org,
        cause: cloudCause(cause),
        since: new Date().toISOString(),
      });

      if (cause.code === "INTERRUPTED") throw new CliError("INTERRUPTED", "Interrupted");

      const message = pendingWarning(kept, cause);

      this.out.event(
        "cloud_pending",
        {
          sandbox: kept.name,
          ref: kept.ref,
          op: kept.op,
          shown: kept.shown,
          cause: kept.cause,
          message,
        },
        `warning: ${message}`,
      );
    }
  }

  /** The current org's pending updates for this address. */
  async pending(): Promise<PendingUpdate[]> {
    return (await this.queue.list(this.org)).filter((update) => update.url === this.url);
  }

  /** Resends pending updates, apart from any this invocation already handled. */
  async resend(
    options: { name?: string; single?: boolean; all?: boolean } = {},
  ): Promise<ResendResult> {
    const result: ResendResult = { sent: [], failed: [] };

    const due = (await this.pending()).filter(
      (update) =>
        (options.all || !this.touched.has(update.ref)) &&
        (options.name === undefined || update.name === options.name),
    );

    const call: CallOptions | undefined = options.single
      ? { retry: { attempts: 1 }, quiet: true }
      : undefined;

    for (const update of due) {
      try {
        await this.send(update, call);

        // An `rm` running alongside may have deleted the row just before this put landed; a put
        // for a sandbox this machine no longer holds is followed by its delete.
        if (
          update.op === "put" &&
          update.record?.status !== "failed" &&
          !(await this.holds(update.name, update.ref))
        )
          await this.send({ ref: update.ref, op: "delete" }, call);

        await this.queue.clear(this.org, update.ref, update.since);
        result.sent.push(update);
      } catch (thrown) {
        const cause =
          thrown instanceof StateClientError
            ? thrown
            : new StateClientError(
                "REFUSED",
                thrown instanceof Error ? thrown.message : String(thrown),
              );

        if (cause.code === "INTERRUPTED") throw new CliError("INTERRUPTED", "Interrupted");
        result.failed.push({ update, error: cause });

        // One unreachable cloud fails every update the same way; stop asking.
        if (cause.retryable || cause.code === "UNAUTHENTICATED") {
          for (const rest of due.slice(due.indexOf(update) + 1))
            result.failed.push({ update: rest, error: cause });

          break;
        }
      }
    }

    return result;
  }
}

/**
 * The local store, with sandbox writes synced to Beachside Cloud. A new `creating` record is
 * registered before the provider sees it, and a refused registration releases the name. Other
 * writes are sent after the local write only when what the cloud keeps changed, so local
 * bookkeeping (host keys, setup state) makes no cloud call.
 */
export class MirroredStateStore implements StateStore {
  constructor(
    private readonly local: StateStore,
    private readonly sync: CloudSync,
  ) {}

  get: StateStore["get"] = (kind, name) => this.local.get(kind, name);

  list: StateStore["list"] = (kind, cursor, limit) => this.local.list(kind, cursor, limit);

  create: StateStore["create"] = async (kind, name, record) => {
    const written = await this.local.create(kind, name, record);

    if (kind !== "sandbox") return written;
    const sandbox = SandboxRecord.parse(record);

    if (sandbox.status !== "creating") {
      await this.sync.update(sandbox, null);

      return written;
    }

    let cloudId: string | undefined;

    try {
      cloudId = await this.sync.register(sandbox);
    } catch (cause) {
      await this.local.remove(kind, name, written.version).catch(() => undefined);
      throw cause;
    }

    return cloudId
      ? this.local.update("sandbox", name, { ...sandbox, cloudId }, written.version)
      : written;
  };

  update: StateStore["update"] = async (kind, name, record, version) => {
    if (kind !== "sandbox") return this.local.update(kind, name, record, version);
    const previous = (await this.local.get("sandbox", name))?.record ?? null;
    let next = SandboxRecord.parse(record);

    // The cloud's id never changes, so a write built from an older copy keeps it.
    if (previous?.cloudId && !next.cloudId && sandboxId(previous) === sandboxId(next))
      next = { ...next, cloudId: previous.cloudId };

    const written = await this.local.update("sandbox", name, next, version);

    if (
      !previous ||
      JSON.stringify(observedSandbox(previous)) !== JSON.stringify(observedSandbox(next))
    )
      await this.sync.update(next, previous);

    return written;
  };

  async remove(kind: RecordKind, name: string, version?: string): Promise<void> {
    const removed = kind === "sandbox" ? await this.local.get(kind, name) : null;
    await this.local.remove(kind, name, version);

    if (!removed) return;
    const record = SandboxRecord.parse(removed.record);

    if (record.status === "creating" && this.sync.registered.has(sandboxId(record)))
      await this.sync.failed(record);
    else await this.sync.removed(record);
  }
}
