import type { Json } from "@beachside/adapter";
import { z } from "zod";
import type { Flags } from "./commands";
import {
  OrgConfigKind,
  fetchOrgConfigRemote,
  layeredEnvCatalog,
  prepareEnvSetForPush,
  prepareProfileForPush,
  prepareSetupForPush,
  pullOrgConfig,
  putOrgConfigDocument,
  readOrgConfigCache,
  writeOrgConfigCache,
  type OrgConfigBundle,
  type OrgConfigDocumentBody,
} from "./org-config";
import { CliError, usage } from "./output";
import { renderRows, updateConfig } from "./profiles";
import type { Session } from "./session";

export const configActions = ["pull", "push"] as const;
export const envActions = ["ls", "show", "fork"] as const;

type PushItem = {
  kind: OrgConfigKind;
  name: string;
  body: OrgConfigDocumentBody;
  ifMatch: number;
  change: "create" | "update" | "unchanged";
  inlined: string[];
};

type PushTarget = { kind: OrgConfigKind; name?: string };

function stableJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;

  const record = z.record(z.string(), z.json()).safeParse(value);

  if (record.success) {
    const keys = Object.keys(record.data).sort();

    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableJson(record.data[key]!)}`)
      .join(",")}}`;
  }

  return JSON.stringify(value);
}

function parseTarget(raw: string): PushTarget {
  const slash = raw.indexOf("/");

  if (slash === -1) {
    const kind = OrgConfigKind.safeParse(raw);

    if (!kind.success)
      throw usage(
        `Invalid push target ${raw}`,
        "use profile/<name>, setup/<name>, env/<name>, or a kind (profile, setup, env)",
      );

    return { kind: kind.data } satisfies PushTarget;
  }

  const kindText = raw.slice(0, slash);
  const name = raw.slice(slash + 1);
  const kind = OrgConfigKind.safeParse(kindText);

  if (!kind.success || !name)
    throw usage(`Invalid push target ${raw}`, "use profile/<name>, setup/<name>, or env/<name>");

  return { kind: kind.data, name } satisfies PushTarget;
}

async function configPullCommand(session: Session, flags: Flags): Promise<number> {
  if (flags.positionals.length > 1) throw usage("config pull takes no arguments");

  for (const flag of ["inline-files", "drop-local", "note", "dry-run"] as const)
    if (flags.has(flag)) throw usage(`--${flag} only applies to \`beachside config push\``);

  const { bundle, path, pulledAt, orgId } = await pullOrgConfig(session);
  const profileCount = Object.keys(bundle.profiles).length;
  const setupCount = Object.keys(bundle.setups).length;
  const envCount = Object.keys(bundle.env).length;

  session.ctx.out.success(
    {
      orgId,
      pulledAt,
      cache: path,
      counts: {
        profiles: profileCount,
        setups: setupCount,
        env: envCount,
      },
      settings: bundle.settings.body,
    },
    [
      `pulled org config for ${orgId} (${profileCount} profiles, ${setupCount} setups, ${envCount} env sets)`,
      ...(path ? [`cache   ${path}`] : []),
      "offline use: pass --offline to resolve from this snapshot without network access",
    ].join("\n"),
  );

  return 0;
}

async function configPushCommand(session: Session, flags: Flags): Promise<number> {
  const targets = flags.positionals.slice(1).map(parseTarget);
  const inlineFiles = flags.bool("inline-files");
  const dropLocal = flags.bool("drop-local");
  const dryRun = flags.bool("dry-run");
  const note = flags.string("note");
  const loaded = await session.config();
  const { env } = session.ctx;

  const selected: Array<{ kind: OrgConfigKind; name: string }> = [];

  if (targets.length === 0) {
    for (const name of Object.keys(loaded.value.profiles ?? {}))
      selected.push({ kind: "profile", name });

    for (const name of Object.keys(loaded.value.setups ?? {}))
      selected.push({ kind: "setup", name });

    for (const name of Object.keys(loaded.value.env ?? {})) selected.push({ kind: "env", name });
  } else {
    for (const target of targets) {
      if (target.name) {
        selected.push({ kind: target.kind, name: target.name });
      } else if (target.kind === "profile") {
        for (const name of Object.keys(loaded.value.profiles ?? {}))
          selected.push({ kind: "profile", name });
      } else if (target.kind === "setup") {
        for (const name of Object.keys(loaded.value.setups ?? {}))
          selected.push({ kind: "setup", name });
      } else {
        for (const name of Object.keys(loaded.value.env ?? {}))
          selected.push({ kind: "env", name });
      }
    }
  }

  if (selected.length === 0)
    throw usage(
      `No local profiles, setups or env sets found in ${loaded.path} to push`,
      "define entries in beachside.json or pass specific targets like `beachside config push profile/dev`",
    );

  const remote = await fetchOrgConfigRemote(session);
  const items: PushItem[] = [];

  for (const { kind, name } of selected) {
    if (kind === "profile") {
      const local = loaded.value.profiles?.[name];

      if (!local) throw new CliError("NOT_FOUND", `Local profile ${name} is not in ${loaded.path}`);
      const body = prepareProfileForPush(name, local);
      const existing = remote.bundle.profiles[name];

      const change = !existing
        ? "create"
        : stableJson(existing.body) === stableJson(body)
          ? "unchanged"
          : "update";

      items.push({ kind, name, body, ifMatch: existing?.version ?? 0, change, inlined: [] });
    } else if (kind === "setup") {
      const local = loaded.value.setups?.[name];

      if (!local) throw new CliError("NOT_FOUND", `Local setup ${name} is not in ${loaded.path}`);
      const prepared = await prepareSetupForPush(name, local, loaded.dir, env, inlineFiles);
      const existing = remote.bundle.setups[name];

      const change = !existing
        ? "create"
        : stableJson(existing.body) === stableJson(prepared.body)
          ? "unchanged"
          : "update";

      items.push({
        kind,
        name,
        body: prepared.body,
        ifMatch: existing?.version ?? 0,
        change,
        inlined: prepared.inlined,
      });
    } else {
      const local = loaded.value.env?.[name];

      if (!local) throw new CliError("NOT_FOUND", `Local env set ${name} is not in ${loaded.path}`);
      const body = prepareEnvSetForPush(name, local);
      const existing = remote.bundle.env[name];

      const change = !existing
        ? "create"
        : stableJson(existing.body) === stableJson(body)
          ? "unchanged"
          : "update";

      items.push({ kind, name, body, ifMatch: existing?.version ?? 0, change, inlined: [] });
    }
  }

  const results: Array<{
    kind: OrgConfigKind;
    name: string;
    change: PushItem["change"];
    version: number;
    inlined: string[];
  }> = [];

  if (dryRun) {
    for (const item of items)
      results.push({
        kind: item.kind,
        name: item.name,
        change: item.change,
        version: item.ifMatch,
        inlined: item.inlined,
      });
  } else {
    const existingCache = await readOrgConfigCache(env, remote.orgId);

    const preservedPulledAt =
      existingCache?.url === remote.url ? existingCache.pulledAt : undefined;

    // Refresh the read cache with the just-fetched remote bundle even if everything is unchanged.
    await writeOrgConfigCache(env, {
      url: remote.url,
      orgId: remote.orgId,
      fetchedAt: new Date().toISOString(),
      ...(preservedPulledAt && { pulledAt: preservedPulledAt }),
      bundle: remote.bundle,
    });

    const uploaded: { kind: OrgConfigKind; name: string }[] = [];

    for (const item of items) {
      if (item.change === "unchanged") {
        results.push({
          kind: item.kind,
          name: item.name,
          change: "unchanged",
          version: item.ifMatch,
          inlined: item.inlined,
        });
        continue;
      }

      let saved: { version: number };

      try {
        saved = await putOrgConfigDocument(
          session,
          remote,
          { kind: item.kind, name: item.name },
          item.body,
          item.ifMatch,
          note,
        );
      } catch (cause) {
        if (uploaded.length) {
          const prior = uploaded.map((u) => `${u.kind}/${u.name}`).join(", ");
          const msg = cause instanceof Error ? cause.message : String(cause);

          throw new CliError(
            cause instanceof CliError ? cause.code : "UNAVAILABLE",
            `${msg} (already uploaded: ${prior})`,
            cause instanceof CliError ? cause.hint : undefined,
          );
        }

        throw cause;
      }

      uploaded.push({ kind: item.kind, name: item.name });
      results.push({
        kind: item.kind,
        name: item.name,
        change: item.change,
        version: saved.version,
        inlined: item.inlined,
      });
    }

    if (uploaded.length) {
      const refreshed = await fetchOrgConfigRemote(session);

      await writeOrgConfigCache(env, {
        url: refreshed.url,
        orgId: refreshed.orgId,
        fetchedAt: new Date().toISOString(),
        ...(preservedPulledAt && { pulledAt: preservedPulledAt }),
        bundle: refreshed.bundle,
      });
    }

    if (dropLocal && uploaded.length) {
      await updateConfig(loaded.path, (raw) => {
        const next = { ...raw };

        for (const item of uploaded) {
          let section: "profiles" | "setups" | "env";

          if (item.kind === "profile") section = "profiles";
          else if (item.kind === "setup") section = "setups";
          else section = "env";

          const current = z.record(z.string(), z.json()).safeParse(next[section]);

          if (current.success && item.name in current.data) {
            const { [item.name]: _removed, ...rest } = current.data;

            next[section] = rest;
          }
        }

        return next;
      });
    }
  }

  const table = [
    ["TARGET", "CHANGE", "VERSION", "NOTE"],
    ...results.map((entry) => [
      `${entry.kind}/${entry.name}`,
      dryRun ? `${entry.change} (dry-run)` : entry.change,
      entry.version ? `v${entry.version}` : "-",
      entry.inlined.length ? `inlined ${entry.inlined.join(", ")}` : "",
    ]),
  ];

  session.ctx.out.success(
    {
      orgId: remote.orgId,
      dryRun,
      droppedLocal: !dryRun && dropLocal,
      items: results,
    },
    [
      renderRows(table),
      ...(!dryRun && dropLocal ? [`removed pushed local entries from ${loaded.path}`] : []),
    ].join("\n"),
  );

  return 0;
}

export async function configCommand(session: Session, flags: Flags): Promise<number> {
  const [action] = flags.positionals;

  switch (action) {
    case "pull":
      return configPullCommand(session, flags);
    case "push":
      return configPushCommand(session, flags);
    default:
      throw usage(
        action ? `Unknown config command ${action}` : "Expected a config command",
        `use one of: ${configActions.join(", ")}`,
      );
  }
}

async function envLs(session: Session): Promise<number> {
  const loaded = await session.config();
  const org = await session.orgConfig();

  if (org.status === "unavailable") session.ctx.out.note(`org env sets unavailable: ${org.reason}`);

  const catalog = layeredEnvCatalog(loaded, org);

  const rows = [...catalog.values()].map((entry) => ({
    name: entry.name,
    source: entry.source,
    ...(entry.version !== undefined && { version: entry.version }),
    ...(entry.shadowsOrg !== undefined && { overrides: "org" as const }),
    variables: Object.keys(entry.envSet.values).length,
    grants: (entry.envSet.grants ?? []).map((grant) => grant.integration),
    description: entry.envSet.description ?? null,
  }));

  const fromLabel = (row: (typeof rows)[number]) => {
    if (row.source === "org") return row.version !== undefined ? `org v${row.version}` : "org";

    return row.overrides ? "local (overrides org)" : "local";
  };

  const table = [
    ["NAME", "FROM", "VARS", "GRANTS", "DESCRIPTION"],
    ...rows.map((row) => [
      row.name,
      fromLabel(row),
      String(row.variables),
      row.grants.join(",") || "-",
      row.description ?? "",
    ]),
  ];

  session.ctx.out.success(
    { envSets: rows },
    rows.length
      ? renderRows(table)
      : `no env sets defined; add them under "env" in ${loaded.path} or in your org's Config page`,
  );

  return 0;
}

async function envShow(session: Session, names: string[]): Promise<number> {
  if (names.length !== 1) throw usage("env show takes one env set name");
  const name = names[0]!;
  const loaded = await session.config();
  const org = await session.orgConfig();
  const catalog = layeredEnvCatalog(loaded, org);
  const entry = catalog.get(name);

  if (!entry) {
    if (org.status === "unavailable")
      throw new CliError(
        "UNAVAILABLE",
        `Env set ${name} is not defined locally and org config could not be loaded: ${org.reason}`,
      );

    throw new CliError(
      "NOT_FOUND",
      `Env set ${name} is not defined`,
      catalog.size
        ? `known env sets: ${[...catalog.keys()].join(", ")}`
        : "`beachside env ls` lists env sets",
    );
  }

  const lines = [
    `env       ${entry.name}`,
    `from      ${entry.source === "org" ? `org v${entry.version}` : loaded.path}`,
    ...(entry.envSet.description ? [`desc      ${entry.envSet.description}`] : []),
    ...Object.entries(entry.envSet.values).map(([key, value]) =>
      value.kind === "plain"
        ? `  ${key.padEnd(24)} ${JSON.stringify(value.value)} (plain)`
        : `  ${key.padEnd(24)} ${value.ref} (ref)`,
    ),
    ...(entry.envSet.grants ?? []).map((grant) =>
      grant.baseUrlEnv && grant.apiKeyEnv
        ? `  grant:${grant.integration.padEnd(18)} ${grant.baseUrlEnv}, ${grant.apiKeyEnv}`
        : `  grant:${grant.integration}`,
    ),
  ];

  session.ctx.out.success(
    {
      name: entry.name,
      source: entry.source,
      ...(entry.version !== undefined && { version: entry.version }),
      ...entry.envSet,
    },
    lines.join("\n"),
  );

  return 0;
}

async function envFork(session: Session, flags: Flags, names: string[]): Promise<number> {
  if (names.length !== 1) throw usage("env fork takes one org env set name");
  const name = names[0]!;
  const loaded = await session.config();
  const org = await session.orgConfig();

  if (org.status === "unavailable")
    throw new CliError("UNAVAILABLE", `Cannot load org env sets: ${org.reason}`);

  if (org.status !== "loaded")
    throw new CliError(
      "UNAUTHENTICATED",
      "Not signed in to Beachside Cloud with an active org",
      "run `beachside login` and `beachside org use <slug>`",
    );

  const entry = org.bundle.env[name];

  if (!entry)
    throw new CliError(
      "NOT_FOUND",
      `Org env set ${name} does not exist`,
      Object.keys(org.bundle.env).length
        ? `org env sets: ${Object.keys(org.bundle.env).join(", ")}`
        : "no org env sets are defined yet",
    );

  if (loaded.value.env?.[name] && !flags.bool("force"))
    throw usage(
      `Local env set ${name} already exists in ${loaded.path}`,
      "pass --force to overwrite it with the org version",
    );

  await updateConfig(loaded.path, (raw) => {
    const existing = z.record(z.string(), z.json()).parse(raw.env ?? {});

    return { ...raw, env: { ...existing, [name]: entry.body } };
  });

  session.ctx.out.success(
    { forked: name, kind: "env", version: entry.version, config: loaded.path },
    `forked org env set ${name} (v${entry.version}) into ${loaded.path}`,
  );

  return 0;
}

export async function envCommand(session: Session, flags: Flags): Promise<number> {
  const [action, ...args] = flags.positionals;

  if (action !== "fork" && flags.bool("force")) throw usage("--force applies only to env fork");

  switch (action) {
    case "ls":
      if (args.length) throw usage("env ls takes no arguments");

      return envLs(session);
    case "show":
      return envShow(session, args);
    case "fork":
      return envFork(session, flags, args);
    default:
      throw usage(
        action ? `Unknown env command ${action}` : "Expected an env command",
        `use one of: ${envActions.join(", ")}`,
      );
  }
}

export type { OrgConfigBundle };
