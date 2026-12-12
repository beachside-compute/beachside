import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { CliError, usage } from "./output";
import { SetupConfig, SetupName } from "./setups";

export type Env = Readonly<Record<string, string | undefined>>;

export const ProfileConfig = z
  .strictObject({
    /** An official provider id; its adapter package is `@beachside/<provider>`. */
    provider: z
      .string()
      .regex(/^[a-z0-9-]{1,64}$/)
      .optional()
      .describe("An official provider id, such as boxd or e2b; `beachside providers` lists them"),
    /** Any adapter module: a package name or a path relative to the config file. */
    module: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe("Any other adapter: a package name or a path"),
    /** The module export holding the adapter definition or bound adapter. */
    export: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("The module export that holds the adapter"),
    config: z
      .record(z.string(), z.json())
      .optional()
      .describe(
        "The adapter's own settings; `beachside profile show` prints them, so keep secrets in credentials",
      ),
    credentials: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        "Credentials: a value, env:NAME, or op://, bws://, pass:// or keychain:// references",
      ),
    /** Named setups every create with this profile runs first (skip with --no-default-setup). */
    setup: z
      .array(SetupName)
      .optional()
      .describe("Named setups every create with this profile runs first"),
    /** Named env sets every create with this profile attaches. */
    envSets: z
      .array(SetupName)
      .optional()
      .describe("Named env sets every create with this profile attaches"),
    /** Enable hosted tracing (`--trace`) by default for this profile. */
    trace: z
      .boolean()
      .optional()
      .describe("Enable hosted tracing (--trace) by default for this profile"),
  })
  .refine((profile) => profile.provider || profile.module, {
    message: "A profile needs a provider or a module",
  });

export type ProfileConfig = z.infer<typeof ProfileConfig>;

export const EnvValueConfig = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("plain"),
    value: z.string().max(8192),
  }),
  z.strictObject({
    kind: z.literal("ref"),
    ref: z.string().min(1).max(512),
    /**
     * Provider-brokered: the sandbox gets a placeholder and the provider adds the value to HTTPS
     * requests for these hosts (a service preset in `for`, or `hosts`). Absent: a plain secret.
     */
    for: z.enum(["anthropic", "openai", "github", "github-api", "npm"]).optional(),
    hosts: z
      .array(
        z
          .string()
          .max(253)
          .regex(
            /^(\*\.)?[a-z0-9.-]+$/i,
            "Use a host name such as api.example.com or *.example.com.",
          ),
      )
      .min(1)
      .max(32)
      .optional(),
  }),
]);

export type EnvValueConfig = z.infer<typeof EnvValueConfig>;

export const EnvGrantConfig = z
  .strictObject({
    integration: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    baseUrlEnv: z
      .string()
      .regex(/^[A-Z_][A-Z0-9_]{0,63}$/)
      .optional(),
    apiKeyEnv: z
      .string()
      .regex(/^[A-Z_][A-Z0-9_]{0,63}$/)
      .optional(),
  })
  .refine(
    (grant) => (grant.baseUrlEnv === undefined) === (grant.apiKeyEnv === undefined),
    "Specify both baseUrlEnv and apiKeyEnv, or neither",
  )
  .refine(
    (grant) => grant.baseUrlEnv === undefined || grant.baseUrlEnv !== grant.apiKeyEnv,
    "baseUrlEnv and apiKeyEnv must be different variable names",
  );

export type EnvGrantConfig = z.infer<typeof EnvGrantConfig>;

export const EnvSetConfig = z.strictObject({
  description: z.string().max(500).optional(),
  values: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), EnvValueConfig),
  grants: z
    .array(EnvGrantConfig)
    .max(32)
    .refine(
      (grants) => new Set(grants.map((grant) => grant.integration)).size === grants.length,
      "List each broker integration at most once",
    )
    .optional(),
});

export type EnvSetConfig = z.infer<typeof EnvSetConfig>;

export const BrokerName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

export const BrokerConfig = z.strictObject({
  url: z
    .string()
    .min(1)
    .max(2048)
    .describe("The broker's HTTPS origin; http is allowed only for localhost"),
  issuerKey: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Key for issuing, renewing and revoking grants: a value, env:NAME, or op://, bws://, pass:// or keychain:// reference",
    ),
  adminKey: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Key for integrations and the issuer allowlist; only needed to manage the broker from this machine",
    ),
});

export type BrokerConfig = z.infer<typeof BrokerConfig>;

export const CloudConfig = z.strictObject({
  url: z
    .string()
    .min(1)
    .max(2048)
    .describe(
      "The Beachside Cloud address that issued the session; the token is sent nowhere else",
    ),
  token: z
    .string()
    .min(1)
    .describe("The session from `beachside login`: the value, or a keychain:// or other reference"),
  org: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("The current org's id, set by `beachside org use`"),
  orgSlug: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("The current org's slug, set by `beachside login` and `beachside org use`"),
  reporting: z
    .boolean()
    .optional()
    .describe(
      'Legacy setting; use `"state": { "kind": "fs" }` or `--state-dir` to keep CLI state local',
    ),
  operations: z
    .boolean()
    .optional()
    .describe(
      "Report bounded sandbox operation summaries to Beachside Cloud when signed in (default: true)",
    ),
});

export type CloudConfig = z.infer<typeof CloudConfig>;

/** A self-hosted beachbar Worker that `beachside board` reaches with its admin key. */
export const BoardServerConfig = z.strictObject({
  url: z
    .string()
    .min(1)
    .max(2048)
    .describe("The Worker's origin; http is allowed only for localhost"),
  adminKey: z
    .string()
    .min(1)
    .describe(
      "The Worker's admin key: a value, env:NAME, or op://, bws://, pass:// or keychain:// reference",
    ),
});

export type BoardServerConfig = z.infer<typeof BoardServerConfig>;

/** A board on a self-hosted server, with the owner token `beachside board create` received. */
export const SavedBoardConfig = z.strictObject({
  server: z.string().min(1).describe("The name in board.servers that hosts it"),
  id: z.string().min(1).describe("The board's id"),
  url: z.string().min(1).max(2048).describe("The board's URL"),
  token: z
    .string()
    .min(1)
    .describe(
      "The owner token: a value, env:NAME, or op://, bws://, pass:// or keychain:// reference",
    ),
  agent: z.string().min(1).describe("The owner's name on the board"),
});

export type SavedBoardConfig = z.infer<typeof SavedBoardConfig>;

/** An agent token saved under a name with `beachside board join`, for `--board <name>`. */
export const JoinedBoardConfig = z.strictObject({
  url: z.string().min(1).max(2048).describe("The board's URL"),
  token: z
    .string()
    .min(1)
    .describe(
      "The agent token: a value, env:NAME, or op://, bws://, pass:// or keychain:// reference",
    ),
  board: z.string().min(1).describe("The board's name"),
  agent: z.string().min(1).describe("The agent's name on the board"),
});

export type JoinedBoardConfig = z.infer<typeof JoinedBoardConfig>;

export const BoardConfig = z.strictObject({
  default: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Where `beachside board` works: "cloud" for your signed-in org, or a name in board.servers',
    ),
  defaultBoard: z
    .string()
    .min(1)
    .optional()
    .describe("The board used when --board and BEACHBAR_BOARD name none"),
  tui: z
    .strictObject({
      theme: z
        .string()
        .min(1)
        .optional()
        .describe(
          "A built-in theme (terminal, tide, sand, mono, ...), a theme name or a JSON file",
        ),
    })
    .optional()
    .describe("`beachside board tui` preferences"),
  servers: z
    .record(BrokerName, BoardServerConfig)
    .optional()
    .describe("Self-hosted beachbar Workers, added with `beachside board server add`"),
  saved: z
    .record(z.string(), SavedBoardConfig)
    .optional()
    .describe("Boards on self-hosted Workers and their owner tokens; Cloud boards are never saved"),
  joined: z
    .record(z.string(), JoinedBoardConfig)
    .optional()
    .describe("Agent tokens saved with `beachside board join`, used with --board <name>"),
});

export type BoardConfig = z.infer<typeof BoardConfig>;

/** Where the published JSON Schema for beachside.json lives; editors read it from `$schema`. */
export const CONFIG_SCHEMA_URL = "https://beachside.run/schema/beachside.json";

export const CliConfig = z.strictObject({
  /** The JSON Schema an editor checks the file against; the CLI ignores it. */
  $schema: z.string().max(2048).optional().describe("JSON Schema for editors; the CLI ignores it"),
  default: z.string().min(1).optional().describe("The profile used when nothing else picks one"),
  profiles: z
    .record(z.string(), ProfileConfig)
    .optional()
    .describe("Named adapter setups: a provider or module, its config and credentials"),
  /** Personal local credential bindings for org profiles, written by `beachside init --for`. */
  profileCredentials: z
    .record(z.string(), z.record(z.string(), z.string()))
    .optional()
    .describe(
      "Personal local credential bindings for org profiles (written by `beachside init --for <org-profile>`)",
    ),
  state: z
    .union([
      z.strictObject({ kind: z.literal("fs"), dir: z.string().min(1).optional() }),
      z.strictObject({ kind: z.literal("cloud") }),
    ])
    .optional()
    .describe(
      "Where sandbox, snapshot and image records are kept; signed-in CLIs default to cloud unless kind is fs",
    ),
  limits: z
    .strictObject({ maxSandboxes: z.number().int().positive().nullable().optional() })
    .optional()
    .describe("maxSandboxes: how many sandboxes the CLI keeps at once"),
  images: z
    .strictObject({ autoBuild: z.boolean().optional() })
    .optional()
    .describe("autoBuild: build a missing --image on demand on E2B and Daytona"),
  /** Also load adapters from the working directory's node_modules (off: a checkout could plant one). */
  adapters: z
    .strictObject({ searchProject: z.boolean().optional() })
    .optional()
    .describe("searchProject: also load adapters from the project's node_modules"),
  /** Named, provider-neutral setups for `--setup <name>`. */
  setups: z
    .record(SetupName, SetupConfig)
    .optional()
    .describe("Named setup steps for --setup <name>"),
  /** Named environment variable sets and broker grants for `--env-set <name>`. */
  env: z
    .record(SetupName, EnvSetConfig)
    .optional()
    .describe("Named environment variable sets and broker grants"),
  brokers: z
    .record(BrokerName, BrokerConfig)
    .optional()
    .describe("Credential brokers that `create --grant` and `beachside broker` use"),
  defaultBroker: z
    .string()
    .min(1)
    .optional()
    .describe(
      'The broker used when --broker, BEACHSIDE_BROKER and BEACHSIDE_BROKER_URL pick none (a name in brokers, or "cloud" for your signed-in Beachside Cloud org)',
    ),
  board: BoardConfig.optional().describe(
    "Agent message boards: the default backend and board, tui settings, and self-hosted servers",
  ),
  cloud: CloudConfig.optional().describe(
    "The Beachside Cloud sign-in that `beachside login` writes and `beachside logout` removes",
  ),
  /** Also read setups from a checkout's `.beachside/setup.json` (off: a checkout could plant one). */
  projectSetups: z
    .boolean()
    .optional()
    .describe("Also read setups from a checkout's .beachside/setup.json"),
  /** Enable hosted tracing (`--trace`) by default for create and exec. */
  trace: z
    .boolean()
    .optional()
    .describe("Enable hosted tracing (--trace) by default for create and exec"),
});

export type CliConfig = z.infer<typeof CliConfig>;

/** The generated schema for `profiles`: a map whose values are profile schemas. */
const ProfilesJsonSchema = z.looseObject({ additionalProperties: z.looseObject({}) });

/** The JSON Schema for beachside.json, published at CONFIG_SCHEMA_URL. */
export function configJsonSchema(): z.core.JSONSchema.JSONSchema {
  const schema = z.toJSONSchema(CliConfig, { io: "input", unrepresentable: "any" });
  const profiles = ProfilesJsonSchema.safeParse(schema.properties?.profiles);

  // The provider-or-module refinement has no JSON Schema form of its own, so state it here.
  if (schema.properties && profiles.success)
    schema.properties.profiles = {
      ...profiles.data,
      additionalProperties: {
        ...profiles.data.additionalProperties,
        anyOf: [{ required: ["provider"] }, { required: ["module"] }],
      },
    };

  return {
    ...schema,
    $id: CONFIG_SCHEMA_URL,
    title: "beachside.json",
    description:
      "Configuration for the beachside CLI: https://beachside.run/docs/cli/configuration/",
  };
}

export type LoadedConfig = {
  path: string;
  /** Directory relative module paths and the default state folder resolve against. */
  dir: string;
  exists: boolean;
  value: CliConfig;
};

export function configHome(env: Env): string {
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "beachside");
}

export function cacheHome(env: Env): string {
  return join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache"), "beachside");
}

export function expandHome(path: string, env: Env): string {
  return path === "~" || path.startsWith("~/") ? join(env.HOME || homedir(), path.slice(1)) : path;
}

/** Read `beachside.json`; a missing default file is an empty configuration. */
export async function loadConfig(
  explicitPath: string | undefined,
  env: Env,
  /** `init` creates the file, so a chosen path that doesn't exist yet is an empty config too. */
  allowMissing = false,
): Promise<LoadedConfig> {
  const chosen = explicitPath ?? env.BEACHSIDE_CONFIG;
  const path = resolve(expandHome(chosen ?? join(configHome(env), "beachside.json"), env));
  let text: string;

  try {
    text = await readFile(path, "utf8");
  } catch (cause) {
    if (
      (!chosen || allowMissing) &&
      cause instanceof Error &&
      "code" in cause &&
      cause.code === "ENOENT"
    )
      return { path, dir: dirname(path), exists: false, value: {} };

    throw usage(`Cannot read config ${path}: ${cause instanceof Error ? cause.message : cause}`);
  }

  let json: z.infer<ReturnType<typeof z.json>>;

  try {
    json = z.json().parse(JSON.parse(text));
  } catch {
    throw usage(`Config ${path} is not valid JSON`);
  }

  const parsed = CliConfig.safeParse(json);

  if (!parsed.success)
    throw usage(
      `Config ${path} is invalid: ${z.prettifyError(parsed.error).replaceAll("\n", "; ")}`,
    );

  return { path, dir: dirname(path), exists: true, value: parsed.data };
}

/** A flag or env path is relative to the working directory; `state.dir` to the config file. */
export function stateDir(
  flag: string | undefined,
  config: LoadedConfig,
  env: Env,
  cwd: string,
): string {
  const given = flag ?? env.BEACHSIDE_STATE_DIR;

  if (given) return resolve(cwd, expandHome(given, env));
  const configured = config.value.state?.kind === "fs" ? config.value.state.dir : undefined;

  if (configured) return resolve(config.dir, expandHome(configured, env));

  return join(configHome(env), "state");
}

/** Whether adapters may come from the project's node_modules; opt-in, since they receive credentials. */
export function searchProjectAdapters(config: LoadedConfig, env: Env): boolean {
  const fromEnv = env.BEACHSIDE_PROJECT_ADAPTERS;

  if (fromEnv !== undefined && fromEnv !== "") return fromEnv === "1" || fromEnv === "true";

  return config.value.adapters?.searchProject ?? false;
}

/** Whether `.beachside/setup.json` in the working tree is read; BEACHSIDE_PROJECT_SETUPS wins. */
export function readProjectSetups(config: LoadedConfig, env: Env): boolean {
  const fromEnv = env.BEACHSIDE_PROJECT_SETUPS;

  if (fromEnv !== undefined && fromEnv !== "") return fromEnv === "1" || fromEnv === "true";

  return config.value.projectSetups ?? false;
}

export function maxSandboxes(config: LoadedConfig, env: Env): number | null {
  const fromEnv = env.BEACHSIDE_MAX_SANDBOXES;

  if (fromEnv !== undefined && fromEnv !== "") {
    const parsed = z.coerce.number().int().positive().safeParse(fromEnv);

    if (!parsed.success) throw usage("BEACHSIDE_MAX_SANDBOXES must be a positive integer");

    return parsed.data;
  }

  return config.value.limits?.maxSandboxes ?? null;
}

const EnvReference = z.string().regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/);

/** Whether a profile value is usable here: an `env:NAME` reference needs NAME to be set. */
export function valueAvailable(value: JsonValue, env: Env): boolean {
  const reference = EnvReference.safeParse(value);

  return !reference.success || Boolean(env[reference.data.slice(4)]);
}

type JsonValue = z.infer<ReturnType<typeof z.json>>;

/** Replace `env:NAME` strings with the variable's value; credentials never live in files. */
export function resolveEnvReferences(value: JsonValue, env: Env, where: string): JsonValue {
  const reference = EnvReference.safeParse(value);

  if (reference.success) {
    const name = reference.data.slice(4);
    const found = env[name];

    if (found === undefined || found === "")
      throw new CliError("USAGE", `${where} needs environment variable ${name}`);

    return found;
  }

  if (Array.isArray(value)) return value.map((item) => resolveEnvReferences(item, env, where));

  const record = z.record(z.string(), z.json()).safeParse(value);

  if (record.success)
    return Object.fromEntries(
      Object.entries(record.data).map(([key, item]) => [
        key,
        resolveEnvReferences(item, env, `${where}.${key}`),
      ]),
    );

  return value;
}
