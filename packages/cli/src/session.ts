import type { BeachsideClient, SandboxHandle } from "beachside";
import type { SandboxReporter } from "beachside/reporting";
import { cloudReporter } from "./cloud";
import { loadConfig, maxSandboxes, stateDir, type Env, type LoadedConfig } from "./config";
import { CliError, registerSecret, type Output } from "./output";
import { connect, descriptor, resolveProfile, type ResolvedProfile } from "./providers";
import { SecretReader } from "./secrets";
import { MirroredStateStore } from "./mirror";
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
  private reporter?: Promise<SandboxReporter | null>;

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
    this.reporter ??= cloudReporter(this);
    const reporter = await this.reporter;

    return reporter ? new MirroredStateStore(local, reporter) : local;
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
  async secret(value: string, where: string): Promise<string> {
    const resolved = String(await this.secrets.resolve(value, where));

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
    // Reports still in flight get a moment; the fleet misses whatever does not arrive.
    await (await this.reporter)?.flush(3000);
  }
}
