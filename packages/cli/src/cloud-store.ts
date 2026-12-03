import {
  CloudSandboxId,
  ObservedSandboxRecord,
  RecordRef,
  StateClientError,
  cloudCause,
  type StateClient,
  type StateRecordPayload,
} from "beachside/reporting";
import { CliError } from "./output";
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

function parseRecord<K extends RecordKind>(
  kind: K,
  name: string,
  raw: StateRecordPayload,
  cloudId?: string,
): Records[K] {
  if (kind === "sandbox") {
    const parsed = SandboxRecord.safeParse(raw);

    if (parsed.success) {
      const value = cloudId && !parsed.data.cloudId ? { ...parsed.data, cloudId } : parsed.data;

      return recordSchemas[kind].parse(value);
    }

    // An active sandbox written by the SDK (BEACHSIDE_TOKEN) lacks a CLI `profile`; project it onto
    // its provider name so `ls`, `inspect`, and `rm` work cleanly across the org.
    const observed = ObservedSandboxRecord.safeParse(raw);

    if (observed.success && observed.data.status !== "failed") {
      const projected = SandboxRecord.safeParse({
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
  /** Creating sandbox claims made by this process, so a rejected create settles to `failed`. */
  private readonly creating = new Map<string, SandboxRecord>();
  /** Cloud-assigned `sbx_` ids from creates/reads, preserved across subsequent updates. */
  private readonly cloudIds = new Map<string, string>();

  constructor(readonly client: StateClient) {}

  async get<K extends RecordKind>(kind: K, name: string): Promise<Versioned<Records[K]> | null> {
    const ref = RecordRef.parse(name);

    try {
      const found = await this.client.getRecord(kind, ref);

      if (!found) return null;
      const cloudId = kind === "sandbox" ? CloudSandboxId.safeParse(found.id).data : undefined;

      if (cloudId) this.cloudIds.set(ref, cloudId);

      return { record: parseRecord(kind, ref, found.record, cloudId), version: found.version };
    } catch (cause) {
      if (cause instanceof StateClientError) throw cloudError(cause, name);
      throw cause;
    }
  }

  async create<K extends RecordKind>(
    kind: K,
    name: string,
    record: Records[K],
  ): Promise<{ version: string }> {
    const validName = RecordName.parse(name);
    const parsed = recordSchemas[kind].parse(record);

    try {
      const written = await this.client.putRecord(kind, validName, parsed, { create: true });

      if (kind === "sandbox") {
        const sandbox = SandboxRecord.parse(parsed);
        const cloudId = CloudSandboxId.safeParse(written.id).data;

        if (cloudId) this.cloudIds.set(validName, cloudId);

        if (sandbox.status === "creating") this.creating.set(validName, sandbox);
      }

      return { version: written.version };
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
    let payload: StateRecordPayload = recordSchemas[kind].parse(record);

    if (kind === "sandbox") {
      const sandbox = SandboxRecord.parse(payload);
      const cloudId = sandbox.cloudId ?? this.cloudIds.get(ref);

      if (cloudId && !sandbox.cloudId) payload = { ...sandbox, cloudId };
      this.creating.delete(ref);
    }

    try {
      const written = await this.client.putRecord(kind, ref, payload, { version });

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

        if (pending) {
          this.creating.delete(ref);
          const cloudId = pending.cloudId ?? this.cloudIds.get(ref);
          await this.client.putRecord(
            "sandbox",
            ref,
            { ...pending, ...(cloudId && { cloudId }), status: "failed" },
            version ? { version } : {},
          );

          return;
        }
      }

      await this.client.remove(kind, ref, version);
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
  async markSeen(names: readonly string[]): Promise<void> {
    if (!names.length) return;
    await this.client.seen(names, { retry: { attempts: 1 }, quiet: true }).catch(() => undefined);
  }
}
