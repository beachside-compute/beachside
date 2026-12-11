import { randomBytes } from "node:crypto";
import { chmod } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { cloudBoardAuth, type CloudBoardAuth } from "./board-cloud";
import {
  BoardServerConfig,
  BrokerName,
  JoinedBoardConfig,
  resolveEnvReferences,
  SavedBoardConfig,
  type BoardConfig,
} from "./config";
import { CliError, registerSecret, usage } from "./output";
import { renderRows, updateConfig } from "./profiles";
import {
  keychainAvailable,
  keychainReference,
  ownKeychainReference,
  removeFromKeychain,
  storeInKeychain,
} from "./secrets";
import type { Session } from "./session";

/**
 * Self-hosted beachbar Workers and the boards saved on them, as `beachside board` sees them:
 * `board` in beachside.json, with beachbar's own `~/.config/beachbar/config.json` read as a
 * fallback for anything beachside.json does not name. Nothing is ever written to beachbar's file.
 */

/** `board.default` for the signed-in Beachside Cloud org. */
export const CLOUD = "cloud";

export type BoardServer = BoardServerConfig & { name: string; legacy: boolean };

export type SavedBoard = SavedBoardConfig & { name: string; legacy: boolean };

export type SelfHosted = {
  servers: Map<string, BoardServer>;
  saved: Map<string, SavedBoard>;
  settings: Omit<BoardConfig, "servers" | "saved">;
  /** beachbar's config file, when it supplied any server or board. */
  legacyPath: string | null;
  /** beachbar's current board, used when nothing else names one. */
  legacyCurrent: string | null;
};

type Beachbar = typeof import("@beachside/beachbar");

/** beachbar's library, loaded only by the commands that use a board. */
export async function beachbar(): Promise<Beachbar> {
  try {
    return await import("@beachside/beachbar");
  } catch (cause) {
    throw new CliError(
      "BEACHBAR_NOT_INSTALLED",
      `Cannot load beachbar, which \`beachside board\` and \`create --board\` use: ${cause instanceof Error ? cause.message : String(cause)}`,
      "reinstall the Beachside CLI; @beachside/beachbar ships with it",
    );
  }
}

const loaded = new WeakMap<Session, Promise<SelfHosted>>();

/** This machine's self-hosted servers and saved boards, read once per command. */
export function selfHosted(session: Session): Promise<SelfHosted> {
  let found = loaded.get(session);

  if (!found) {
    found = readSelfHosted(session);
    loaded.set(session, found);
  }

  return found;
}

/** Drop the cached view after a command changes the config. */
export function forgetSelfHosted(session: Session): void {
  loaded.delete(session);
}

async function readSelfHosted(session: Session): Promise<SelfHosted> {
  const { value } = await session.config();
  const board = value.board ?? {};
  const { servers: _servers, saved: _saved, ...settings } = board;

  const servers = new Map(
    Object.entries(board.servers ?? {}).map(([name, server]) => [
      name,
      { ...server, name, legacy: false },
    ]),
  );

  const saved = new Map(
    Object.entries(board.saved ?? {}).map(([name, entry]) => [
      name,
      { ...entry, name, legacy: false },
    ]),
  );

  let legacyPath: string | null = null;
  let legacyCurrent: string | null = null;
  const lib = await beachbar();
  const path = lib.configPath(session.ctx.env);
  let legacy: ReturnType<Beachbar["loadConfig"]>;

  try {
    legacy = lib.loadConfig(session.ctx.env);
  } catch (cause) {
    throw new CliError(
      "USAGE",
      `Cannot read beachbar's config at ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
      "fix or remove that file; `beachside board` keeps its own boards in beachside.json",
    );
  }

  for (const [name, server] of Object.entries(legacy.servers)) {
    if (servers.has(name)) continue;
    servers.set(name, { url: server.url, adminKey: server.adminKey, name, legacy: true });
    legacyPath = path;
  }

  for (const [name, entry] of Object.entries(legacy.boards)) {
    if (saved.has(name)) continue;
    saved.set(name, { ...entry, name, legacy: true });
    legacyPath = path;
  }

  if (legacy.currentBoard !== null && saved.has(legacy.currentBoard)) {
    legacyCurrent = legacy.currentBoard;
    legacyPath = path;
  }

  return { servers, saved, settings, legacyPath, legacyCurrent };
}

/** The note commands that list boards print while beachbar's own config is still in use. */
export function legacyNote(local: SelfHosted): string | null {
  return local.legacyPath === null
    ? null
    : `also reading self-hosted boards from ${local.legacyPath}; \`beachside board server add\` and \`beachside board create\` keep new ones in beachside.json`;
}

/** A value from the config: plain, `env:NAME`, or a password-manager reference. */
export async function readSecret(session: Session, value: string, where: string): Promise<string> {
  const resolved = z.string().parse(resolveEnvReferences(value, session.ctx.env, where));
  const secret = await session.secret(resolved, where);

  // A board token or admin key is a credential however it was given.
  registerSecret(secret);

  return secret;
}

/** Where a board command goes, before any board is chosen. */
export type Backend =
  | { kind: "cloud"; auth: CloudBoardAuth }
  | {
      kind: "server";
      /** The server, or null when none is configured (only saved boards can be reached). */
      server: BoardServer | null;
      /** Whether --server or board.default chose it; a saved board must then be on it. */
      explicit: boolean;
    };

/**
 * `--server`, then `board.default`, then the signed-in Cloud org, then the self-hosted config. A
 * server named on the command line wins over a Cloud sign-in, so both work without `logout`.
 */
export async function resolveBackend(session: Session, serverFlag?: string): Promise<Backend> {
  const local = await selfHosted(session);
  const chosen = serverFlag ?? local.settings.default;

  if (chosen === CLOUD) {
    const auth = await cloudBoardAuth(session);

    if (!auth)
      throw new CliError(
        "UNAUTHENTICATED",
        serverFlag
          ? "--server cloud needs a Beachside Cloud sign-in"
          : 'board.default is "cloud", and this CLI is not signed in to Beachside Cloud',
        "run `beachside login`, or pick a self-hosted server with `beachside board use --server <name>`",
      );

    return { kind: "cloud", auth };
  }

  if (chosen !== undefined)
    return { kind: "server", server: needServer(local, chosen), explicit: true };

  const auth = await cloudBoardAuth(session);

  if (auth) return { kind: "cloud", auth };

  const names = [...local.servers.keys()];

  const fallback =
    names.length === 1 ? names[0]! : local.servers.has("default") ? "default" : undefined;

  return {
    kind: "server",
    server: fallback === undefined ? null : local.servers.get(fallback)!,
    explicit: false,
  };
}

function needServer(local: SelfHosted, name: string): BoardServer {
  const server = local.servers.get(name);

  if (!server)
    throw new CliError(
      "NOT_FOUND",
      `No self-hosted beachbar server named ${name}`,
      local.servers.size
        ? `use one of ${[...local.servers.keys()].join(", ")}, or add it with \`beachside board server add ${name} --url <origin> --admin-key <ref|->\``
        : `add it with \`beachside board server add ${name} --url <origin> --admin-key <ref|->\``,
    );

  return server;
}

/** The board a command names: `--board`, else BEACHBAR_BOARD, else `board.defaultBoard`. */
export async function chosenBoard(
  session: Session,
  flag: string | undefined,
  backend: Backend,
): Promise<string | undefined> {
  const local = await selfHosted(session);

  return (
    flag ||
    session.ctx.env.BEACHBAR_BOARD ||
    local.settings.defaultBoard ||
    (backend.kind === "server" ? (local.legacyCurrent ?? undefined) : undefined)
  );
}

/** A saved self-hosted board, checked against the server the command is on. */
export async function savedBoard(
  session: Session,
  backend: Extract<Backend, { kind: "server" }>,
  name: string,
): Promise<SavedBoard> {
  const local = await selfHosted(session);
  const saved = local.saved.get(name);

  if (!saved)
    throw new CliError(
      "NOT_FOUND",
      `No saved self-hosted board named ${name}`,
      backend.server
        ? `create it with \`beachside board create ${name} --server ${backend.server.name}\`, or list boards with \`beachside board ls\``
        : "list boards with `beachside board ls`",
    );

  if (backend.explicit && backend.server && saved.server !== backend.server.name)
    throw new CliError(
      "CONFLICT",
      `Board ${name} is saved on server ${saved.server}, not ${backend.server.name}`,
      `pass --server ${saved.server}, or \`beachside board use ${name} --server ${saved.server}\``,
    );

  return saved;
}

/** A server's admin key, read from its reference, once its URL is one a key may go to. */
export async function adminKey(session: Session, server: BoardServer): Promise<string> {
  safeUrl(server.url, `board.servers.${server.name}.url`);

  return await readSecret(session, server.adminKey, `board.servers.${server.name}.adminKey`);
}

/** A saved board's owner token, read from its reference, once its URL is one a token may go to. */
export async function ownerToken(session: Session, saved: SavedBoard): Promise<string> {
  safeUrl(saved.url, `board.saved.${saved.name}.url`);

  return await readSecret(session, saved.token, `board.saved.${saved.name}.token`);
}

/** A URL from the config, refused unless it is HTTPS or loopback HTTP, so no key goes in clear. */
function safeUrl(url: string, where: string): void {
  try {
    serverOrigin(url);
  } catch {
    throw new CliError(
      "INVALID_ARGUMENT",
      `${where} is ${url}, which is not HTTPS; credentials are only sent over HTTPS, or plain HTTP to localhost`,
      "fix the URL in beachside.json, or add the server again with `beachside board server add`",
    );
  }
}

/** An http(s) origin; plain http only for the machine itself. */
export function serverOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);

    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback))
      throw new Error();

    return parsed.origin;
  } catch {
    throw usage(
      `--url ${url} is not an HTTPS origin`,
      "use https://, or http:// only for localhost while running beachbar with `wrangler dev`",
    );
  }
}

const References = /^(env:|op:\/\/|bws:\/\/|pass:\/\/|keychain:\/\/)/;

/** `--store keychain|config`: where a secret given as a value goes, as `beachside login` does. */
export type Store = "keychain" | "config";

export function storeOption(value: string | undefined): Store {
  if (value === undefined || value === "config" || value === "keychain") return value ?? "config";

  throw usage(`--store is keychain or config, got ${value}`);
}

/**
 * Where a secret given as a value is kept: beachside.json itself (made owner-only), or the OS
 * keychain with `--store keychain`. A reference is kept as it is.
 */
async function keep(
  session: Session,
  value: string,
  kind: string,
  name: string,
  store: Store,
): Promise<{ stored: string; plain: boolean }> {
  if (References.test(value)) return { stored: value, plain: false };

  if (store === "keychain") {
    await needKeychain(session);

    const reference = keychainReference(kind, name, randomBytes(4).toString("hex"));

    await storeInKeychain(reference, value, session.ctx.env, session.ctx.signal);

    return { stored: reference, plain: false };
  }

  return { stored: value, plain: true };
}

async function needKeychain(session: Session): Promise<void> {
  if (!(await keychainAvailable(session.ctx.env)))
    throw new CliError(
      "SECRET_TOOL_MISSING",
      "There is no OS keychain to store the key in",
      "macOS has one built in; on Linux install secret-tool (libsecret) and a keyring, or pass --store config",
    );
}

/** Remove a keychain item this CLI made for a server or board that is gone. */
async function release(session: Session, value: string): Promise<void> {
  if (ownKeychainReference(value))
    await removeFromKeychain(value, session.ctx.env, session.ctx.signal).catch(() => false);
}

async function stdinText(session: Session, flag = "--admin-key"): Promise<string> {
  const parts: Uint8Array[] = [];

  for await (const chunk of session.ctx.stdin()) parts.push(chunk);

  const text = Buffer.concat(parts)
    .toString("utf8")
    .replace(/\r?\n$/, "");

  if (!text) throw usage(`${flag} - read nothing from stdin`);

  return text;
}

type Json = z.infer<ReturnType<typeof z.json>>;

const JsonRecord = z.record(z.string(), z.json());

/** `board` in beachside.json as stored: its settings, servers and saved boards. */
type RawBoard = {
  settings: Record<string, Json | undefined>;
  servers: Record<string, Json>;
  saved: Record<string, Json>;
};

/** Change `board` in beachside.json under its lock; a setting set to undefined is removed. */
async function changeBoard(
  session: Session,
  change: (board: RawBoard) => RawBoard,
): Promise<string> {
  const { path } = await session.config();

  await updateConfig(path, (raw) => {
    const { servers, saved, ...settings } = JsonRecord.parse(raw.board ?? {});

    const next = change({
      settings,
      servers: JsonRecord.parse(servers ?? {}),
      saved: JsonRecord.parse(saved ?? {}),
    });

    const board: Record<string, Json> = {};

    for (const [key, value] of Object.entries(next.settings))
      if (value !== undefined) board[key] = value;

    if (Object.keys(next.servers).length) board.servers = next.servers;

    if (Object.keys(next.saved).length) board.saved = next.saved;

    return { ...raw, board };
  });

  forgetSelfHosted(session);

  return path;
}

const serverActions = ["add", "ls", "use", "rm"] as const;

/** `beachside board server add|ls|use|rm`: the self-hosted beachbar Workers this CLI reaches. */
export async function serverCommand(session: Session, args: readonly string[]): Promise<number> {
  const [action, ...rest] = args;

  switch (action) {
    case "add":
      return await addServer(session, rest);
    case "ls":
      return await listServers(session, rest);
    case "use": {
      const [name, ...extra] = rest;

      if (!name || extra.length) throw usage("board server use takes one server name");

      return await useBackend(session, name, undefined);
    }

    case "rm":
      return await removeServer(session, rest);
    default:
      throw usage(
        action ? `Unknown board server command ${action}` : "Expected a board server command",
        `use one of: ${serverActions.join(", ")}`,
      );
  }
}

export function parseStrict<const T extends Record<string, { type: "string" | "boolean" }>>(
  args: readonly string[],
  command: string,
  options: T,
) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
  } catch (cause) {
    throw usage(
      `${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)} (\`beachside board ${command}\`)`,
      `it accepts ${Object.keys(options)
        .map((flag) => `--${flag}`)
        .join(" ")}`,
    );
  }
}

async function addServer(session: Session, args: readonly string[]): Promise<number> {
  const parsed = parseStrict(args, "server add", {
    url: { type: "string" },
    "admin-key": { type: "string" },
    default: { type: "boolean" },
    "no-check": { type: "boolean" },
    store: { type: "string" },
  });

  const [name, ...extra] = parsed.positionals;

  if (!name || extra.length) throw usage("board server add takes one server name");

  if (!BrokerName.safeParse(name).success || name === CLOUD)
    throw usage(
      `${name} is not a server name: 1-63 lowercase letters, digits or '-'${name === CLOUD ? ', and not "cloud"' : ""}`,
    );

  if (!parsed.values.url) throw usage("board server add needs --url <origin>");

  const given = parsed.values["admin-key"];

  if (!given)
    throw usage(
      "board server add needs --admin-key",
      "prefer a reference such as env:BEACHBAR_ADMIN_KEY or op://vault/beachbar/admin; - reads it from stdin",
    );

  const origin = serverOrigin(parsed.values.url);
  const store = storeOption(parsed.values.store);
  const value = given === "-" ? await stdinText(session) : given;
  const lib = await beachbar();
  let boards: number | null = null;

  if (!parsed.values["no-check"]) {
    const key = await readSecret(session, value, "--admin-key");

    try {
      boards = (await new lib.AdminClient(origin, key).list()).length;
    } catch (cause) {
      throw new CliError(
        cause instanceof lib.BoardError && cause.code === "UNAUTHORIZED"
          ? "UNAUTHENTICATED"
          : "BEACHBAR_FAILED",
        `${origin} refused the admin key: ${cause instanceof Error ? cause.message : String(cause)}`,
        "check the URL and the Worker's ADMIN_KEY, or pass --no-check to save it anyway",
      );
    }
  }

  const local = await selfHosted(session);
  const previous = local.servers.get(name);
  const { stored, plain } = await keep(session, value, "board-server", name, store);

  const path = await changeBoard(session, (board) => ({
    ...board,
    servers: {
      ...board.servers,
      [name]: BoardServerConfig.parse({ url: origin, adminKey: stored }),
    },
    settings: parsed.values.default ? { ...board.settings, default: name } : board.settings,
  }));

  if (plain) await chmod(path, 0o600);

  if (previous && !previous.legacy && previous.adminKey !== stored)
    await release(session, previous.adminKey);

  session.ctx.out.success(
    { name, url: origin, boards, default: parsed.values.default === true, config: path },
    [
      `added server ${name} (${origin})${boards === null ? "" : `: admin key ok, ${boards} boards`}${parsed.values.default ? "; it is the default" : ""}`,
      ...(plain
        ? [`note: ${path} now holds the admin key; it is readable only by you (0600)`]
        : []),
      `next: beachside board create <name> --server ${name}`,
    ].join("\n"),
  );

  return 0;
}

async function listServers(session: Session, args: readonly string[]): Promise<number> {
  if (args.length) throw usage("board server ls takes no arguments");
  const local = await selfHosted(session);
  const auth = await cloudBoardAuth(session).catch(() => null);

  const rows = [
    ...(auth
      ? [{ name: CLOUD, url: auth.url, default: local.settings.default === CLOUD, source: "cloud" }]
      : []),
    ...[...local.servers.values()].map((server) => ({
      name: server.name,
      url: server.url,
      default: local.settings.default === server.name,
      source: server.legacy ? "beachbar config" : "beachside.json",
    })),
  ];

  session.ctx.out.success(
    { servers: rows },
    rows.length
      ? renderRows([
          ["NAME", "URL", "DEFAULT", "FROM"],
          ...rows.map((row) => [row.name, row.url, row.default ? "yes" : "", row.source]),
        ])
      : "no servers; add one with `beachside board server add <name> --url <origin> --admin-key <ref|->`",
  );

  return 0;
}

async function removeServer(session: Session, args: readonly string[]): Promise<number> {
  const parsed = parseStrict(args, "server rm", { yes: { type: "boolean" } });
  const [name, ...extra] = parsed.positionals;

  if (!name || extra.length) throw usage("board server rm takes one server name");
  const local = await selfHosted(session);
  const server = needServer(local, name);

  if (server.legacy)
    throw usage(
      `server ${name} comes from beachbar's config at ${local.legacyPath}`,
      "remove it there; `beachside board` never writes that file",
    );

  const boards = [...local.saved.values()].filter(
    (saved) => saved.server === name && !saved.legacy,
  );

  const names = new Set(boards.map((saved) => saved.name));

  // A saved board's owner token is its only credential here, so forgetting it takes a yes.
  if (names.size && !parsed.values.yes)
    throw usage(
      `Removing server ${name} also forgets its saved boards: ${[...names].join(", ")}`,
      `pass --yes to remove it; the boards stay on the server, and \`beachside board server add ${name}\` with the admin key reaches them again`,
    );

  await changeBoard(session, (board) => {
    const { [name]: _gone, ...servers } = board.servers;

    const saved = Object.fromEntries(
      Object.entries(board.saved).filter(([key]) => !names.has(key)),
    );

    const wasDefault = board.settings.default === name;

    return {
      ...board,
      servers,
      saved,
      settings: {
        ...board.settings,
        default: wasDefault ? undefined : board.settings.default,
        // The default board went with the server, or would now resolve on another backend.
        defaultBoard:
          wasDefault || names.has(String(board.settings.defaultBoard ?? ""))
            ? undefined
            : board.settings.defaultBoard,
      },
    };
  });

  await release(session, server.adminKey);

  for (const saved of boards) await release(session, saved.token);

  session.ctx.out.success(
    { removed: name, boards: boards.map((saved) => saved.name) },
    [
      `removed server ${name}`,
      ...(boards.length
        ? [`forgot ${boards.map((saved) => saved.name).join(", ")}; the boards stay on the server`]
        : []),
    ].join("\n"),
  );

  return 0;
}

/**
 * `board use cloud`, `board use --server <name>` and `board use <board> [--server <name>]`: the
 * default backend and board. Only names are saved; Cloud board tokens never are.
 */
export async function useBackend(
  session: Session,
  target: string | undefined,
  board: string | undefined,
): Promise<number> {
  const local = await selfHosted(session);

  if (target !== undefined && target !== CLOUD) needServer(local, target);

  if (target === CLOUD && !(await cloudBoardAuth(session)))
    throw new CliError(
      "UNAUTHENTICATED",
      "`beachside board use cloud` needs a Beachside Cloud sign-in",
      "run `beachside login`",
    );

  await changeBoard(session, (raw) => ({
    ...raw,
    settings: {
      ...raw.settings,
      ...(target !== undefined && { default: target }),
      defaultBoard: board,
    },
  }));

  const where =
    target ?? local.settings.default ?? "the signed-in org, else the self-hosted config";

  session.ctx.out.success(
    { default: target ?? local.settings.default ?? null, defaultBoard: board ?? null },
    board
      ? `using board ${board} on ${where}`
      : `using ${where}; name a board with --board or \`beachside board use <name>\``,
  );

  return 0;
}

/** `board create <name>` on a self-hosted server: the owner token goes to the keychain. */
export async function createSelfHostedBoard(
  session: Session,
  server: BoardServer,
  name: string,
  owner: string,
  makeDefault: boolean,
  store: Store = "config",
): Promise<{ id: string; url: string; agent: string; current: boolean }> {
  const lib = await beachbar();
  const admin = new lib.AdminClient(server.url, await adminKey(session, server));
  let created: Awaited<ReturnType<typeof admin.create>>;

  // Fail before the board exists, not after, when the owner token would have nowhere to go.
  if (store === "keychain") await needKeychain(session);

  try {
    created = await admin.create(name, owner);
  } catch (cause) {
    throw beachbarFailure(lib, cause, `creating board ${name} on ${server.name}`);
  }

  registerSecret(created.owner.token);
  const url = lib.boardUrl(admin.origin, created.id);

  try {
    return await saveCreated(session, server, name, created, url, makeDefault, store);
  } catch (cause) {
    // The owner token was never saved, so remove the board rather than strand it.
    await admin.remove(name).catch(() => undefined);
    throw cause;
  }
}

async function saveCreated(
  session: Session,
  server: BoardServer,
  name: string,
  created: { id: string; owner: { token: string; agent: string } },
  url: string,
  makeDefault: boolean,
  store: Store,
): Promise<{ id: string; url: string; agent: string; current: boolean }> {
  const { stored, plain } = await keep(session, created.owner.token, "board", name, store);
  const local = await selfHosted(session);
  // The first board becomes the default only when no Cloud sign-in would otherwise be used.
  const signedIn = await cloudBoardAuth(session).catch(() => null);

  const current =
    makeDefault || (!local.settings.defaultBoard && !local.settings.default && !signedIn);

  const previous = local.saved.get(name);

  const path = await changeBoard(session, (board) => ({
    ...board,
    saved: {
      ...board.saved,
      [name]: SavedBoardConfig.parse({
        server: server.name,
        id: created.id,
        url,
        token: stored,
        agent: created.owner.agent,
      }),
    },
    settings: current
      ? { ...board.settings, default: server.name, defaultBoard: name }
      : board.settings,
  }));

  if (plain) await chmod(path, 0o600);

  if (previous && !previous.legacy && previous.token !== stored)
    await release(session, previous.token);

  return { id: created.id, url, agent: created.owner.agent, current };
}

/** `board rm <name> --yes` on a self-hosted server, and the saved entry with it. */
export async function removeSelfHostedBoard(
  session: Session,
  server: BoardServer,
  name: string,
): Promise<void> {
  const lib = await beachbar();
  const admin = new lib.AdminClient(server.url, await adminKey(session, server));

  try {
    await admin.remove(name);
  } catch (cause) {
    if (!(cause instanceof lib.BoardError && cause.code === "NOT_FOUND"))
      throw beachbarFailure(lib, cause, `deleting board ${name} on ${server.name}`);
  }

  const saved = (await selfHosted(session)).saved.get(name);

  if (!saved || saved.legacy || saved.server !== server.name) return;

  const local = await selfHosted(session);

  await changeBoard(session, (board) => {
    const { [name]: _gone, ...rest } = board.saved;

    return {
      ...board,
      saved: rest,
      settings:
        local.settings.defaultBoard === name
          ? { ...board.settings, defaultBoard: undefined }
          : board.settings,
    };
  });

  await release(session, saved.token);
}

/** beachbar's error codes as Beachside's, so exit codes and `--retry` mean the same thing. */
const codes = new Map([
  ["UNAUTHORIZED", "UNAUTHENTICATED"],
  ["NOT_FOUND", "NOT_FOUND"],
  ["FORBIDDEN", "FORBIDDEN"],
  ["RATE_LIMITED", "RATE_LIMIT"],
  ["UNAVAILABLE", "UNAVAILABLE"],
  ["INVALID", "INVALID_ARGUMENT"],
  ["CONFLICT", "CONFLICT"],
]);

/** A beachbar error, as a Beachside error with its first hint. */
export function beachbarFailure(lib: Beachbar, cause: unknown, what: string): CliError {
  if (!(cause instanceof lib.BoardError))
    return new CliError(
      "BEACHBAR_FAILED",
      `${what} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );

  const code = codes.get(cause.code) ?? "BEACHBAR_FAILED";

  return new CliError(
    code,
    `${what}: ${cause.message}`,
    cause.next[0],
    undefined,
    "rejected",
    undefined,
    code === "RATE_LIMIT" || code === "UNAVAILABLE",
  );
}

const joinName = /^[a-z0-9][a-z0-9._-]{0,47}$/;

/** The URL and token of an agent token saved with `board join`, or null for another name. */
export async function joinedBoard(
  session: Session,
  name: string | undefined,
): Promise<{ url: string; token: string } | null> {
  const joined =
    name === undefined ? undefined : (await selfHosted(session)).settings.joined?.[name];

  if (!joined) return null;

  safeUrl(joined.url, `board.joined.${name}.url`);

  const token = await readSecret(session, joined.token, `board.joined.${name}.token`);

  registerSecret(token);

  return { url: joined.url, token };
}

/**
 * `board join <name> --url <url> --token <token|->`: checks an agent token and saves it under a
 * name, so agents whose shells keep no variables pass `--board <name>` instead of BEACHBAR_*.
 */
export async function joinBoard(session: Session, args: readonly string[]): Promise<number> {
  const parsed = parseStrict(args, "join", {
    url: { type: "string" },
    token: { type: "string" },
    store: { type: "string" },
  });

  const [name, ...extra] = parsed.positionals;

  if (!name || extra.length)
    throw usage(
      "board join takes one name",
      "for example `beachside board join api-backend-riley`",
    );

  if (!joinName.test(name))
    throw usage(`${name} is not a name: 1-48 lowercase letters, digits, '.', '_' or '-'`);

  const url = parsed.values.url;

  if (!url) throw usage("board join needs --url <board url>");

  try {
    serverOrigin(url);
  } catch {
    throw usage(
      `--url ${url} is not HTTPS`,
      "tokens are only sent over HTTPS, or plain HTTP to localhost",
    );
  }

  const given = parsed.values.token;

  if (!given) throw usage("board join needs --token <token>, or --token - to read it from stdin");

  const store = storeOption(parsed.values.store);
  const value = given === "-" ? await stdinText(session, "--token") : given;

  const token = await readSecret(session, value, "--token");

  registerSecret(token);

  const lib = await beachbar();
  let status: Awaited<ReturnType<InstanceType<Beachbar["BoardClient"]>["status"]>>;

  try {
    status = await new lib.BoardClient(url, token, null).status();
  } catch (cause) {
    throw beachbarFailure(lib, cause, `checking the token on ${url}`);
  }

  const { stored, plain } = await keep(session, value, "joined", name, store);
  const previous = (await selfHosted(session)).settings.joined?.[name];

  const path = await changeBoard(session, (board) => ({
    ...board,
    settings: {
      ...board.settings,
      joined: {
        ...JsonRecord.parse(board.settings.joined ?? {}),
        [name]: JoinedBoardConfig.parse({
          url,
          token: stored,
          board: status.board.name,
          agent: status.me.name,
        }),
      },
    },
  }));

  if (plain) await chmod(path, 0o600);

  if (previous && previous.token !== stored) await release(session, previous.token);

  session.ctx.out.success(
    {
      name,
      board: status.board.name,
      agent: status.me.name,
      role: status.me.role,
      url,
      config: path,
    },
    [
      `joined ${status.board.name} as ${status.me.name} (${status.me.role}); pass --board ${name} to act as ${status.me.name}`,
      ...(plain ? [`note: ${path} now holds the token; it is readable only by you (0600)`] : []),
      `next: beachside board status --board ${name}`,
    ].join("\n"),
  );

  return 0;
}

/** `board leave <name>`: forgets a joined token. Revoking it is the board owner's call. */
export async function leaveBoard(session: Session, args: readonly string[]): Promise<number> {
  const parsed = parseStrict(args, "leave", {});
  const [name, ...extra] = parsed.positionals;

  if (!name || extra.length) throw usage("board leave takes one name");

  const previous = (await selfHosted(session)).settings.joined?.[name];

  if (!previous)
    throw new CliError(
      "NOT_FOUND",
      `No board joined as ${name}`,
      "list them with `beachside board ls`",
    );

  await changeBoard(session, (board) => {
    const { [name]: _gone, ...rest } = JsonRecord.parse(board.settings.joined ?? {});

    return {
      ...board,
      settings: { ...board.settings, joined: Object.keys(rest).length ? rest : undefined },
    };
  });

  await release(session, previous.token);

  session.ctx.out.success(
    { left: name },
    `forgot ${name}; the token still works until it expires or is revoked`,
  );

  return 0;
}
