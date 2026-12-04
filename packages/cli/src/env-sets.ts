import type { GrantRequest } from "./broker";
import { resolveEnvReferences } from "./config";
import { isKeychainRef, layeredEnvCatalog } from "./org-config";
import { CliError, registerSecret, usage } from "./output";
import type { Session } from "./session";
import type { SandboxConfigRecord } from "./store";

export type ResolvedEnvSets = {
  /** Only `plain` values (safe to pass into a clean scratch cache build). */
  plainEnv: Record<string, string>;
  /** Only resolved `ref` values (deferred during clean scratch cache builds unless cache.secrets = "allow"). */
  secretEnv: Record<string, string>;
  /** Combined `plain` + `ref` values in full env-set order (later wins). */
  allEnv: Record<string, string>;
  /** Combined broker grants from profile envSets, `--env-set` flags, and `--grant` flags. */
  grant: GrantRequest | null;
  /** Pinned env-set versions for `SandboxRecord.config.envSets`. */
  pins: NonNullable<SandboxConfigRecord["envSets"]>;
};

const defaultGrantTtlSeconds = 3_600;

type GrantOrigin = {
  baseURLEnv?: string;
  apiKeyEnv?: string;
  from: string;
};

/**
 * Resolve attached env sets (profile `envSets` then `--env-set` flags, in order) and merge their
 * broker `grants` with any explicit `--grant` flags into one combined `GrantRequest`.
 */
export async function resolveEnvSets(
  session: Session,
  profileEnvSets: readonly string[],
  flagEnvSets: readonly string[],
  cliGrant: GrantRequest | null,
): Promise<ResolvedEnvSets> {
  const names = [...profileEnvSets, ...flagEnvSets];
  const plainEnv: Record<string, string> = {};
  const secretEnv: Record<string, string> = {};
  const allEnv: Record<string, string> = {};
  const pins: NonNullable<SandboxConfigRecord["envSets"]> = [];

  if (!names.length) return { plainEnv, secretEnv, allEnv, grant: cliGrant, pins };

  const loaded = await session.config();
  const org = await session.orgConfig();
  const catalog = layeredEnvCatalog(loaded, org);
  const { env } = session.ctx;

  const seenPins = new Set<string>();

  const values = new Map<
    string,
    | { kind: "plain"; value: string; from: string; source: "org" | "local" }
    | { kind: "ref"; ref: string; from: string; source: "org" | "local" }
  >();

  const grantsByIntegration = new Map<string, GrantOrigin>();

  const addGrant = (
    integration: string,
    baseURLEnv: string | undefined,
    apiKeyEnv: string | undefined,
    from: string,
  ) => {
    const existing = grantsByIntegration.get(integration);

    if (!existing) {
      grantsByIntegration.set(integration, {
        ...(baseURLEnv !== undefined && { baseURLEnv }),
        ...(apiKeyEnv !== undefined && { apiKeyEnv }),
        from,
      });

      return;
    }

    if (existing.baseURLEnv !== baseURLEnv || existing.apiKeyEnv !== apiKeyEnv) {
      const describe = (entry: { baseURLEnv?: string; apiKeyEnv?: string }) =>
        entry.baseURLEnv && entry.apiKeyEnv
          ? `${entry.baseURLEnv},${entry.apiKeyEnv}`
          : "default variables";

      throw usage(
        `Conflicting variable names for broker grant ${integration}: ${existing.from} uses ${describe(existing)} while ${from} uses ${describe({ baseURLEnv, apiKeyEnv })}`,
      );
    }
  };

  for (const name of names) {
    const entry = catalog.get(name);

    if (!entry) {
      if (org.status === "unavailable")
        throw new CliError(
          "UNAVAILABLE",
          `Env set ${name} is not defined locally and org config could not be loaded: ${org.reason}`,
        );

      throw usage(
        `Unknown env set ${name}`,
        catalog.size
          ? `known env sets: ${[...catalog.keys()].join(", ")}`
          : "define it under `env` in beachside.json or in your org's Config page",
      );
    }

    if (entry.shadowsOrg !== undefined)
      session.noteOnce(
        `env:${name}`,
        `env set ${name} from ${loaded.path} overrides org env set ${name} (v${entry.shadowsOrg})`,
      );

    if (!seenPins.has(name)) {
      seenPins.add(name);

      if (entry.source === "org" && entry.version !== undefined)
        pins.push({ name, source: "org", version: entry.version });
      else pins.push({ name, source: "local" });
    }

    for (const [key, item] of Object.entries(entry.envSet.values)) {
      if (item.kind === "plain")
        values.set(key, { kind: "plain", value: item.value, from: name, source: entry.source });
      else values.set(key, { kind: "ref", ref: item.ref, from: name, source: entry.source });
    }

    for (const grant of entry.envSet.grants ?? [])
      addGrant(grant.integration, grant.baseUrlEnv, grant.apiKeyEnv, `env set ${name}`);
  }

  if (cliGrant) {
    for (const integration of cliGrant.integrations)
      addGrant(integration, undefined, undefined, "--grant");

    for (const endpoint of cliGrant.endpoints)
      addGrant(endpoint.integration, endpoint.baseURLEnv, endpoint.apiKeyEnv, "--grant");
  }

  for (const [key, item] of values) {
    if (item.kind === "plain") {
      plainEnv[key] = item.value;
      allEnv[key] = item.value;
      continue;
    }

    if (item.source === "org" && isKeychainRef(item.ref))
      throw usage(
        `Org env set ${item.from} variable ${key} cannot use a machine-local keychain:// reference`,
      );

    const where = `env set ${item.from} variable ${key}`;

    try {
      const envExpanded = String(resolveEnvReferences(item.ref, env, where));
      const resolved = await session.secret(envExpanded, where);

      registerSecret(resolved);
      secretEnv[key] = resolved;
      allEnv[key] = resolved;
    } catch (cause) {
      if (cause instanceof CliError)
        throw new CliError(
          cause.code,
          `Cannot resolve ${key} from env set ${item.from}: ${cause.message}`,
          cause.hint,
        );

      throw cause;
    }
  }

  let combinedGrant: GrantRequest | null = null;

  if (grantsByIntegration.size > 0) {
    const integrations: string[] = [];
    const endpoints: GrantRequest["endpoints"] = [];

    for (const [integration, entry] of grantsByIntegration) {
      if (entry.baseURLEnv && entry.apiKeyEnv)
        endpoints.push({
          integration,
          baseURLEnv: entry.baseURLEnv,
          apiKeyEnv: entry.apiKeyEnv,
        });
      else integrations.push(integration);
    }

    combinedGrant = {
      ...(cliGrant?.broker !== undefined && { broker: cliGrant.broker }),
      integrations,
      endpoints,
      ttlSeconds: cliGrant?.ttlSeconds ?? defaultGrantTtlSeconds,
    };
  }

  return { plainEnv, secretEnv, allEnv, grant: combinedGrant, pins };
}
