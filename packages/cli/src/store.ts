import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RecoveryReference } from "beachside";
import { ObservedSandboxRecord } from "beachside/reporting";
import { z } from "zod";
import { AddonRecord } from "./addons";
import { SetupRecord } from "./setups";
import { CliError, usage } from "./output";

export const RecordName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

const base32 = "0123456789abcdefghjkmnpqrstvwxyz";

function sandboxIdFrom(bytes: Uint8Array): string {
  return `sbx_${Array.from(bytes.subarray(0, 26), (byte) => base32[byte % 32]).join("")}`;
}

/** A new sandbox's id: unlike its name, it is never reused, here or on another machine. */
export function newSandboxId(): string {
  return sandboxIdFrom(randomBytes(26));
}

/** The record's id; records from older CLIs get one derived from what they hold, so it is stable. */
export function sandboxId(record: Pick<SandboxRecord, "id" | "provider" | "name" | "createdAt">) {
  return (
    record.id ??
    sandboxIdFrom(
      createHash("sha256")
        .update(`${record.provider}\0${record.name}\0${record.createdAt}`)
        .digest(),
    )
  );
}

/**
 * Tolerant readers for persisted ResourceScope / ResourceReference objects: unknown fields from
 * newer Cloud/CLI versions are ignored on read and stripped so strict adapter validation on
 * `open()` and `Image.prepared()` still succeeds.
 */
const StoredResourceScope = z.object({
  authority: z.object({ kind: z.string().min(1).max(64), id: z.string().min(1).max(512) }),
  partition: z
    .record(z.string().min(1).max(64), z.string().max(2048))
    .refine((value) => Object.keys(value).length <= 32),
});

function storedResourceReference<K extends "sandbox" | "image" | "snapshot">(kind: K) {
  return z.object({
    version: z.literal(1),
    kind: z.literal(kind),
    provider: z.string().min(1).max(128),
    scope: StoredResourceScope,
    nativeId: z.string().min(1).max(512),
    generation: z.string().min(1).max(512).optional(),
    ownership: z.enum(["borrowed", "verified-created", "unknown"]),
    history: z
      .json()
      .refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= 4096)
      .optional(),
    receipt: z.string().min(1).max(4096).optional(),
  });
}

const sandboxGrantFields = {
  /** The broker's name in beachside.json; absent when it came from BEACHSIDE_BROKER_URL. */
  broker: z.string().min(1).optional(),
  /** The broker origin, so `rm` revokes at the broker that issued it. */
  url: z.string().min(1),
  id: z.string().min(1).max(128),
  integrations: z.array(z.string().min(1)),
  /** Variable names the grant set in the sandbox environment. */
  env: z.array(z.string().min(1)),
  expiresAt: z.iso.datetime({ offset: true }),
};

export const SandboxGrantRecord = z.looseObject(sandboxGrantFields);

export type SandboxGrantRecord = z.infer<z.ZodObject<typeof sandboxGrantFields>>;

const sandboxBoardFields = {
  /** The board's name in the beachbar config, so `rm` revokes on the board that issued it. */
  board: z.string().min(1),
  url: z.string().min(1),
  tokenId: z.string().min(1).max(64),
  agent: z.string().min(1),
  role: z.string().min(1),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
};

export const SandboxBoardRecord = z.looseObject(sandboxBoardFields);

export type SandboxBoardRecord = z.infer<z.ZodObject<typeof sandboxBoardFields>>;

const SandboxConfigPin = z.discriminatedUnion("source", [
  z.looseObject({
    name: z.string().min(1).max(128),
    source: z.literal("org"),
    version: z.number().int().positive(),
  }),
  z.looseObject({
    name: z.string().min(1).max(128),
    source: z.literal("local"),
    version: z.never().optional(),
  }),
]);

const SandboxSetupPin = z.discriminatedUnion("source", [
  z.looseObject({
    name: z.string().min(1).max(128),
    source: z.literal("org"),
    version: z.number().int().positive(),
  }),
  z.looseObject({
    name: z.string().min(1).max(128),
    source: z.literal("local"),
    version: z.never().optional(),
  }),
  z.looseObject({
    name: z.string().min(1).max(128),
    source: z.literal("project"),
    version: z.never().optional(),
  }),
]);

/** Pinned profile, setup, and env-set versions used when the sandbox was created. */
export const SandboxConfigRecord = z.looseObject({
  profile: SandboxConfigPin.optional(),
  setups: z.array(SandboxSetupPin).max(64).optional(),
  envSets: z.array(SandboxConfigPin).max(64).optional(),
});

export type SandboxConfigPin =
  | { name: string; source: "org"; version: number }
  | { name: string; source: "local" };

export type SandboxSetupPin =
  | { name: string; source: "org"; version: number }
  | { name: string; source: "local" }
  | { name: string; source: "project" };

export type SandboxConfigRecord = {
  profile?: SandboxConfigPin;
  setups?: SandboxSetupPin[];
  envSets?: SandboxConfigPin[];
};

const StoredSandboxResources = z
  .looseObject({
    vcpus: z.number().positive().max(4096),
    memoryMiB: z
      .number()
      .int()
      .positive()
      .max(64 * 1024 * 1024),
  })
  .optional();

const sandboxRecordFields = {
  format: z.literal(1),
  kind: z.literal("sandbox"),
  /** Set once when the record is first written; absent on records from older CLIs. */
  id: z
    .string()
    .regex(/^sbx_[0-9a-z]{26}$/)
    .optional(),
  /** Beachside Cloud's own id for the sandbox, set when its create registered there. */
  cloudId: z
    .string()
    .regex(/^sbx_[0-9A-Za-z]{20}$/)
    .optional(),
  name: RecordName,
  /**
   * `creating` claims the name before the provider call; `unknown` keeps an uncertain create for gc;
   * `suspended` follows a confirmed `beachside suspend`, and `beachside resume` sets `created` again.
   */
  status: z.enum(["creating", "created", "suspended", "unknown"]),
  profile: z.string().min(1),
  provider: z.string().min(1),
  createdAt: z.iso.datetime({ offset: true }),
  labels: z.record(z.string(), z.string()),
  image: z.string().optional(),
  reference: storedResourceReference("sandbox").nullable(),
  /**
   * Set by `beachside adopt`: the record came from a provider listing, not a create by this CLI, so
   * `rm` refuses it without --force and `rm --all` skips it. Absent on created records.
   */
  adopted: z.literal(true).optional(),
  /** Servers `create --with` set up, with how to reach each one. Absent without --with. */
  addons: z.array(AddonRecord).optional(),
  /** What `--setup` ran and how it ended. Absent when no setup ran. */
  setup: SetupRecord.optional(),
  /** The SDK's operation reference for an uncertain create; the SDK validates it on recovery. */
  recovery: z
    .custom<RecoveryReference>(
      (value) => z.record(z.string(), z.unknown()).safeParse(value).success,
    )
    .optional(),
  /** The credential-broker grant `create --grant` put in the sandbox env; never the token. */
  grant: SandboxGrantRecord.optional(),
  /** Env-set secrets and how each reaches the sandbox; names only, never values. */
  secrets: z
    .array(
      z.looseObject({
        env: z.string().min(1).max(256),
        /** `plain`: the value is in the sandbox env; `provider`: the provider brokers it. */
        delivery: z.enum(["plain", "provider"]),
        hosts: z.array(z.string().min(1)).max(64).optional(),
      }),
    )
    .max(256)
    .optional(),
  /** The beachbar token `create --board` put in the sandbox env; never the token itself. */
  board: SandboxBoardRecord.optional(),
  /** Size and region, for Beachside Cloud's cost estimates; absent when neither is known. */
  resources: StoredSandboxResources,
  region: ObservedSandboxRecord.shape.region,
  /** Pinned config sources and versions used to create this sandbox. */
  config: SandboxConfigRecord.optional(),
  /** True when the sandbox was created with user-supplied `OTEL_EXPORTER_OTLP_*` env. */
  customOtel: z.literal(true).optional(),
};

/**
 * Persisted sandbox record (local FsStateStore and Beachside Cloud StateStore). Uses
 * `z.looseObject` so unknown fields written by newer CLI or Cloud versions survive reads and
 * read-modify-write updates without failing with `STORE_INVALID`.
 */
export const SandboxRecord = z.looseObject(sandboxRecordFields);

export type SandboxRecord = Omit<
  z.infer<z.ZodObject<typeof sandboxRecordFields>>,
  "addons" | "setup" | "grant" | "board" | "config" | "resources" | "secrets"
> & {
  addons?: AddonRecord[];
  setup?: SetupRecord;
  grant?: SandboxGrantRecord;
  board?: SandboxBoardRecord;
  config?: SandboxConfigRecord;
  resources?: ObservedSandboxRecord["resources"];
  secrets?: Array<{
    env: string;
    delivery: "plain" | "provider";
    hosts?: string[];
  }>;
};

const retainedResourceFields = {
  kind: z.string().min(1),
  id: z.string().min(1),
  ownership: z.enum(["verified", "unknown"]),
  cleanup: z.enum(["manual", "provider_expiry", "none_known"]),
};

export const RetainedResource = z.looseObject(retainedResourceFields);

export type RetainedResource = z.infer<z.ZodObject<typeof retainedResourceFields>>;

const imageRecordFields = {
  format: z.literal(1),
  kind: z.literal("image"),
  name: RecordName,
  /**
   * `building` claims the name before the provider call; `unknown` keeps an uncertain build;
   * `deleting` keeps a delete whose outcome is unknown until `beachside image rm` confirms it.
   */
  status: z.enum(["building", "built", "unknown", "deleting"]),
  profile: z.string().min(1),
  provider: z.string().min(1),
  createdAt: z.iso.datetime({ offset: true }),
  /** The OCI reference as typed; `--image` matches it exactly, so a mutable tag keeps its build. */
  source: z.string().min(1),
  /** The SDK's prepared image, bound to the provider account and scope that built it. */
  prepared: z
    .looseObject({
      kind: z.literal("prepared"),
      value: z.string().min(1),
      provider: z.string().min(1),
      scope: StoredResourceScope,
    })
    .nullable(),
  /** Provider-side artifacts the build left behind. `beachside image rm` deletes the built image. */
  retainedResources: z.array(RetainedResource),
  /** The SDK's scoped image reference for the build; absent on records from older CLIs. */
  reference: storedResourceReference("image").optional(),
  recovery: z
    .custom<RecoveryReference>(
      (value) => z.record(z.string(), z.unknown()).safeParse(value).success,
    )
    .optional(),
};

export const ImageRecord = z.looseObject(imageRecordFields);

export type ImageRecord = Omit<
  z.infer<z.ZodObject<typeof imageRecordFields>>,
  "prepared" | "retainedResources"
> & {
  prepared: {
    kind: "prepared";
    value: string;
    provider: string;
    scope: z.infer<typeof StoredResourceScope>;
  } | null;
  retainedResources: RetainedResource[];
};

const snapshotRecordFields = {
  format: z.literal(1),
  kind: z.literal("snapshot"),
  name: RecordName,
  /**
   * `capturing` claims the name before the provider call; `unknown` keeps an uncertain capture;
   * `deleting` keeps a delete whose outcome is unknown until `beachside snapshot rm` confirms it.
   */
  status: z.enum(["capturing", "captured", "unknown", "deleting"]),
  profile: z.string().min(1),
  provider: z.string().min(1),
  createdAt: z.iso.datetime({ offset: true }),
  /** Store name of the sandbox it was captured from. */
  sandbox: z.string().min(1),
  /** What the capture keeps: `filesystem` or `filesystem+memory`. */
  preserve: z.string().min(1).nullable(),
  reference: storedResourceReference("snapshot").nullable(),
  recovery: z
    .custom<RecoveryReference>(
      (value) => z.record(z.string(), z.unknown()).safeParse(value).success,
    )
    .optional(),
  /** Set on setup caches: the snapshot belongs to the cache, never to a sandbox. */
  cache: z
    .looseObject({
      key: z.string().regex(/^[0-9a-f]{32}$/),
      /** The named setups or paths it caches, for `setup cache ls` and `setup cache rm`. */
      setup: z.string().min(1),
      builtAt: z.iso.datetime({ offset: true }),
      buildSeconds: z.number().nonnegative().nullable(),
      /** After this the next create rebuilds it; nothing is deleted on a timer. */
      maxAgeSeconds: z.number().int().positive(),
      /** Set while a create builds or rebuilds it: the claim other creates respect. */
      claimedAt: z.iso.datetime({ offset: true }).optional(),
    })
    .optional(),
};

export const SnapshotRecord = z.looseObject(snapshotRecordFields);

export type SnapshotRecord = Omit<z.infer<z.ZodObject<typeof snapshotRecordFields>>, "cache"> & {
  cache?: {
    key: string;
    setup: string;
    builtAt: string;
    buildSeconds: number | null;
    maxAgeSeconds: number;
    claimedAt?: string;
  };
};

export type Records = { sandbox: SandboxRecord; image: ImageRecord; snapshot: SnapshotRecord };

export type RecordKind = keyof Records;

/** The schema that guards each kind of record on every read and write. */
type RecordSchemas = { [K in RecordKind]: z.ZodType<Records[K]> };

export const recordSchemas: RecordSchemas = {
  sandbox: SandboxRecord,
  image: ImageRecord,
  snapshot: SnapshotRecord,
};

const schemas = recordSchemas;

const folders = {
  sandbox: "sandboxes",
  image: "images",
  snapshot: "snapshots",
} satisfies Record<RecordKind, string>;

export type Versioned<R = SandboxRecord> = {
  record: R;
  version: string;
  /** Underlying store ref when different from `record.name` (e.g. SDK `sbx_…` records in Cloud). */
  ref?: string;
};

/**
 * Per-record operations only (no operations across records, no transactions), so an object
 * store with conditional writes can implement the same contract later.
 */
export interface StateStore {
  get<K extends RecordKind>(kind: K, name: string): Promise<Versioned<Records[K]> | null>;
  /** Claims a name; CONFLICT when it is taken. */
  create<K extends RecordKind>(
    kind: K,
    name: string,
    record: Records[K],
  ): Promise<{ version: string; cloudId?: string }>;
  /** Compare-and-swap on the version returned by get/create; CONFLICT on mismatch. */
  update<K extends RecordKind>(
    kind: K,
    name: string,
    record: Records[K],
    version: string,
  ): Promise<{ version: string }>;
  remove(kind: RecordKind, name: string, version?: string): Promise<void>;
  list(
    kind: RecordKind,
    cursor?: string,
    limit?: number,
  ): Promise<{ names: string[]; cursor?: string }>;
}

function errorCode(cause: unknown): string | undefined {
  return cause instanceof Error && "code" in cause ? String(cause.code) : undefined;
}

function versionOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function encode<K extends RecordKind>(kind: K, record: Records[K]): string {
  return `${JSON.stringify(schemas[kind].parse(record), null, 2)}\n`;
}

/** A lock older than this belongs to a crashed process and may be broken. */
const STALE_LOCK_MS = 30_000;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * JSON files under `<dir>/sandboxes/<name>.json` and `<dir>/images/<name>.json`. Readers never see partial files: create links a
 * fully written temporary file into place (failing if the name exists) and update renames one.
 * update and remove hold a short per-record lock file so their version check is a real
 * compare-and-swap between CLI processes.
 */
export class FsStateStore implements StateStore {
  constructor(readonly dir: string) {}

  private folder(kind: RecordKind): string {
    return join(this.dir, folders[kind]);
  }

  private path(kind: RecordKind, name: string): string {
    return join(this.folder(kind), `${RecordName.parse(name)}.json`);
  }

  private async temporary(kind: RecordKind, name: string, text: string): Promise<string> {
    await mkdir(this.folder(kind), { recursive: true });
    const path = `${this.path(kind, name)}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(path, text, { flag: "wx" });

    return path;
  }

  private async locked<T>(kind: RecordKind, name: string, action: () => Promise<T>): Promise<T> {
    const lock = `${this.path(kind, name)}.lock`;
    await mkdir(this.folder(kind), { recursive: true });

    for (let attempt = 0; ; attempt++) {
      try {
        await writeFile(lock, String(process.pid), { flag: "wx" });
        break;
      } catch (cause) {
        if (errorCode(cause) !== "EEXIST") throw cause;
        const held = await stat(lock).catch(() => null);

        if (held && Date.now() - held.mtimeMs > STALE_LOCK_MS) await unlink(lock).catch(() => {});
        else if (attempt >= 100)
          throw new CliError("CONFLICT", `Store record ${name} is locked by another process`);
        else await sleep(20);
      }
    }

    try {
      return await action();
    } finally {
      await unlink(lock).catch(() => {});
    }
  }

  async get<K extends RecordKind>(kind: K, name: string): Promise<Versioned<Records[K]> | null> {
    let text: string;

    try {
      text = await readFile(this.path(kind, name), "utf8");
    } catch (cause) {
      if (errorCode(cause) === "ENOENT") return null;
      throw cause;
    }

    let json: z.infer<ReturnType<typeof z.json>>;

    try {
      json = z.json().parse(JSON.parse(text));
    } catch {
      throw new CliError(
        "STORE_INVALID",
        `Store record ${this.path(kind, name)} is not valid JSON`,
      );
    }

    const parsed = schemas[kind].safeParse(json);

    if (!parsed.success)
      throw new CliError("STORE_INVALID", `Store record ${this.path(kind, name)} is invalid`);

    return { record: parsed.data, version: versionOf(text) };
  }

  async create<K extends RecordKind>(
    kind: K,
    name: string,
    record: Records[K],
  ): Promise<{ version: string }> {
    const text = encode(kind, record);
    const temporary = await this.temporary(kind, name, text);

    try {
      await link(temporary, this.path(kind, name));
    } catch (cause) {
      if (errorCode(cause) === "EEXIST")
        throw new CliError("CONFLICT", `Name ${name} is already in use`);
      throw cause;
    } finally {
      await unlink(temporary).catch(() => {});
    }

    return { version: versionOf(text) };
  }

  async update<K extends RecordKind>(
    kind: K,
    name: string,
    record: Records[K],
    version: string,
  ): Promise<{ version: string }> {
    return this.locked(kind, name, async () => {
      const current = await this.get(kind, name);

      if (!current || current.version !== version)
        throw new CliError("CONFLICT", `Store record ${name} changed concurrently`);
      const text = encode(kind, record);
      await rename(await this.temporary(kind, name, text), this.path(kind, name));

      return { version: versionOf(text) };
    });
  }

  async remove(kind: RecordKind, name: string, version?: string): Promise<void> {
    await this.locked(kind, name, async () => {
      if (version !== undefined) {
        const current = await this.get(kind, name);

        if (current && current.version !== version)
          throw new CliError("CONFLICT", `Store record ${name} changed concurrently`);
      }

      try {
        await unlink(this.path(kind, name));
      } catch (cause) {
        if (errorCode(cause) !== "ENOENT") throw cause;
      }
    });
  }

  async list(
    kind: RecordKind,
    cursor?: string,
    limit = 1000,
  ): Promise<{ names: string[]; cursor?: string }> {
    let files: string[];

    try {
      files = await readdir(this.folder(kind));
    } catch (cause) {
      if (errorCode(cause) === "ENOENT") return { names: [] };
      throw cause;
    }

    const names = files
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -5))
      .filter((name) => RecordName.safeParse(name).success && (!cursor || name > cursor))
      .sort();

    const page = names.slice(0, limit);

    return { names: page, cursor: names.length > limit ? page.at(-1) : undefined };
  }
}

/** Every readable record; an unreadable one is reported to `onInvalid` and skipped. */
export async function listAll<K extends RecordKind>(
  store: StateStore,
  kind: K,
  onInvalid?: (message: string) => void,
): Promise<Versioned<Records[K]>[]> {
  const found: Versioned<Records[K]>[] = [];
  let cursor: string | undefined;

  do {
    const page = await store.list(kind, cursor);

    for (const name of page.names) {
      try {
        const entry = await store.get(kind, name);

        if (entry) found.push(entry);
      } catch (cause) {
        if (!(cause instanceof CliError) || cause.code !== "STORE_INVALID") throw cause;
        onInvalid?.(`warning: ${cause.message}; skipped`);
      }
    }

    cursor = page.cursor;
  } while (cursor);

  return found;
}

export function checkName(name: string): string {
  const parsed = RecordName.safeParse(name);

  if (!parsed.success)
    throw usage(
      `Invalid name ${name}`,
      "use 1-63 lowercase letters, digits and dashes, starting with a letter or digit",
    );

  return parsed.data;
}

export function generatedName(): string {
  return `sb-${randomBytes(3).toString("hex").slice(0, 5)}`;
}
