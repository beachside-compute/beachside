import { ObservedSandboxRecord, type SandboxReporter } from "beachside/reporting";
import { descriptor } from "./providers";
import { SandboxRecord, sandboxId, type RecordKind, type StateStore } from "./store";

/** Labels within the cloud's limits; longer ones stay on this machine. */
function boundedLabels(labels: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(labels)
      .filter(([key, value]) => key.length >= 1 && key.length <= 128 && value.length <= 512)
      .slice(0, 64),
  );
}

/** The slice of a sandbox record Beachside Cloud keeps: no addons, setup, grant or board. */
export function observedSandbox(record: SandboxRecord): ObservedSandboxRecord {
  const projected = record.reference && {
    version: record.reference.version,
    kind: record.reference.kind,
    provider: record.reference.provider,
    scope: record.reference.scope,
    nativeId: record.reference.nativeId,
    ...(record.reference.generation && { generation: record.reference.generation }),
    ownership: record.reference.ownership,
  };

  // A reference with values beyond the cloud's limits is left out rather than losing the report.
  const reference = ObservedSandboxRecord.shape.reference.safeParse(projected).data ?? null;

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
    reference,
    ...(record.adopted && { adopted: true }),
  };
}

/**
 * The local store, with each sandbox write also reported to Beachside Cloud. Local records stay
 * the source of truth: reports are sent after the local write and never fail it.
 */
export class MirroredStateStore implements StateStore {
  constructor(
    private readonly local: StateStore,
    private readonly reporter: SandboxReporter,
  ) {}

  get: StateStore["get"] = (kind, name) => this.local.get(kind, name);

  list: StateStore["list"] = (kind, cursor, limit) => this.local.list(kind, cursor, limit);

  create: StateStore["create"] = async (kind, name, record) => {
    const written = await this.local.create(kind, name, record);

    if (kind === "sandbox") this.report(SandboxRecord.parse(record));

    return written;
  };

  update: StateStore["update"] = async (kind, name, record, version) => {
    const written = await this.local.update(kind, name, record, version);

    if (kind === "sandbox") this.report(SandboxRecord.parse(record));

    return written;
  };

  async remove(kind: RecordKind, name: string, version?: string): Promise<void> {
    const removed = kind === "sandbox" ? await this.local.get(kind, name) : null;
    await this.local.remove(kind, name, version);

    if (removed) this.reporter.removed(sandboxId(SandboxRecord.parse(removed.record)));
  }

  private report(record: SandboxRecord): void {
    this.reporter.report(sandboxId(record), observedSandbox(record));
  }
}
