import { isAbsolute } from "node:path";
import {
  CloudSandboxId,
  ObservedSandboxRecordRead,
  RecordRef,
  StateClientError,
  cloudCause,
  type StateClient,
  type StateRecordPayload,
} from "beachside/reporting";
import { CliError } from "./output";
import type { RecordCache } from "./record-cache";
import {
  RecordName,
  SandboxRecord,
  recordSchemas,
  type RecordKind,
  type Records,
  type StateStore,
  type Versioned,
} from "./store";

const localStateHint =
  'try again later, or use local state with --state-dir or `"state": { "kind": "fs" }` in beachside.json';

/** Maps a Beachside Cloud client error to a clear Terraform-style CLI error. */
export function cloudError(error: StateClientError, name: string): CliError {
  if (error.code === "INTERRUPTED") return new CliError("INTERRUPTED", "Interrupted");

  if (error.errorCode === "sandbox_limit")
    return new CliError(
      "LIMIT_REACHED",
      error.detail ?? "Org sandbox limit reached (limits.maxSandboxes)",
      "remove some sandboxes with `beachside rm`, or raise limits.maxSandboxes in org settings",
    );

  if (error.retryable)
    return new CliError(
      "UNAVAILABLE",
      `Beachside Cloud is unreachable (${cloudCause(error)})`,
      localStateHint,
      undefined,
      "rejected",
      undefined,
      true,
    );

  if (error.code === "UNAUTHENTICATED")
    return new CliError(
      "UNAUTHENTICATED",
      "Beachside Cloud refused the session",
      "run `beachside login`, or use local state with --state-dir",
    );

  if (error.code === "NOT_FOUND")
    return new CliError(
      "NOT_FOUND",
      "Beachside Cloud does not know the current org, or you are no longer in it",
      "pick one with `beachside org use <slug>`, or use local state with --state-dir",
    );

  if (error.code === "FORBIDDEN")
    return new CliError(
      "FORBIDDEN",
      `Beachside Cloud refused ${name} (${cloudCause(error)})`,
      'check your role with `beachside whoami`, or use local state with --state-dir or `"state": { "kind": "fs" }`',
    );

  return new CliError("CLOUD_REFUSED", `Beachside Cloud refused ${name} (${cloudCause(error)})`);
}

function validateRecord<K extends RecordKind>(
  kind: K,
  name: string,
  record: Records[K],
): Records[K] {
  const parsed = recordSchemas[kind].safeParse(record);

  if (!parsed.success)
    throw new CliError("STORE_INVALID", `Store record ${kind}/${name} is invalid`);

  return parsed.data;
}

function cloudPayload<K extends RecordKind>(
  kind: K,
  name: string,
  record: Records[K],
): StateRecordPayload {
  const parsed = validateRecord(kind, name, record);

  if (kind !== "sandbox") return parsed;

  const { cloudId: _cloudId, id: _id, ...sandbox } = SandboxRecord.parse(parsed);

  if (!sandbox.setup) return sandbox;

  const { request, ...setup } = sandbox.setup;

  const namedSetups = request?.setups.filter((setup) => !isAbsolute(setup)) ?? [];

  const namedOnly =
    request &&
    !request.commands.length &&
    !request.startupCommands.length &&
    !request.startups.length &&
    namedSetups.length === request.setups.length;

  const sources = request
    ? [...request.defaults, ...namedSetups, ...(request.commands.length ? ["cmd"] : [])]
    : setup.sources;

  return {
    ...sandbox,
    setup: {
      ...setup,
      sources,
      ...(namedOnly && { request }),
      steps: setup.steps.map((step, index) => ({ ...step, name: `step ${index + 1}` })),
    },
  };
}

function parseRecord<K extends RecordKind>(
  kind: K,
  name: string,
  raw: StateRecordPayload,
  cloudId?: string,
): Records[K] {
  if (kind === "sandbox") {
    const parsed = SandboxRecord.safeParse(raw);

    if (parsed.success) {
      const value = cloudId ? { ...parsed.data, cloudId } : parsed.data;

      return recordSchemas[kind].parse(value);
    }

    // An active sandbox written by the SDK (BEACHSIDE_TOKEN) lacks a CLI `profile`; project it onto
    // its provider name so `ls`, `inspect`, and `rm` work cleanly across the org.
    const observed = ObservedSandboxRecordRead.safeParse(raw);

    if (observed.success && observed.data.status !== "failed") {
      const projected = SandboxRecord.safeParse({
        ...raw,
        ...observed.data,
        ...(cloudId && { cloudId }),
        profile: observed.data.provider,
      });

      if (projected.success) return recordSchemas[kind].parse(projected.data);
    }

    throw new CliError("STORE_INVALID", `Beachside Cloud record ${kind}/${name} is invalid`);
  }

  const parsed = recordSchemas[kind].safeParse(raw);

  if (!parsed.success)
    throw new CliError("STORE_INVALID", `Beachside Cloud record ${kind}/${name} is invalid`);

  return parsed.data;
}

/**
 * Beachside Cloud as the CLI's sole org-wide StateStore for sandboxes, images, and snapshots.
 * Reads and writes go directly to Beachside Cloud with no local mirror or pending queue.
 */
export class CloudStateStore implements StateStore {
  /** Creating sandbox claims made by this process, keyed by ref and version. */
  private readonly creating = new Map<string, { record: SandboxRecord; version: string }>();

  constructor(
    readonly client: StateClient,
    /** Keeps the last sandbox record read or written, so read-only commands can skip a lookup. */
    readonly cache?: RecordCache,
  ) {}

  async get<K extends RecordKind>(kind: K, name: string): Promise<Versioned<Records[K]> | null> {
    const ref = RecordRef.parse(name);

    try {
      const found = await this.client.getRecord(kind, ref);

      if (!found) {
        if (kind === "sandbox") await this.cache?.forget(ref);

        return null;
      }

      const cloudId = kind === "sandbox" ? CloudSandboxId.safeParse(found.id).data : undefined;
      const record = parseRecord(kind, ref, found.record, cloudId);

      const entry = {
        record,
        version: found.version,
        ...(ref !== record.name && { ref }),
      };

      if (kind === "sandbox")
        await this.cache?.put({ ...entry, record: SandboxRecord.parse(record) }, ref);

      return entry;
    } catch (cause) {
      if (cause instanceof StateClientError) throw cloudError(cause, name);

      throw cause;
    }
  }

  async create<K extends RecordKind>(
    kind: K,
    name: string,
    record: Records[K],
  ): Promise<Versioned<Records[K]>> {
    const validName = RecordName.parse(name);
    const parsed = cloudPayload(kind, validName, record);

    try {
      const written = await this.client.putRecord(kind, validName, parsed, { create: true });

      if (kind === "sandbox") {
        const cloudId = CloudSandboxId.safeParse(written.id).data;
        const sandbox = SandboxRecord.parse(cloudId ? { ...parsed, cloudId } : parsed);
        this.creating.delete(validName);

        if (sandbox.status === "creating")
          this.creating.set(validName, { record: sandbox, version: written.version });

        const persisted = recordSchemas[kind].parse(cloudId ? { ...record, cloudId } : record);

        return { record: persisted, version: written.version };
      }

      return { record, version: written.version };
    } catch (cause) {
      if (cause instanceof StateClientError) {
        if (cause.code === "CONFLICT")
          throw new CliError("CONFLICT", `Name ${validName} is already in use`);
        throw cloudError(cause, validName);
      }

      throw cause;
    }
  }

  async update<K extends RecordKind>(
    kind: K,
    name: string,
    record: Records[K],
    version: string,
  ): Promise<{ version: string }> {
    const ref = RecordRef.parse(name);
    const payload = cloudPayload(kind, ref, record);

    try {
      const written = await this.client.updateRecord(kind, ref, payload, version);

      // Clear the creating claim only after the CAS update succeeds, so a failed update never
      // discards recovery for an in-flight create.
      if (kind === "sandbox" && this.creating.get(ref)?.version === version)
        this.creating.delete(ref);

      if (kind === "sandbox") {
        const cloudId = CloudSandboxId.safeParse(written.id).data;
        const sandbox = SandboxRecord.parse(cloudId ? { ...record, cloudId } : record);
        await this.cache?.put(
          { record: sandbox, version: written.version, ...(ref !== sandbox.name && { ref }) },
          ref,
        );
      }

      return { version: written.version };
    } catch (cause) {
      if (cause instanceof StateClientError) {
        if (cause.code === "CONFLICT")
          throw new CliError("CONFLICT", `Store record ${ref} changed concurrently`);
        throw cloudError(cause, ref);
      }

      throw cause;
    }
  }

  async remove(kind: RecordKind, name: string, version?: string): Promise<void> {
    const ref = RecordRef.parse(name);

    try {
      // A create that failed before/at the provider settles to `failed`, keeping history in the
      // fleet while immediately releasing `active_ref` so the name can be reused.
      if (kind === "sandbox") {
        const pending = this.creating.get(ref);

        if (pending && (version === undefined || pending.version === version)) {
          await this.client.updateRecord(
            "sandbox",
            ref,
            { ...cloudPayload("sandbox", ref, pending.record), status: "failed" },
            pending.version,
          );
          this.creating.delete(ref);

          return;
        }
      }

      await this.client.remove(kind, ref, version);

      if (kind === "sandbox") await this.cache?.drop(ref);

      if (kind === "sandbox" && this.creating.get(ref)?.version === version)
        this.creating.delete(ref);
    } catch (cause) {
      if (cause instanceof StateClientError) {
        if (cause.code === "CONFLICT")
          throw new CliError("CONFLICT", `Store record ${ref} changed concurrently`);
        throw cloudError(cause, ref);
      }

      throw cause;
    }
  }

  async list(
    kind: RecordKind,
    cursor?: string,
    limit = 1000,
  ): Promise<{ names: string[]; cursor?: string }> {
    try {
      const page = await this.client.list(kind, cursor, limit);

      return { names: page.refs, cursor: page.cursor };
    } catch (cause) {
      if (cause instanceof StateClientError) throw cloudError(cause, kind);

      throw cause;
    }
  }

  /** Best-effort refresh of `last_seen_at` for listed sandboxes; ignores transient failures. */
  async markSeen(refs: readonly string[]): Promise<void> {
    if (!refs.length) return;
    await this.client.seen(refs, { retry: { attempts: 1 }, quiet: true }).catch(() => undefined);
  }

  /** Best-effort setup cache hit touch; ignores transient failures so hits never fail create. */
  async touchCacheUse(name: string): Promise<void> {
    await this.client
      .touchSnapshotUse(name, {
        retry: { attempts: 1 },
        quiet: true,
        signal: AbortSignal.timeout(3_000),
      })
      .catch(() => undefined);
  }
}
