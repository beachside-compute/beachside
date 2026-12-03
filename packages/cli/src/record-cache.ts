import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { RecordRef } from "beachside/reporting";
import { z } from "zod";
import { configHome, type Env } from "./config";
import { SandboxRecord, type Versioned } from "./store";

/** A cached copy younger than this finds a sandbox without asking Beachside Cloud. */
export const FRESH_MS = 5 * 60_000;

const CachedEntry = z.object({
  cachedAt: z.number(),
  ref: RecordRef,
  version: z.string(),
  record: SandboxRecord,
});

export type CachedSandbox = Versioned & { cachedAt: number };

/** Where every org's cached records live; `beachside logout` removes it. */
export function recordCacheRoot(env: Env): string {
  return join(configHome(env), "cloud-cache");
}

/**
 * The last Beachside Cloud record the CLI read or wrote for each sandbox, one folder per cloud
 * address and org. Cloud stays the only source of truth: this copy only finds a sandbox for
 * commands that never change its record, and every failure here is ignored.
 */
export class RecordCache {
  readonly dir: string;

  constructor(env: Env, url: string, org: string) {
    const key = createHash("sha256").update(`${url}\0${org}`).digest("hex").slice(0, 16);
    this.dir = join(recordCacheRoot(env), key, "sandboxes");
  }

  private path(ref: string): string {
    return join(this.dir, `${RecordRef.parse(ref)}.json`);
  }

  async put(entry: Versioned, ref = entry.ref ?? entry.record.name): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const path = this.path(ref);
      const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
      const body = { cachedAt: Date.now(), ref, version: entry.version, record: entry.record };

      await writeFile(temporary, JSON.stringify(body), { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, path);
    } catch {
      // A cache that cannot be written only means the next lookup asks Beachside Cloud.
    }
  }

  async drop(ref: string): Promise<void> {
    if (!RecordRef.safeParse(ref).success) return;
    await unlink(this.path(ref)).catch(() => undefined);
  }

  private async read(file: string): Promise<CachedSandbox | null> {
    try {
      const parsed = CachedEntry.safeParse(
        JSON.parse(await readFile(join(this.dir, file), "utf8")),
      );

      if (!parsed.success) return null;
      const { cachedAt, ref, version, record } = parsed.data;

      return { cachedAt, version, record, ...(ref !== record.name && { ref }) };
    } catch {
      return null;
    }
  }

  private async files(): Promise<string[]> {
    return (await readdir(this.dir).catch((): string[] => [])).filter((file) =>
      file.endsWith(".json"),
    );
  }

  /**
   * Deletes every copy too old to be used, unreadable copies and leftover temporary files, so
   * nothing older than `FRESH_MS` stays on disk past the next cached lookup or `ls`.
   */
  async sweep(): Promise<void> {
    const files = await readdir(this.dir).catch((): string[] => []);

    await Promise.all(
      files.map(async (file) => {
        const path = join(this.dir, file);

        // Another process may be writing a temporary file right now; only an abandoned one goes.
        const writtenAt = file.endsWith(".json")
          ? (await this.read(file))?.cachedAt
          : (await stat(path).catch(() => null))?.mtimeMs;

        if (writtenAt === undefined || Date.now() - writtenAt >= FRESH_MS)
          await unlink(path).catch(() => undefined);
      }),
    );
  }

  /** The one cached sandbox `target` names (ref, name, native id or cloud id), or null. */
  async find(target: string): Promise<CachedSandbox | null> {
    await this.sweep();

    if (RecordRef.safeParse(target).success) {
      const exact = await this.read(`${target}.json`);

      if (exact) return exact;
    }

    const matched = new Map<string, CachedSandbox>();

    for (const file of await this.files()) {
      const entry = await this.read(file);
      const record = entry?.record;

      if (
        record &&
        (record.name === target ||
          record.reference?.nativeId === target ||
          record.cloudId === target)
      )
        matched.set(record.cloudId ?? record.id ?? file, entry);
    }

    return matched.size === 1 ? [...matched.values()][0]! : null;
  }

  /** Drops every cached record `beachside ls` no longer found in Beachside Cloud. */
  async retain(refs: readonly string[]): Promise<void> {
    await this.sweep();
    const kept = new Set(refs.map((ref) => `${ref}.json`));

    await Promise.all(
      (await this.files())
        .filter((file) => !kept.has(file))
        .map((file) => unlink(join(this.dir, file)).catch(() => undefined)),
    );
  }

  /** Drops every cached record `target` names (ref, name, native id or cloud id). */
  async forget(target: string): Promise<void> {
    for (const file of await this.files()) {
      const record = (await this.read(file))?.record;

      if (
        file === `${target}.json` ||
        (record &&
          (record.name === target ||
            record.reference?.nativeId === target ||
            record.cloudId === target))
      )
        await unlink(join(this.dir, file)).catch(() => undefined);
    }
  }
}

export async function clearRecordCache(env: Env): Promise<void> {
  await rm(recordCacheRoot(env), { recursive: true, force: true }).catch(() => undefined);
}
