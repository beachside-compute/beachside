import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Json } from "@beachside/adapter";
import { z } from "zod";
import { offlineCloudOrgTarget, resolveCloudOrgRequest } from "./cloud-auth";
import { callCloud } from "./cloud-http";
import {
  cacheHome,
  expandHome,
  type Env,
  type EnvSetConfig,
  type LoadedConfig,
  type ProfileConfig,
} from "./config";
import { CliError, usage } from "./output";
import type { Session } from "./session";
import { SetupName, type SetupConfig, type StepConfig } from "./setups";

/** Normal online org-config cache TTL: 5 minutes checked against `fetchedAt`. */
export const ORG_CONFIG_TTL_MS = 5 * 60_000;

export const MAX_ORG_CONFIG_BYTES = 64 * 1024;

export const OrgConfigKind = z.enum(["profile", "setup", "env"]);

export type OrgConfigKind = z.infer<typeof OrgConfigKind>;

export const OrgConfigName = SetupName;

const EnvVarName = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]{0,127}$/,
    "Use letters, digits and underscores, starting with a letter or underscore.",
  );

const GrantEnvVarName = z
  .string()
  .regex(
    /^[A-Z_][A-Z0-9_]{0,63}$/,
    "Use uppercase letters, digits and underscores, starting with a letter or underscore.",
  );

const IntegrationId = z
  .string()
  .trim()
  .regex(
    /^[a-z][a-z0-9-]{0,31}$/,
    "Use up to 32 lowercase letters, numbers and dashes, starting with a letter.",
  );

const envRefPattern = /^env:[A-Za-z_][A-Za-z0-9_]*$/;
const opRefPattern = /^op:\/\/[^/\s]+\/[^/\s]+(\/[^/\s]+){1,2}(\?\S*)?$/;
const bwsRefPattern = /^bws:\/\/[0-9a-fA-F-]{36}$/;
const passRefPattern = /^pass:\/\/(?!.*(^|\/)\.\.(\/|$))[\w@+.-]+(\/[\w@+.-]+)*$/;

export function isPortableSecretRef(value: string): boolean {
  return (
    envRefPattern.test(value) ||
    opRefPattern.test(value) ||
    bwsRefPattern.test(value) ||
    passRefPattern.test(value)
  );
}

export function isKeychainRef(value: string): boolean {
  return value.toLowerCase().startsWith("keychain://");
}

function hasNoKeychainRef(value: Json): boolean {
  const str = z.string().safeParse(value);

  if (str.success) return !isKeychainRef(str.data);

  if (Array.isArray(value)) return value.every(hasNoKeychainRef);

  const obj = z.record(z.string(), z.json()).safeParse(value);

  if (obj.success) return Object.values(obj.data).every(hasNoKeychainRef);

  return true;
}

export const OrgSecretRef = z
  .string()
  .min(1)
  .max(512)
  .superRefine((value, ctx) => {
    if (isKeychainRef(value)) {
      ctx.addIssue({
        code: "custom",
        message:
          "keychain:// references are machine-local and cannot be stored in org config. Use env:NAME, op://, bws://, or pass:// instead.",
      });

      return;
    }

    if (!isPortableSecretRef(value))
      ctx.addIssue({
        code: "custom",
        message:
          "Org config refuses literal credentials. Use an env:NAME, op://, bws://, or pass:// reference.",
      });
  });

const npmModulePattern = /^(?:@[a-z0-9][a-z0-9-._]*\/)?[a-z0-9][a-z0-9-._]*(?:\/[A-Za-z0-9._-]+)*$/;

export const OrgModuleSpecifier = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      npmModulePattern.test(value) &&
      !value.split("/").some((segment) => segment === "." || segment === ".."),
    "Use an npm package name (relative, absolute, and file paths are not allowed in org profiles).",
  );

const Duration = z
  .string()
  .trim()
  .max(32)
  .regex(/^\d+(?:s|m|h|d)?$/, "Use a positive duration like 90s, 30m, 2h or 7d.")
  .refine((value) => {
    const amount = Number.parseInt(value, 10);

    return Number.isSafeInteger(amount) && amount > 0;
  }, "Use a positive duration like 90s, 30m, 2h or 7d.");

const withinByteLimit = (value: Json) =>
  new TextEncoder().encode(JSON.stringify(value)).length <= MAX_ORG_CONFIG_BYTES;

const byteLimitMessage = "Config document exceeds the 64 KiB limit.";

const orgProfileFields = {
  provider: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/)
    .optional(),
  module: OrgModuleSpecifier.optional(),
  export: z.string().min(1).max(128).optional(),
  config: z
    .record(z.string().min(1).max(128), z.json())
    .refine((value) => Object.keys(value).length <= 128)
    .refine(hasNoKeychainRef, "keychain:// references cannot be stored in org config.")
    .optional(),
  credentials: z
    .record(z.string().min(1).max(128), OrgSecretRef)
    .refine((value) => Object.keys(value).length <= 32)
    .optional(),
  setup: z.array(OrgConfigName).max(32).optional(),
  envSets: z.array(OrgConfigName).max(32).optional(),
  trace: z.boolean().optional(),
};

export const OrgProfileSchema = z
  .strictObject(orgProfileFields)
  .refine((profile) => Boolean(profile.provider || profile.module), {
    message: "A profile needs a provider or a module.",
  })
  .refine(withinByteLimit, byteLimitMessage);

export type OrgProfile = z.infer<typeof OrgProfileSchema>;

/** Tolerant reader for org profiles fetched from Cloud; ignores unknown fields added in the future. */
export const OrgProfileReadSchema = z
  .object(orgProfileFields)
  .refine((profile) => Boolean(profile.provider || profile.module), {
    message: "A profile needs a provider or a module.",
  });

const localScriptPrefix = /^(\.\.?\/|~\/)/;

const OrgSetupEnvValue = z
  .string()
  .max(4096)
  .refine(
    (value) => !isKeychainRef(value),
    "keychain:// references are machine-local and cannot be stored in org config.",
  );

const OrgSetupEnvMap = z
  .record(EnvVarName, OrgSetupEnvValue)
  .refine((value) => Object.keys(value).length <= 128);

const OrgStringStep = z
  .string()
  .min(1)
  .max(16_384)
  .refine(
    (step) => !localScriptPrefix.test(step),
    "Org setups cannot reference local script files (./, ../, ~/); use an inline command or script.",
  );

const OrgArgvStep = z.array(z.string().max(4096)).min(1).max(128);

const orgStepObjectFields = {
  run: z.union([z.string().min(1).max(16_384), OrgArgvStep]).optional(),
  script: z.string().min(1).max(32_768).optional(),
  name: z.string().min(1).max(200).optional(),
  cwd: z.string().min(1).max(512).optional(),
  env: OrgSetupEnvMap.optional(),
  timeout: Duration.optional(),
  user: z.literal("root").optional(),
  cache: z.boolean().optional(),
};

const hasRunOrScript = (step: { run?: unknown; script?: unknown }) =>
  (step.run !== undefined) !== (step.script !== undefined);

const OrgStepObject = z
  .strictObject(orgStepObjectFields)
  .refine(hasRunOrScript, "A step needs exactly one of run or script.");

const OrgLeafStep = z.union([OrgStringStep, OrgArgvStep, OrgStepObject]);

const OrgParallelStep = z.strictObject({
  parallel: z.array(OrgLeafStep).min(2).max(32),
  name: z.string().min(1).max(200).optional(),
  cache: z.boolean().optional(),
});

const OrgStep = z.union([OrgLeafStep, OrgParallelStep]);

const OrgStepObjectRead = z
  .object(orgStepObjectFields)
  .refine(hasRunOrScript, "A step needs exactly one of run or script.");

const OrgLeafStepRead = z.union([OrgStringStep, OrgArgvStep, OrgStepObjectRead]);

const OrgParallelStepRead = z.object({
  parallel: z.array(OrgLeafStepRead).min(2).max(32),
  name: z.string().min(1).max(200).optional(),
  cache: z.boolean().optional(),
});

const OrgStepRead = z.union([OrgLeafStepRead, OrgParallelStepRead]);

export const OrgCacheFile = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !path.startsWith("~/") &&
      path !== "~" &&
      !path.includes("\\") &&
      !path.split("/").some((segment) => segment === ".."),
    "Cache files must be relative paths inside the repository (no leading /, ~/, or .. traversal).",
  );

const orgCacheObjectFields = {
  maxAge: Duration.optional(),
  files: z.array(OrgCacheFile).max(64).optional(),
  secrets: z.literal("allow").optional(),
};

const OrgCacheConfig = z.union([z.boolean(), z.strictObject(orgCacheObjectFields)]);

const OrgCacheConfigRead = z.union([z.boolean(), z.object(orgCacheObjectFields)]);

export const OrgSetupSchema = z
  .strictObject({
    extends: z.array(OrgConfigName).max(32).optional(),
    setup: z.array(OrgStep).max(128).optional(),
    startup: z.array(OrgStep).max(128).optional(),
    network: z.string().min(1).max(128).optional(),
    env: OrgSetupEnvMap.optional(),
    cache: OrgCacheConfig.optional(),
  })
  .refine(withinByteLimit, byteLimitMessage);

export type OrgSetup = z.infer<typeof OrgSetupSchema>;

/** Tolerant reader for org setups fetched from Cloud; strips unknown fields so `toStep` succeeds. */
export const OrgSetupReadSchema = z.object({
  extends: z.array(OrgConfigName).max(32).optional(),
  setup: z.array(OrgStepRead).max(128).optional(),
  startup: z.array(OrgStepRead).max(128).optional(),
  network: z.string().min(1).max(128).optional(),
  env: OrgSetupEnvMap.optional(),
  cache: OrgCacheConfigRead.optional(),
});

const orgPlainEnvValueFields = {
  kind: z.literal("plain"),
  value: z.string().max(8192),
};

const orgRefEnvValueFields = {
  kind: z.literal("ref"),
  ref: OrgSecretRef,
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
};

export const OrgEnvValueSchema = z.discriminatedUnion("kind", [
  z.strictObject(orgPlainEnvValueFields),
  z.strictObject(orgRefEnvValueFields),
]);

const OrgEnvValueReadSchema = z.discriminatedUnion("kind", [
  z.object(orgPlainEnvValueFields),
  z.object(orgRefEnvValueFields),
]);

const orgEnvGrantFields = {
  integration: IntegrationId,
  baseUrlEnv: GrantEnvVarName.optional(),
  apiKeyEnv: GrantEnvVarName.optional(),
};

const hasMatchingGrantEnvVars = (grant: { baseUrlEnv?: string; apiKeyEnv?: string }) =>
  (grant.baseUrlEnv === undefined) === (grant.apiKeyEnv === undefined);

const hasDistinctGrantEnvVars = (grant: { baseUrlEnv?: string; apiKeyEnv?: string }) =>
  grant.baseUrlEnv === undefined || grant.baseUrlEnv !== grant.apiKeyEnv;

export const OrgEnvGrantSchema = z
  .strictObject(orgEnvGrantFields)
  .refine(hasMatchingGrantEnvVars, "Specify both baseUrlEnv and apiKeyEnv, or neither.")
  .refine(hasDistinctGrantEnvVars, "baseUrlEnv and apiKeyEnv must be different variable names.");

const OrgEnvGrantReadSchema = z
  .object(orgEnvGrantFields)
  .refine(hasMatchingGrantEnvVars, "Specify both baseUrlEnv and apiKeyEnv, or neither.")
  .refine(hasDistinctGrantEnvVars, "baseUrlEnv and apiKeyEnv must be different variable names.");

export const OrgEnvSetSchema = z
  .strictObject({
    description: z.string().max(500).optional(),
    values: z.record(EnvVarName, OrgEnvValueSchema).refine((v) => Object.keys(v).length <= 200),
    grants: z
      .array(OrgEnvGrantSchema)
      .max(32)
      .refine(
        (grants) => new Set(grants.map((grant) => grant.integration)).size === grants.length,
        "List each broker integration at most once.",
      )
      .optional(),
  })
  .refine(withinByteLimit, byteLimitMessage);

export type OrgEnvSet = z.infer<typeof OrgEnvSetSchema>;

/** Tolerant reader for org env sets fetched from Cloud; ignores unknown future fields. */
export const OrgEnvSetReadSchema = z.object({
  description: z.string().max(500).optional(),
  values: z.record(EnvVarName, OrgEnvValueReadSchema).refine((v) => Object.keys(v).length <= 200),
  grants: z
    .array(OrgEnvGrantReadSchema)
    .max(32)
    .refine(
      (grants) => new Set(grants.map((grant) => grant.integration)).size === grants.length,
      "List each broker integration at most once.",
    )
    .optional(),
});

const orgSettingsFields = {
  defaultProfile: OrgConfigName.nullable().optional(),
  maxSandboxes: z.number().int().min(1).max(100_000).nullable().optional(),
  trace: z.boolean().nullable().optional(),
};

export const OrgSettingsSchema = z
  .strictObject(orgSettingsFields)
  .refine(withinByteLimit, byteLimitMessage);

export type OrgSettings = z.infer<typeof OrgSettingsSchema>;

/** Tolerant reader for org settings fetched from Cloud; ignores unknown future fields. */
export const OrgSettingsReadSchema = z.object(orgSettingsFields);

const Actor = z.object({ id: z.string(), name: z.string() });

function entrySchema<T extends z.ZodType>(body: T) {
  return z.object({
    version: z.number().int().positive(),
    body,
    note: z.string().nullable(),
    createdBy: Actor,
    createdAt: z.string(),
  });
}

export const OrgProfileEntry = entrySchema(OrgProfileReadSchema);
export const OrgSetupEntry = entrySchema(OrgSetupReadSchema);
export const OrgEnvEntry = entrySchema(OrgEnvSetReadSchema);

export type OrgProfileEntry = z.infer<typeof OrgProfileEntry>;

export type OrgSetupEntry = z.infer<typeof OrgSetupEntry>;

export type OrgEnvEntry = z.infer<typeof OrgEnvEntry>;

export const OrgSettingsView = z.object({
  version: z.number().int().nonnegative(),
  body: OrgSettingsReadSchema,
  note: z.string().nullable(),
  createdBy: Actor.nullable(),
  createdAt: z.string().nullable(),
});

export const OrgConfigBundle = z.object({
  orgId: z.string(),
  profiles: z.record(z.string(), OrgProfileEntry),
  setups: z.record(z.string(), OrgSetupEntry),
  env: z.record(z.string(), OrgEnvEntry),
  settings: OrgSettingsView,
});

export type OrgConfigBundle = z.infer<typeof OrgConfigBundle>;

const CachedOrgConfig = z.object({
  url: z.string(),
  orgId: z.string(),
  fetchedAt: z.iso.datetime({ offset: true }),
  pulledAt: z.iso.datetime({ offset: true }).optional(),
  bundle: OrgConfigBundle,
});

export type CachedOrgConfig = z.infer<typeof CachedOrgConfig>;

export type OrgConfigState =
  | { status: "none" }
  | {
      status: "loaded";
      bundle: OrgConfigBundle;
      source: "remote" | "cache" | "offline";
      orgId: string;
      url: string;
      fetchedAt: string;
      pulledAt?: string;
    }
  | {
      status: "unavailable";
      reason: string;
      orgId?: string;
      url?: string;
    };

/** Folder holding read-only org config cache files: `~/.cache/beachside/org-config`. */
export function orgConfigCacheDir(env: Env): string {
  return join(cacheHome(env), "org-config");
}

/** Path to one org's read-only cached config: `~/.cache/beachside/org-config/<orgId>.json`. */
export function orgConfigCachePath(env: Env, orgId: string): string {
  const safeId = orgId.replace(/[^A-Za-z0-9_-]/g, "_");

  return join(orgConfigCacheDir(env), `${safeId}.json`);
}

export async function clearOrgConfigCache(env: Env): Promise<void> {
  await rm(orgConfigCacheDir(env), { recursive: true, force: true }).catch(() => undefined);
}

export async function readOrgConfigCache(env: Env, orgId: string): Promise<CachedOrgConfig | null> {
  try {
    const raw = await readFile(orgConfigCachePath(env, orgId), "utf8");
    const parsed = CachedOrgConfig.safeParse(JSON.parse(raw));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function writeOrgConfigCache(
  env: Env,
  entry: CachedOrgConfig,
): Promise<string | null> {
  const dir = orgConfigCacheDir(env);
  const path = orgConfigCachePath(env, entry.orgId);

  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;

    await writeFile(temp, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);

    return path;
  } catch {
    return null;
  }
}

const ErrorEnvelope = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
  }),
  currentVersion: z.number().int().nonnegative().optional(),
});

const RawBundleShell = z.object({
  orgId: z.string().min(1),
  profiles: z.record(z.string(), z.unknown()).optional(),
  setups: z.record(z.string(), z.unknown()).optional(),
  env: z.record(z.string(), z.unknown()).optional(),
  settings: z.unknown().optional(),
});

/**
 * Parse an org config bundle entry-by-entry so an incompatible entry added by a newer server
 * only skips that entry rather than breaking older CLIs across the whole bundle, while extra
 * unknown fields on known entries are tolerated via the read schemas.
 */
function parseBundleLenient(shell: z.infer<typeof RawBundleShell>): OrgConfigBundle {
  const profiles: OrgConfigBundle["profiles"] = {};

  for (const [name, entry] of Object.entries(shell.profiles ?? {})) {
    const parsed = OrgProfileEntry.safeParse(entry);

    if (parsed.success) profiles[name] = parsed.data;
  }

  const setups: OrgConfigBundle["setups"] = {};

  for (const [name, entry] of Object.entries(shell.setups ?? {})) {
    const parsed = OrgSetupEntry.safeParse(entry);

    if (parsed.success) setups[name] = parsed.data;
  }

  const env: OrgConfigBundle["env"] = {};

  for (const [name, entry] of Object.entries(shell.env ?? {})) {
    const parsed = OrgEnvEntry.safeParse(entry);

    if (parsed.success) env[name] = parsed.data;
  }

  const settingsParsed = OrgSettingsView.safeParse(shell.settings);

  const settings: OrgConfigBundle["settings"] = settingsParsed.success
    ? settingsParsed.data
    : {
        version: 0,
        body: { defaultProfile: null, maxSandboxes: null },
        note: null,
        createdBy: null,
        createdAt: null,
      };

  return { orgId: shell.orgId, profiles, setups, env, settings };
}

/** Parse a raw HTTP org-config bundle response tolerantly, returning `null` if the envelope is invalid. */
export function parseOrgConfigBundle(raw: Json): OrgConfigBundle | null {
  const shell = RawBundleShell.safeParse(raw);

  return shell.success ? parseBundleLenient(shell.data) : null;
}

/** Read the on-disk org config cache without hitting the network, for local-profile shadow hints. */
export async function readCachedOrgConfigState(session: Session): Promise<OrgConfigState> {
  const target = await offlineCloudOrgTarget(session);

  if (!target) return { status: "none" };
  const cached = await readOrgConfigCache(session.ctx.env, target.orgId);

  if (!cached || cached.url !== target.url) return { status: "none" };

  return {
    status: "loaded",
    bundle: cached.bundle,
    source: "cache",
    orgId: target.orgId,
    url: target.url,
    fetchedAt: cached.fetchedAt,
    pulledAt: cached.pulledAt,
  };
}

async function fetchRemoteBundle(
  session: Session,
  url: string,
  orgId: string,
  token: string,
): Promise<OrgConfigBundle> {
  const response = await callCloud(session, url, `/api/orgs/${encodeURIComponent(orgId)}/config`, {
    token,
    timeoutMs: 15_000,
  });

  if (response.status === 401)
    throw new CliError(
      "UNAUTHENTICATED",
      "Your Beachside Cloud session has expired or was signed out",
      "run `beachside login`",
    );

  if (response.status === 403) {
    const body = ErrorEnvelope.safeParse(await response.json().catch(() => undefined));

    throw new CliError(
      "FORBIDDEN",
      body.data?.error.message ?? "Beachside Cloud refused org config access",
    );
  }

  if (response.status === 404)
    throw new CliError(
      "NOT_FOUND",
      "Your active Beachside Cloud org was not found or you are no longer a member",
      "pick an org with `beachside org ls` and `beachside org use <slug>`",
    );

  if (!response.ok) {
    const body = ErrorEnvelope.safeParse(await response.json().catch(() => undefined));

    throw new CliError(
      response.status >= 500 ? "UNAVAILABLE" : "INTERNAL",
      body.data?.error.message ?? `Beachside Cloud answered ${response.status} reading org config`,
    );
  }

  const shell = RawBundleShell.safeParse(await response.json().catch(() => undefined));

  if (!shell.success)
    throw new CliError("INTERNAL", "Beachside Cloud returned an invalid org config response");

  return parseBundleLenient(shell.data);
}

/**
 * Load org config once per invocation:
 * - Signed out -> `{ status: "none" }`.
 * - `--offline` -> reads `pulledAt` snapshot regardless of age, never hits the network.
 * - Online -> uses `fetchedAt` cache when younger than 5 minutes, else fetches and caches.
 *   Network/server errors return `{ status: "unavailable", reason }` so purely local commands run.
 */
export async function loadOrgConfig(session: Session): Promise<OrgConfigState> {
  const { env, flags } = session.ctx;

  if (flags.offline) {
    const target = await offlineCloudOrgTarget(session);

    if (!target) return { status: "none" };
    const cached = await readOrgConfigCache(env, target.orgId);

    if (cached && cached.url === target.url && cached.pulledAt) {
      return {
        status: "loaded",
        bundle: cached.bundle,
        source: "offline",
        orgId: target.orgId,
        url: target.url,
        fetchedAt: cached.fetchedAt,
        pulledAt: cached.pulledAt,
      };
    }

    return {
      status: "unavailable",
      orgId: target.orgId,
      url: target.url,
      reason:
        "No pulled org config snapshot is cached for --offline; run `beachside config pull` while online first",
    };
  }

  let req: Awaited<ReturnType<typeof resolveCloudOrgRequest>>;

  try {
    req = await resolveCloudOrgRequest(session, { explicit: false });
  } catch (cause) {
    return {
      status: "unavailable",
      reason: cause instanceof Error ? cause.message : String(cause),
    };
  }

  if (!req) return { status: "none" };

  const cached = await readOrgConfigCache(env, req.orgId);

  if (cached && cached.url === req.url) {
    const age = Date.now() - Date.parse(cached.fetchedAt);

    if (Number.isFinite(age) && age >= 0 && age < ORG_CONFIG_TTL_MS) {
      return {
        status: "loaded",
        bundle: cached.bundle,
        source: "cache",
        orgId: req.orgId,
        url: req.url,
        fetchedAt: cached.fetchedAt,
        pulledAt: cached.pulledAt,
      };
    }
  }

  try {
    const bundle = await fetchRemoteBundle(session, req.url, req.orgId, req.token);
    const now = new Date().toISOString();

    // Preserve any existing `pulledAt` timestamp so `--offline` keeps working with the fresher bundle.
    const existingPulledAt = cached?.url === req.url ? cached.pulledAt : undefined;

    const cacheEntry: CachedOrgConfig = {
      url: req.url,
      orgId: req.orgId,
      fetchedAt: now,
      bundle,
    };

    if (existingPulledAt) cacheEntry.pulledAt = existingPulledAt;
    await writeOrgConfigCache(env, cacheEntry);

    const loadedState: OrgConfigState = {
      status: "loaded",
      bundle,
      source: "remote",
      orgId: req.orgId,
      url: req.url,
      fetchedAt: now,
    };

    if (existingPulledAt) loadedState.pulledAt = existingPulledAt;

    return loadedState;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const hasPull = Boolean(cached && cached.url === req.url && cached.pulledAt);

    return {
      status: "unavailable",
      orgId: req.orgId,
      url: req.url,
      reason: hasPull
        ? `${message} (cached snapshot expired; pass --offline to use your last \`beachside config pull\`)`
        : `${message} (run \`beachside config pull\` while online to enable --offline)`,
    };
  }
}

/** Explicit network pull: writes both `fetchedAt` and `pulledAt` into the read-only offline cache. */
export async function pullOrgConfig(
  session: Session,
): Promise<{ bundle: OrgConfigBundle; path: string | null; pulledAt: string; orgId: string }> {
  if (session.ctx.flags.offline) throw usage("Cannot run `beachside config pull` with --offline");

  const req = await resolveCloudOrgRequest(session, { explicit: true });

  if (!req) throw new CliError("UNAUTHENTICATED", "Not signed in to Beachside Cloud");
  const bundle = await fetchRemoteBundle(session, req.url, req.orgId, req.token);
  const now = new Date().toISOString();

  const path = await writeOrgConfigCache(session.ctx.env, {
    url: req.url,
    orgId: req.orgId,
    fetchedAt: now,
    pulledAt: now,
    bundle,
  });

  return { bundle, path, pulledAt: now, orgId: req.orgId };
}

/** Fetch current remote bundle explicitly (for `config push` diffing and version checks). */
export async function fetchOrgConfigRemote(
  session: Session,
): Promise<{ bundle: OrgConfigBundle; url: string; orgId: string; token: string }> {
  if (session.ctx.flags.offline) throw usage("Cannot run `beachside config push` with --offline");

  const req = await resolveCloudOrgRequest(session, { explicit: true });

  if (!req) throw new CliError("UNAUTHENTICATED", "Not signed in to Beachside Cloud");
  const bundle = await fetchRemoteBundle(session, req.url, req.orgId, req.token);

  return { bundle, ...req };
}

const PutResponse = z.object({ version: z.number().int().positive() });

export type OrgConfigDocumentBody = OrgProfile | OrgSetup | OrgEnvSet | OrgSettings;

type PutConfigBody = { body: OrgConfigDocumentBody; note?: string };

/** Upload one org config document (`profile | setup | env | settings`) with `If-Match` CAS. */
export async function putOrgConfigDocument(
  session: Session,
  auth: { url: string; orgId: string; token: string },
  target: { kind: OrgConfigKind; name: string } | { kind: "settings" },
  body: OrgConfigDocumentBody,
  ifMatch: number,
  note?: string,
): Promise<{ version: number }> {
  const path =
    target.kind === "settings"
      ? `/api/orgs/${encodeURIComponent(auth.orgId)}/config/settings`
      : `/api/orgs/${encodeURIComponent(auth.orgId)}/config/${target.kind}/${encodeURIComponent(target.name)}`;

  const payloadBody: PutConfigBody = { body };

  if (note) payloadBody.note = note;

  const response = await callCloud(session, auth.url, path, {
    method: "PUT",
    token: auth.token,
    headers: { "if-match": String(ifMatch) },
    body: payloadBody,
    timeoutMs: 15_000,
  });

  const payload = await response.json().catch(() => undefined);

  if (response.status === 409) {
    const parsed = ErrorEnvelope.safeParse(payload);
    const current = parsed.data?.currentVersion;

    throw new CliError(
      "CONFLICT",
      parsed.data?.error.message ??
        `Org config changed concurrently${current !== undefined ? ` (current version is ${current})` : ""}`,
      "re-run `beachside config push` to retry against the latest version",
    );
  }

  if (response.status === 401)
    throw new CliError(
      "UNAUTHENTICATED",
      "Your Beachside Cloud session has expired or was signed out",
      "run `beachside login`",
    );

  if (response.status === 403) {
    const parsed = ErrorEnvelope.safeParse(payload);

    throw new CliError(
      "FORBIDDEN",
      parsed.data?.error.message ?? "Your role in this org does not allow updating org config",
    );
  }

  if (!response.ok) {
    const parsed = ErrorEnvelope.safeParse(payload);

    throw new CliError(
      response.status >= 500 ? "UNAVAILABLE" : "USAGE",
      parsed.data?.error.message ?? `Beachside Cloud answered ${response.status} saving org config`,
    );
  }

  const saved = PutResponse.safeParse(payload);

  if (!saved.success)
    throw new CliError("INTERNAL", "Beachside Cloud returned an invalid save response");

  return saved.data;
}

/** Check a local profile for org portability before pushing. */
export function prepareProfileForPush(name: string, profile: ProfileConfig): OrgProfile {
  const nameCheck = OrgConfigName.safeParse(name);

  if (!nameCheck.success)
    throw usage(
      `Profile name ${name} cannot be pushed to org config`,
      "org config names use 1-63 lowercase letters, digits, '.', '_' and '-'",
    );

  for (const [key, value] of Object.entries(profile.credentials ?? {})) {
    if (isKeychainRef(value))
      throw usage(
        `Profile ${name} has machine-local keychain:// reference for credentials.${key}`,
        `omit credentials from the org profile and bind locally with \`beachside init --for ${name}\``,
      );

    if (!isPortableSecretRef(value))
      throw usage(
        `Profile ${name} has a literal credential for credentials.${key}; org profiles refuse literal secrets`,
        `replace it with env:NAME, op://, bws://, or omit credentials and bind locally with \`beachside init --for ${name}\``,
      );
  }

  const parsed = OrgProfileSchema.safeParse(profile);

  if (!parsed.success)
    throw usage(
      `Profile ${name} is not portable for org config: ${z.prettifyError(parsed.error).replaceAll("\n", "; ")}`,
    );

  return parsed.data;
}

type StepTransformResult = { step: Json; inlined: string[]; refusedFiles: string[] };

const FileStepObject = z.looseObject({ file: z.string(), name: z.string().optional() });
const ParallelStepObject = z.looseObject({ parallel: z.array(z.json()) });

async function transformLeafStep(
  step: Json,
  baseDir: string,
  env: Env,
  inlineFiles: boolean,
): Promise<StepTransformResult> {
  const text = z.string().safeParse(step);

  if (text.success) {
    if (!localScriptPrefix.test(text.data)) return { step, inlined: [], refusedFiles: [] };

    if (!inlineFiles) return { step, inlined: [], refusedFiles: [text.data] };
    const full = resolve(baseDir, expandHome(text.data, env));

    const script = await readFile(full, "utf8").catch((cause) => {
      throw usage(
        `Cannot read script ${text.data} (${full}): ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    });

    return { step: { script, name: basename(full) }, inlined: [text.data], refusedFiles: [] };
  }

  if (Array.isArray(step)) return { step, inlined: [], refusedFiles: [] };

  const fileObj = FileStepObject.safeParse(step);

  if (fileObj.success) {
    if (!inlineFiles) return { step, inlined: [], refusedFiles: [fileObj.data.file] };
    const full = resolve(baseDir, expandHome(fileObj.data.file, env));

    const script = await readFile(full, "utf8").catch((cause) => {
      throw usage(
        `Cannot read script ${fileObj.data.file} (${full}): ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    });

    const record = z.record(z.string(), z.json()).parse(step);
    const { file: _removed, ...rest } = record;

    return {
      step: { ...rest, script, name: fileObj.data.name ?? basename(full) },
      inlined: [fileObj.data.file],
      refusedFiles: [],
    };
  }

  return { step, inlined: [], refusedFiles: [] };
}

async function transformSteps(
  steps: readonly StepConfig[] | undefined,
  baseDir: string,
  env: Env,
  inlineFiles: boolean,
): Promise<{ steps: Json[] | undefined; inlined: string[]; refusedFiles: string[] }> {
  if (!steps) return { steps: undefined, inlined: [], refusedFiles: [] };
  const out: Json[] = [];
  const inlined: string[] = [];
  const refusedFiles: string[] = [];

  for (const step of steps) {
    const rawStep = z.json().parse(step);
    const parallel = ParallelStepObject.safeParse(rawStep);

    if (parallel.success) {
      const children: Json[] = [];

      for (const child of parallel.data.parallel) {
        const res = await transformLeafStep(child, baseDir, env, inlineFiles);

        children.push(res.step);
        inlined.push(...res.inlined);
        refusedFiles.push(...res.refusedFiles);
      }

      const record = z.record(z.string(), z.json()).parse(rawStep);

      out.push({ ...record, parallel: children });
    } else {
      const res = await transformLeafStep(rawStep, baseDir, env, inlineFiles);

      out.push(res.step);
      inlined.push(...res.inlined);
      refusedFiles.push(...res.refusedFiles);
    }
  }

  return { steps: out, inlined, refusedFiles };
}

/** Validate a local setup for org portability, optionally inlining `file:` / relative script steps. */
export async function prepareSetupForPush(
  name: string,
  setup: SetupConfig,
  baseDir: string,
  env: Env,
  inlineFiles: boolean,
): Promise<{ body: OrgSetup; inlined: string[] }> {
  const setupPhase = await transformSteps(setup.setup, baseDir, env, inlineFiles);
  const startupPhase = await transformSteps(setup.startup, baseDir, env, inlineFiles);
  const refused = [...setupPhase.refusedFiles, ...startupPhase.refusedFiles];

  if (refused.length)
    throw usage(
      `Setup ${name} references local script file(s): ${refused.join(", ")}`,
      "pass --inline-files to inline them into `script:` steps before pushing",
    );

  const candidate = {
    ...setup,
    ...(setupPhase.steps !== undefined && { setup: setupPhase.steps }),
    ...(startupPhase.steps !== undefined && { startup: startupPhase.steps }),
  };

  const parsed = OrgSetupSchema.safeParse(candidate);

  if (!parsed.success)
    throw usage(
      `Setup ${name} is not portable for org config: ${z.prettifyError(parsed.error).replaceAll("\n", "; ")}`,
    );

  return { body: parsed.data, inlined: [...setupPhase.inlined, ...startupPhase.inlined] };
}

/** Validate a local env set for org portability before pushing. */
export function prepareEnvSetForPush(name: string, envSet: EnvSetConfig): OrgEnvSet {
  const parsed = OrgEnvSetSchema.safeParse(envSet);

  if (!parsed.success)
    throw usage(
      `Env set ${name} is not portable for org config: ${z.prettifyError(parsed.error).replaceAll("\n", "; ")}`,
    );

  return parsed.data;
}

export type LayeredEnvEntry = {
  name: string;
  envSet: EnvSetConfig;
  source: "org" | "local";
  version?: number;
  shadowsOrg?: number;
};

/** Layer org env sets with local `beachside.json` env sets (local wins on name collision). */
export function layeredEnvCatalog(
  loaded: LoadedConfig,
  orgConfig: OrgConfigState,
): Map<string, LayeredEnvEntry> {
  const entries = new Map<string, LayeredEnvEntry>();

  if (orgConfig.status === "loaded") {
    for (const [name, entry] of Object.entries(orgConfig.bundle.env))
      entries.set(name, { name, envSet: entry.body, source: "org", version: entry.version });
  }

  for (const [name, envSet] of Object.entries(loaded.value.env ?? {})) {
    const existing = entries.get(name);
    const entry: LayeredEnvEntry = { name, envSet, source: "local" };

    if (existing?.source === "org" && existing.version !== undefined)
      entry.shadowsOrg = existing.version;
    entries.set(name, entry);
  }

  return entries;
}
