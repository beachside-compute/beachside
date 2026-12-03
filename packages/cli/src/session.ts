import type { BeachsideClient, SandboxHandle } from "beachside";
import { cloudSync, noteStillPending } from "./cloud";
import { loadConfig, maxSandboxes, stateDir, type Env, type LoadedConfig } from "./config";
import { CliError, registerSecret, type Output } from "./output";
import { connect, descriptor, resolveProfile, type ResolvedProfile } from "./providers";
import { SecretReader } from "./secrets";
import { MirroredStateStore, type CloudSync } from "./mirror";
import { FsStateStore, type SandboxRecord, type StateStore } from "./store";

export type GlobalFlags = {
  json: boolean;
  profile?: string;
  provider?: string;
  config?: string;
  stateDir?: string;
};

export type Context = {
  env: Env;
  cwd: string;
  out: Output;
  flags: GlobalFlags;
  signal: AbortSignal;
  /** The CLI's own stdin, read as it arrives. */
  stdin: () => AsyncIterable<Uint8Array>;
  /** Whether stdin and stderr are both terminals, so a person may be there to answer questions. */
  terminal?: boolean;
  /** The command creates beachside.json, so a --config path that doesn't exist yet is fine. */
  createsConfig?: boolean;
};

/** Lazily loaded configuration, store and provider connections for one invocation. */
export class Session {
  readonly usedProviders = new Set<string>();
  private loaded?: LoadedConfig;
  private opened: BeachsideClient<true>[] = [];
  private readonly secrets: SecretReader;
  private sync?: Promise<CloudSync | null>;
  private atEnd?: { single: boolean; seen: string[] };
  /** Set by commands that already call the cloud; the rest only queue their updates. */
  callsCloud = false;

  constructor(readonly ctx: Context) {
    this.secrets = new SecretReader(ctx.env, ctx.signal);
  }

  async config(): Promise<LoadedConfig> {
    this.loaded ??= await loadConfig(this.ctx.flags.config, this.ctx.env, this.ctx.createsConfig);

    return this.loaded;
  }

  async store(): Promise<StateStore> {
    const { flags, env, cwd } = this.ctx;

    const local = new FsStateStore(stateDir(flags.stateDir, await this.config(), env, cwd));
    const sync = await this.cloud();

    return sync ? new MirroredStateStore(local, sync) : local;
  }

  /** Beachside Cloud sync, or null when signed out, without an org, or turned off. */
  async cloud(): Promise<CloudSync | null> {
    this.sync ??= cloudSync(this);

    return this.sync;
  }

  /**
   * Once the command's own work is done, resend pending updates (and mark `seen` refs as seen).
   * Only commands that already call the cloud ask for this; `single` keeps it to one quick try.
   */
  syncAtEnd(options: { single: boolean; seen?: string[] }): void {
    this.callsCloud = true;
    this.atEnd = {
      single: (this.atEnd?.single ?? true) && options.single,
      seen: [...(this.atEnd?.seen ?? []), ...(options.seen ?? [])],
    };
  }

  private async finishSync(): Promise<void> {
    const wanted = this.atEnd;
    this.atEnd = undefined;

    if (!wanted || this.ctx.signal.aborted) return;
    const sync = await this.cloud().catch(() => null);

    // A cloud that just failed this command would fail the resend the same way.
    if (!sync || sync.failing) return;
    const quick = { retry: { attempts: 1 }, quiet: true };

    const [resent] = await Promise.all([
      sync.resend({ single: wanted.single }).catch(() => null),
      wanted.seen.length
        ? sync.client.seen(wanted.seen, quick).catch(() => undefined)
        : Promise.resolve(),
    ]);

    if (resent) noteStillPending(this, resent);
  }

  async limit(): Promise<number | null> {
    return maxSandboxes(await this.config(), this.ctx.env);
  }

  /** The profile selected by flags, environment or the config default. */
  async profile(): Promise<ResolvedProfile> {
    return resolveProfile(this.ctx.flags, await this.config(), this.ctx.env, this.ctx.cwd);
  }

  /** The profile a stored sandbox was created with: a configured profile, else an env-only provider. */
  async profileNamed(name: string): Promise<ResolvedProfile> {
    const loaded = await this.config();

    if (loaded.value.profiles?.[name])
      return resolveProfile({ profile: name }, loaded, this.ctx.env, this.ctx.cwd);

    if (descriptor(name))
      return resolveProfile({ provider: name }, loaded, this.ctx.env, this.ctx.cwd);

    throw new CliError(
      "USAGE",
      `Profile ${name} is no longer defined`,
      `restore it in ${loaded.path}; the sandbox was created with it`,
    );
  }

  /** A value with any password-manager reference read; plain values pass through. */
  async secret(value: string, where: string, signal?: AbortSignal): Promise<string> {
    const reader =
      signal && this.ctx.signal.aborted ? new SecretReader(this.ctx.env, signal) : this.secrets;

    const resolved = String(await reader.resolve(value, where));

    // Only password-manager values are secret by construction; a plain value passes as given.
    if (resolved !== value) registerSecret(resolved);

    return resolved;
  }

  async connect(profile: ResolvedProfile): Promise<BeachsideClient<true>> {
    const official = descriptor(profile.provider);
    this.usedProviders.add(official?.module === profile.module ? official.id : "custom");
    const client = await connect(profile, this.ctx.cwd, this.ctx.env, this.secrets);
    this.opened.push(client);

    return client;
  }

  async reopen(
    record: SandboxRecord,
    client?: BeachsideClient<true>,
  ): Promise<SandboxHandle<true>> {
    if (!record.reference)
      throw new CliError(
        "UNSUPPORTED",
        `Sandbox ${record.name} has no reopenable reference (status ${record.status})`,
        "inspect it with the provider's own tools; `beachside rm --force` drops the record",
      );
    const connected = client ?? (await this.connect(await this.profileNamed(record.profile)));

    return connected.sandboxes.get(record.reference, { signal: this.ctx.signal });
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.opened.splice(0).map((client) => client.close()));
    await this.finishSync();
  }
}
