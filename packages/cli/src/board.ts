import { parseArgs } from "node:util";
import { z } from "zod";
import {
  archiveCloudBoard,
  cloudBoardsUsage,
  createCloudBoard,
  deleteCloudBoard,
  hostedBoardUrl,
  listCloudBoards,
  listCloudBoardTokens,
  mintCloudBoardToken,
  revokeCloudBoardToken,
  sameOrg,
  saveCloudBoardSettings,
  type CloudBoardSettings,
  showCloudBoard,
  CloudBoardError,
  cloudBoardAuth,
  type CloudBoardAuth,
  type CloudBoardDetail,
  type CloudBoardToken,
  type CloudMintRequest,
} from "./board-cloud";
import {
  adminKey,
  type Backend,
  beachbar,
  beachbarFailure,
  type BoardServer,
  chosenBoard,
  CLOUD,
  createSelfHostedBoard,
  joinBoard,
  joinedBoard,
  leaveBoard,
  legacyNote,
  ownerToken,
  parseStrict,
  removeSelfHostedBoard,
  resolveBackend,
  type SavedBoard,
  savedBoard,
  selfHosted,
  serverCommand,
  storeOption,
  useBackend,
} from "./board-local";
import type { Flags } from "./commands";
import { CliError, registerSecret, usage } from "./output";
import { renderRows } from "./profiles";
import type { Session } from "./session";
import type { SandboxBoardRecord, SandboxRecord } from "./store";
import { parseDuration } from "./units";

/**
 * `beachside board ...` and `create --board` reach three kinds of board. For board operations a
 * token saved with `board join` and named by --board comes first, then an agent's own board in
 * BEACHBAR_URL and BEACHBAR_TOKEN, so an agent shell is never taken over by a Cloud sign-in. Otherwise `--server`, then `board.default`, then the signed-in
 * Beachside Cloud org, then the self-hosted servers in beachside.json (see board-local.ts) choose.
 * Board operations run beachbar's own CLI in this process, under the `beachside board` prefix.
 */

/** beachbar's board-management words that run as `beachbar board <word>`. */
const boardActions = ["show", "archive", "set", "guard"] as const;

/** beachbar's global flags that take a value, which may come before the command word. */
const valueFlags = new Set(["--board", "--sub", "--server"]);

/** beachbar's limits on names and token lifetimes, checked here so a refusal is a usage error. */
const agentName = /^[a-z0-9][a-z0-9._-]{0,47}$/;

const boardName = /^[a-z0-9][a-z0-9-]{0,47}$/;

const minTtlSeconds = 60;

const maxTtlSeconds = 366 * 86_400;

/** Roles a sandbox token may have. The owner token stays on the machine that made the board. */
export const boardRoles = ["worker", "lead", "observer"] as const;

/** Variables `create --board` sets in the sandbox environment. */
export const boardEnv = ["BEACHBAR_URL", "BEACHBAR_TOKEN"] as const;

const defaultTtlSeconds = 7 * 86_400;

export type BoardRequest = {
  board: string;
  role: (typeof boardRoles)[number];
  /** The token's identity on the board; the sandbox name unless --board-agent names one. */
  agent?: string;
  ttlSeconds: number;
  /** Create the board first when it does not exist yet (`--create-board`). */
  createBoard: boolean;
};

/** `--board`, `--board-role`, `--board-agent`, `--board-ttl` from create, or null without --board. */
export function boardRequest(
  flags: Flags,
  lifetimeSeconds: number | undefined,
): BoardRequest | null {
  const board = flags.string("board");

  const related = ["board-role", "board-agent", "board-ttl", "create-board"].find((name) =>
    flags.has(name),
  );

  if (board === undefined) {
    if (related) throw usage(`--${related} needs --board <name>`);

    return null;
  }

  if (!board) throw usage("--board needs a board name from `beachside board ls`");

  if (!boardName.test(board))
    throw usage("--board takes a board name: 1-48 lowercase letters, digits or '-'");
  const role = flags.string("board-role") ?? "worker";

  if (!boardRoles.some((entry) => entry === role))
    throw usage(
      `--board-role ${role} is not a sandbox role`,
      `use one of ${boardRoles.join(", ")}; the owner token never goes into a sandbox`,
    );
  const agent = flags.string("board-agent");

  if (agent !== undefined && !agentName.test(agent))
    throw usage("--board-agent takes 1-48 lowercase letters, digits, '.', '_' or '-'");
  const ttl = flags.string("board-ttl");

  // A token outlives its sandbox only by accident, so it follows the sandbox's own lifetime.
  const ttlSeconds =
    ttl === undefined ? (lifetimeSeconds ?? defaultTtlSeconds) : parseDuration(ttl, "board-ttl");

  if (ttlSeconds < minTtlSeconds || ttlSeconds > maxTtlSeconds)
    throw usage(
      `${ttl === undefined ? "--ttl" : "--board-ttl"} must be between 60s and 366d for a board token`,
      ttl === undefined
        ? "pass --board-ttl 60s or longer; a board token cannot be shorter than a minute"
        : "pick a duration from 60s to 366d",
    );

  return {
    board,
    role: z.enum(boardRoles).parse(role),
    ...(agent !== undefined && { agent }),
    ttlSeconds,
    createBoard: flags.bool("create-board"),
  };
}

type Beachbar = typeof import("@beachside/beachbar");

/**
 * True when the board answered with an error, so the write did not happen. beachbar reports
 * anything without a clear answer (unreachable, a garbled reply, a dropped socket) as UNAVAILABLE.
 */
function rejected(lib: Beachbar, cause: unknown): boolean {
  return cause instanceof lib.BoardError && cause.code !== "UNAVAILABLE";
}

export type AcquiredBoardToken = {
  env: Record<(typeof boardEnv)[number], string>;
  record: SandboxBoardRecord;
};

/** Whether to create a board that does not exist: `--create-board`, or a yes at a terminal. */
async function shouldCreate(session: Session, request: BoardRequest): Promise<boolean> {
  if (request.createBoard) return true;

  if (!session.ctx.terminal || session.ctx.out.json) return false;

  const prompts = await import("@clack/prompts");

  const answer = await prompts.confirm({
    message: `Board ${request.board} does not exist. Create it?`,
    initialValue: true,
  });

  return answer === true;
}

/** Mint a board token for a sandbox, before the sandbox exists. */
export async function mintBoardToken(
  session: Session,
  request: BoardRequest,
  sandbox: string,
): Promise<AcquiredBoardToken> {
  const agent = request.agent ?? sandbox;

  if (!agentName.test(agent))
    throw usage(
      `${sandbox} is not a beachbar agent name (1-48 lowercase letters, digits, '.', '_' or '-')`,
      "name the sandbox's identity on the board with --board-agent <name>",
    );

  const backend = await resolveBackend(session);

  if (backend.kind === "cloud")
    return await mintOrgBoardToken(session, backend.auth, request, agent);

  const lib = await beachbar();
  const what = `minting a token on board ${request.board}`;
  let saved: SavedBoard;

  try {
    saved = await savedBoard(session, backend, request.board);
  } catch (cause) {
    if (
      !(cause instanceof CliError && cause.code === "NOT_FOUND") ||
      !backend.server ||
      !(await shouldCreate(session, request))
    )
      throw cause;

    await createSelfHostedBoard(session, backend.server, request.board, "owner", false);
    saved = await savedBoard(session, backend, request.board);
  }

  const client = new lib.BoardClient(saved.url, await ownerToken(session, saved), null);
  let minted: Awaited<ReturnType<typeof client.mint>>;

  try {
    minted = await client.mint(agent, request.role, request.ttlSeconds);
  } catch (cause) {
    if (rejected(lib, cause)) throw beachbarFailure(lib, cause, what);

    throw new CliError(
      "BEACHBAR_FAILED",
      `beachbar may have minted a token on board ${request.board}, but no answer came back`,
      `the token may be live: list it with \`beachside board token ls --board ${request.board}\` and revoke it with \`beachside board token revoke <id> --board ${request.board}\``,
      undefined,
      "unknown",
    );
  }

  // The token is a credential: nothing the CLI prints may carry it.
  registerSecret(minted.token);

  return {
    env: { BEACHBAR_URL: saved.url, BEACHBAR_TOKEN: minted.token },
    record: {
      board: request.board,
      url: saved.url,
      tokenId: minted.id,
      agent: minted.agent,
      role: minted.role,
      expiresAt: minted.expiresAt === null ? null : new Date(minted.expiresAt).toISOString(),
    },
  };
}

/** A sandbox's token on an org board, from Beachside Cloud. */
async function mintOrgBoardToken(
  session: Session,
  auth: CloudBoardAuth,
  request: BoardRequest,
  agent: string,
): Promise<AcquiredBoardToken> {
  if (agent.startsWith("u."))
    throw usage(
      `${agent} is not an agent name on an org board: names starting with u. are for people`,
      "name the sandbox's identity on the board with --board-agent <name>",
    );

  const mint = () =>
    mintCloudBoardToken(session, auth, request.board, {
      kind: "agent",
      agent,
      role: request.role,
      ttlSeconds: request.ttlSeconds,
    });

  let minted: Awaited<ReturnType<typeof mint>>;

  try {
    minted = await mint();
  } catch (cause) {
    if (
      !(cause instanceof CloudBoardError && cause.reason === "board_not_found") ||
      !(await shouldCreate(session, request))
    )
      throw cause;

    await createCloudBoard(session, auth, request.board);
    session.ctx.out.note(`created board ${request.board} in your org`);
    minted = await mint();
  }

  return {
    env: { BEACHBAR_URL: minted.url, BEACHBAR_TOKEN: minted.token },
    record: {
      board: request.board,
      url: minted.url,
      tokenId: minted.id,
      agent: minted.agent,
      role: minted.role,
      expiresAt: minted.expiresAt === null ? null : new Date(minted.expiresAt).toISOString(),
    },
  };
}

/**
 * Revoke a token on the org board that issued it. The record's URL names the org; a token minted
 * in another org, or while signed in, is never revoked through a self-hosted board.
 */
async function revokeOrgBoardToken(
  session: Session,
  record: SandboxBoardRecord,
  hosted: { tenant: string; boardId: string },
): Promise<void> {
  const auth = await cloudBoardAuth(session);
  const by = `\`beachside board token revoke ${record.tokenId} --board ${record.board}\``;

  if (!auth)
    throw new CliError(
      "UNAUTHENTICATED",
      `token ${record.tokenId} is on the Beachside Cloud org board ${record.board}, and this CLI is not signed in`,
      `run \`beachside login\`, then ${by}`,
    );

  if (!sameOrg(hosted.tenant, auth.orgId))
    throw new CliError(
      "CONFLICT",
      `board ${record.board} at ${record.url} belongs to another Beachside Cloud org than the active one`,
      `switch to that org with \`beachside org use <slug>\`, then ${by}`,
    );

  // The active Cloud must serve this very board at the recorded URL: the same tenant on another
  // Beachside Cloud (a staging or custom URL) is not the issuer.
  let detail: CloudBoardDetail;

  try {
    detail = await showCloudBoard(session, auth, hosted.boardId);
  } catch (cause) {
    if (cause instanceof CloudBoardError && cause.reason === "board_not_found") return;

    throw cause;
  }

  if (detail.url.replace(/\/+$/, "") !== record.url.replace(/\/+$/, ""))
    throw new CliError(
      "CONFLICT",
      `token ${record.tokenId} was issued by the board at ${record.url}, and the active Beachside Cloud (${auth.url}) serves board ${record.board} at ${detail.url}`,
      `sign in to the Beachside Cloud that issued it, then ${by}`,
    );

  await revokeCloudBoardToken(session, auth, hosted.boardId, record.tokenId);
}

/**
 * Revoke a token by id on the board that issued it. The saved board must still be that board (a
 * re-created board under the same name has another URL); a token the board no longer knows counts
 * as revoked. Anything else is an error, never a silent success.
 */
export async function revokeBoardToken(
  session: Session,
  record: SandboxBoardRecord,
): Promise<void> {
  const hosted = hostedBoardUrl(record.url);

  if (hosted) return await revokeOrgBoardToken(session, record, hosted);

  const lib = await beachbar();
  const saved = (await selfHosted(session)).saved.get(record.board);

  if (!saved)
    throw new CliError(
      "NOT_FOUND",
      `no saved self-hosted board named ${record.board}, which issued token ${record.tokenId}`,
    );

  if (saved.url.replace(/\/+$/, "") !== record.url.replace(/\/+$/, ""))
    throw new CliError(
      "CONFLICT",
      `the saved board ${record.board} is not the board at ${record.url} that issued token ${record.tokenId}`,
    );

  try {
    await new lib.BoardClient(saved.url, await ownerToken(session, saved), null).revoke(
      record.tokenId,
    );
  } catch (cause) {
    if (cause instanceof lib.BoardError && cause.reason === "token_not_found") return;

    throw beachbarFailure(lib, cause, `revoking token ${record.tokenId} on board ${record.board}`);
  }
}

/** The note a cleanup prints when a board token could not be revoked. */
export function revokeNote(name: string, board: SandboxBoardRecord, cause: unknown): string {
  return `${name}: could not revoke board token ${board.tokenId} (${cause instanceof Error ? cause.message : String(cause)}); ${board.expiresAt ? `it expires ${board.expiresAt}` : "it does not expire"}. Revoke it with \`beachside board token revoke ${board.tokenId} --board ${board.board}\``;
}

/**
 * Revoke the board token a removed sandbox carried. Removal already happened, so a failure is a
 * note: the token keeps working until it expires.
 */
export async function revokeRecordedBoardToken(
  session: Session,
  record: SandboxRecord,
): Promise<void> {
  const board = record.board;

  if (!board || (board.expiresAt !== null && Date.parse(board.expiresAt) <= Date.now())) return;

  try {
    await revokeBoardToken(session, board);
  } catch (cause) {
    session.ctx.out.note(revokeNote(record.name, board, cause));
  }
}

/** What `show` prints about the recorded token. Never the token itself. */
export function boardLines(record: SandboxRecord): string[] {
  const board = record.board;

  if (!board) return [];

  return [
    `board     ${board.board} as ${board.agent} (${board.role}), token ${board.tokenId}, ${board.expiresAt ? `expires ${board.expiresAt}` : "no expiry"}`,
    `          env ${boardEnv.join(" ")}`,
  ];
}

/** Where the command word is: the first argument that is neither a flag nor a global flag's value. */
function wordIndex(args: readonly string[]): number {
  let index = 0;

  while (index < args.length && args[index]?.startsWith("-")) {
    index += valueFlags.has(args[index] ?? "") ? 2 : 1;
  }

  return index;
}

/** `tui [<board>]` names its board as a word; beachbar takes `--board <board>`. */
function tuiArguments(args: readonly string[], index: number): string[] {
  const named = args[index + 1];

  const board =
    named !== undefined && !named.startsWith("-") && named !== "navigate" ? named : undefined;

  return [
    ...args.slice(0, index),
    "tui",
    ...(board === undefined ? [] : ["--board", board]),
    ...args.slice(index + (board === undefined ? 1 : 2)),
  ];
}

/** beachbar's arguments for `beachside board <args>`: `set`, `guard`, `show`, `archive` are `board <word>`. */
export function beachbarArguments(args: readonly string[], json: boolean): string[] {
  const index = wordIndex(args);
  const first = args[index];

  const words =
    first !== undefined && boardActions.some((action) => action === first)
      ? [...args.slice(0, index), "board", ...args.slice(index)]
      : [...args];

  return json ? ["--json", ...words] : words;
}

/** The board and server a command names, and its arguments without them. */
type Target = { board?: string; server?: string; args: string[] };

/** Splits `--board`, `--server` (and `--name=value` forms) out of the arguments. */
function targetFlags(args: readonly string[]): Target {
  const found: Target = { args: [] };

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const name = arg === "--board" || arg === "--server" ? arg.slice(2) : undefined;
    const inline = /^--(board|server)=(.*)$/.exec(arg);

    if (name === "board" || name === "server") {
      const value = args[++index];

      if (value === undefined || value.startsWith("-")) throw usage(`--${name} needs a name`);
      found[name] = value;
    } else if (inline) {
      const key = inline[1] === "board" ? "board" : "server";

      if (!inline[2]) throw usage(`--${key} needs a name`);
      found[key] = inline[2];
    } else found.args.push(arg);
  }

  return found;
}

/** Settings every beachbar run gets: the command prefix, the tui theme, and no beachbar config. */
async function host(session: Session, watchScopeKey?: string) {
  const theme = (await selfHosted(session)).settings.tui?.theme ?? null;

  return {
    commandPrefix: "beachside board",
    config: {
      load: () => ({ servers: {}, boards: {}, currentBoard: null, watch: { theme } }),
    },
    ...(watchScopeKey !== undefined && { watchScopeKey }),
  };
}

/** beachbar's CLI in this process, with `env` as its environment. */
async function runBeachbar(
  session: Session,
  args: string[],
  env: Session["ctx"]["env"],
  watchScopeKey?: string,
): Promise<number> {
  const lib = await beachbar();

  return await lib.run(
    args,
    { ...env, BEACHBAR_CONFIG: undefined },
    {
      out: (text) => process.stdout.write(`${text}\n`),
      err: (text) => process.stderr.write(`${text}\n`),
      stdin: async () => {
        const parts: Uint8Array[] = [];

        for await (const chunk of session.ctx.stdin()) parts.push(chunk);

        return Buffer.concat(parts).toString("utf8");
      },
    },
    await host(session, watchScopeKey),
  );
}

/** beachbar's words that need no board, run as they are. */
const localWords = new Set(["help", "guide", "version", "schema", "skill", "integrations"]);

/** Words that act on one board with a board token: the agent's own board comes first. */
const boardOps = new Set([
  "status",
  "inbox",
  "read",
  "post",
  "reply",
  "dm",
  "wait",
  "tail",
  "search",
  "agents",
  "channel",
  "task",
  "delete",
  "tui",
  "doctor",
  "export",
  "mcp",
]);

/** Every word `beachside board` takes first. */
const knownWords = new Set([
  ...localWords,
  ...boardOps,
  ...boardActions,
  "server",
  "use",
  "ls",
  "board",
  "login",
  "completion",
  "create",
  "rm",
  "usage",
  "token",
  "join",
  "leave",
]);

/** Whether `tui` will draw interactively, so it needs OpenTUI (and, under Node, a relaunch). */
function interactiveTui(session: Session, args: readonly string[]): boolean {
  return (
    !args.includes("--once") &&
    session.ctx.env.TERM !== "dumb" &&
    process.stdout.isTTY === true &&
    process.stdin.isTTY === true
  );
}

/**
 * `beachside board ...`: one board CLI for Beachside Cloud org boards and self-hosted beachbar
 * Workers. See the comment at the top of this file for how the board is chosen.
 */
export async function boardCommand(session: Session, flags: Flags): Promise<number> {
  const given = [...flags.positionals, ...(flags.rest ? ["--", ...flags.rest] : [])];
  const json = session.ctx.out.json;

  if (!given.length) return await runBeachbar(session, ["help"], session.ctx.env);

  const at = wordIndex(given);
  const all = given[at] === "tui" ? tuiArguments(given, at) : given;
  const target = targetFlags(all);
  const args = target.args;
  const index = wordIndex(args);
  const word = args[index] ?? "";
  const second = args[index + 1];
  const env = session.ctx.env;

  // Words that need no board work whether or not a sign-in or server resolves.
  if (localWords.has(word) && !(word === "integrations" && second === "send-output"))
    return await runBeachbar(session, beachbarArguments(args, json), env);

  if (!knownWords.has(word))
    throw usage(`unknown board command: ${word}`, "list them with `beachside board help`");

  if (word === "server")
    return await serverCommand(session, [
      ...args.slice(index + 1),
      ...(target.server ? ["--server", target.server] : []),
    ]);

  if (word === "use") return await useCommand(session, args.slice(index + 1), target);

  if (word === "join" || word === "leave") {
    if (target.board || target.server) throw usage(`board ${word} takes no --board or --server`);

    const rest = [...args.slice(0, index), ...args.slice(index + 1)];

    return word === "join" ? await joinBoard(session, rest) : await leaveBoard(session, rest);
  }

  if (word === "ls" || (word === "board" && second === "saved"))
    return await listBoards(session, args.slice(index + (word === "ls" ? 1 : 2)), target.server);

  if (word === "login")
    throw new CliError(
      "UNSUPPORTED",
      "`beachside board login` is `beachside board server add` here",
      "run `beachside board server add <name> --url <origin> --admin-key <ref|->`",
    );

  if (word === "completion")
    throw usage(
      "`beachside completion <shell>` completes every beachside command, boards included",
    );

  if (word === "tui" && second === "navigate") return await navigateTui(session, args, target);

  // An agent's own board: BEACHBAR_URL and BEACHBAR_TOKEN, unless the command names another.
  const mintsForAgent = word === "mcp" && second !== undefined && !second.startsWith("-");

  // A token saved with `board join` comes first: --board names it outright.
  const joined =
    boardOps.has(word) && !mintsForAgent && !target.server
      ? await joinedBoard(session, target.board)
      : null;

  if (joined)
    return await runBeachbar(session, beachbarArguments(args, json), {
      ...env,
      BEACHBAR_URL: joined.url,
      BEACHBAR_TOKEN: joined.token,
      BEACHBAR_BOARD: undefined,
    });

  if (
    boardOps.has(word) &&
    !mintsForAgent &&
    !target.board &&
    !target.server &&
    env.BEACHBAR_URL &&
    env.BEACHBAR_TOKEN
  )
    return await runBeachbar(session, beachbarArguments(args, json), {
      ...env,
      BEACHBAR_BOARD: undefined,
    });

  const backend = await resolveBackend(session, target.server);

  if (backend.kind === "cloud")
    return await orgBoardCommand(session, backend.auth, args, target.board);

  return await selfHostedCommand(session, backend, args, target.board);
}

/** `board use cloud | --server <name> | <board> [--server <name>]`. */
async function useCommand(
  session: Session,
  rest: readonly string[],
  target: Target,
): Promise<number> {
  const name = rest[0] ?? target.board;

  if (rest.length > 1) throw usage("board use takes one name: cloud, or a board");

  if (name === CLOUD && !target.server) return await useBackend(session, CLOUD, undefined);

  if (name === undefined) {
    if (!target.server)
      throw usage(
        "board use needs a board, `cloud`, or --server <name>",
        "for example `beachside board use api-backend` or `beachside board use --server local`",
      );

    return await useBackend(session, target.server, undefined);
  }

  if (!boardName.test(name))
    throw usage(`${name} is not a board name: 1-48 lowercase letters, digits or '-'`);

  const backend = await resolveBackend(session, target.server);

  // The board must exist where it will be used, so a typo fails now and not on the next command.
  if (backend.kind === "cloud") await showCloudBoard(session, backend.auth, name);
  else await savedBoard(session, backend, name);

  // Save where the board was found, so the next command resolves to the same backend.
  const local = await selfHosted(session);
  const savedOn = local.saved.get(name)?.server;

  const home =
    backend.kind === "cloud"
      ? target.server
      : (backend.server?.name ?? (savedOn && local.servers.has(savedOn) ? savedOn : undefined));

  return await useBackend(session, home, name);
}

type BoardRow = {
  name: string;
  source: string;
  id: string;
  state: "active" | "archived" | "saved" | "joined";
  current: boolean;
  url?: string;
  agent?: string;
  messages?: number;
  reads?: number;
};

/**
 * `board ls`: the Cloud org's boards (when signed in) and the self-hosted boards saved here, with
 * the server each is on. `--server <name>` lists every board on that server instead.
 */
async function listBoards(
  session: Session,
  rest: readonly string[],
  server?: string,
): Promise<number> {
  if (rest.length) throw usage("board ls takes no arguments");
  const local = await selfHosted(session);
  const backend = await resolveBackend(session, server);

  const current = await chosenBoard(
    session,
    undefined,
    backend ?? { kind: "server", server: null, explicit: false },
  );

  const rows: BoardRow[] = [];
  const notes: string[] = [];

  const onCloud = backend?.kind === "cloud";
  const serverName = backend?.kind === "server" ? backend.server?.name : undefined;

  if (server && server !== CLOUD) {
    const lib = await beachbar();
    const chosen = local.servers.get(server)!;
    const admin = new lib.AdminClient(chosen.url, await adminKey(session, chosen));
    let boards: Awaited<ReturnType<typeof admin.list>>;

    try {
      boards = await admin.list();
    } catch (cause) {
      throw beachbarFailure(lib, cause, `listing boards on ${server}`);
    }

    for (const board of boards) {
      const saved = local.saved.get(board.name);

      rows.push({
        name: board.name,
        source: server,
        id: board.id,
        state: board.archivedAt === null ? "active" : "archived",
        current: current === board.name && saved?.server === server,
        ...(saved && { url: saved.url, agent: saved.agent }),
      });
    }
  } else {
    // Signed in without a usable org is an error here too, never a quiet self-hosted list.
    const auth = await cloudBoardAuth(session);

    if (auth) {
      const overview = await listCloudBoards(session, auth);

      for (const board of overview.boards)
        rows.push({
          name: board.name,
          source: CLOUD,
          id: board.id,
          state: board.archivedAt === null ? "active" : "archived",
          current: onCloud && current === board.name,
          messages: board.messages,
          reads: board.reads,
        });
    }

    for (const saved of server === CLOUD
      ? []
      : [...local.saved.values()].sort((a, b) => a.name.localeCompare(b.name)))
      rows.push({
        name: saved.name,
        source: saved.server,
        id: saved.id,
        state: "saved",
        current: !onCloud && current === saved.name && (!serverName || saved.server === serverName),
        url: saved.url,
        agent: saved.agent,
      });
  }

  if (server === undefined)
    for (const [name, joined] of Object.entries(local.settings.joined ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    ))
      rows.push({
        name,
        source: "joined",
        id: joined.board,
        state: "joined",
        current: false,
        url: joined.url,
        agent: joined.agent,
      });

  const note = legacyNote(local);

  if (note) notes.push(note);

  session.ctx.out.success(
    { boards: rows },
    [
      rows.length
        ? renderRows([
            ["SOURCE", "NAME", "ID", "STATE", ""],
            ...rows.map((row) => [
              row.source,
              row.name,
              row.id,
              row.state,
              row.current ? "current" : "",
            ]),
          ])
        : "no boards; create one with `beachside board create <name>` (add --server <name> for a self-hosted Worker)",
      ...notes.map((line) => `note: ${line}`),
    ].join("\n"),
  );

  return 0;
}

/**
 * `tui navigate <rex-block-id>...`: points a running tui at a thread or view. It never mints a
 * token: on Cloud it reads the board's URL and your name, which is how Cloud tuis are told apart.
 */
async function navigateTui(
  session: Session,
  args: readonly string[],
  target: Target,
): Promise<number> {
  const env = session.ctx.env;
  const json = session.ctx.out.json;

  if (!target.board && !target.server && env.BEACHBAR_URL && env.BEACHBAR_TOKEN)
    return await runBeachbar(session, beachbarArguments(args, json), env);

  const backend = await resolveBackend(session, target.server);
  const board = needBoard(await chosenBoard(session, target.board, backend), "tui navigate");

  if (backend.kind === "cloud") {
    const detail = await showCloudBoard(session, backend.auth, board);

    return await runBeachbar(
      session,
      beachbarArguments(args, json),
      // The token is never sent: navigation only reaches tuis on this machine.
      { ...env, BEACHBAR_URL: detail.url, BEACHBAR_TOKEN: "-", BEACHBAR_BOARD: undefined },
      `cloud:${detail.me.name}`,
    );
  }

  const saved = await savedBoard(session, backend, board);

  // As on Cloud, the owner token stays here: navigation only reaches tuis on this machine.
  return await runBeachbar(
    session,
    beachbarArguments(args, json),
    { ...env, BEACHBAR_URL: saved.url, BEACHBAR_TOKEN: "-", BEACHBAR_BOARD: undefined },
    savedScope(saved),
  );
}

/** The tui scope of a saved board, the same for `tui` and `tui navigate` whatever the token. */
function savedScope(saved: SavedBoard): string {
  return `server:${saved.server}:${saved.agent}`;
}

/** Self-hosted words the admin key answers. */
const adminWords = new Set(["show", "archive", "usage"]);

/**
 * `beachside board ...` on a self-hosted server: `create` and `rm` keep beachside.json in step,
 * `show`, `archive` and `usage` use the server's admin key, and the rest use the saved board's
 * owner token. With nothing configured, an agent's BEACHBAR_URL and BEACHBAR_TOKEN still work.
 */
async function selfHostedCommand(
  session: Session,
  backend: Extract<Backend, { kind: "server" }>,
  args: readonly string[],
  boardFlag: string | undefined,
): Promise<number> {
  const env = session.ctx.env;
  const json = session.ctx.out.json;
  const index = wordIndex(args);
  const word = args[index] ?? "";
  const rest = [...args.slice(0, index), ...args.slice(index + 1)];

  if (word === "create" || word === "rm") {
    const parsed = parseStrict(
      rest,
      word,
      word === "rm"
        ? { yes: { type: "boolean" } }
        : { as: { type: "string" }, use: { type: "boolean" }, store: { type: "string" } },
    );

    const name = needBoard(parsed.positionals[0] ?? boardFlag, word);
    const server = await boardServer(session, backend, name, word);

    if (word === "rm") {
      if (!parsed.values.yes)
        throw usage(`this deletes ${name} and everything on it for good; add --yes to confirm`);
      await removeSelfHostedBoard(session, server, name);
      session.ctx.out.success(
        { deleted: name, server: server.name },
        `deleted ${name} on ${server.name}`,
      );

      return 0;
    }

    const owner = z.string().optional().parse(parsed.values.as) ?? "owner";

    if (!agentName.test(owner))
      throw usage("--as takes 1-48 lowercase letters, digits, '.', '_' or '-'");

    const created = await createSelfHostedBoard(
      session,
      server,
      name,
      owner,
      parsed.values.use === true,
      storeOption(z.string().optional().parse(parsed.values.store)),
    );

    session.ctx.out.success(
      { name, server: server.name, ...created },
      [
        `created board ${name} (${created.id}) on ${server.name}; you are ${created.agent}, and the owner token is saved${created.current ? "; it is the default board" : ""}`,
        `next: beachside create --board ${name}${created.current ? "" : ` (with \`beachside board use ${name} --server ${server.name}\`)`}`,
        `      beachside board tui ${name}${created.current ? "" : ` --server ${server.name}`}`,
      ].join("\n"),
    );

    return 0;
  }

  if (adminWords.has(word)) {
    if (!backend.server && env.BEACHBAR_ADMIN_URL && env.BEACHBAR_ADMIN_KEY)
      return await runBeachbar(session, beachbarArguments(args, json), env);

    const server = needSelfHostedServer(backend, word);
    const next = args[index + 1];
    const positional = next !== undefined && !next.startsWith("-") ? next : undefined;

    const words =
      word === "usage"
        ? [...args]
        : [
            ...args.slice(0, index),
            word,
            needBoard(positional ?? boardFlag, word),
            ...args.slice(index + (positional ? 2 : 1)),
          ];

    return await runBeachbar(session, beachbarArguments(words, json), {
      ...env,
      BEACHBAR_ADMIN_URL: server.url,
      BEACHBAR_ADMIN_KEY: await adminKey(session, server),
      BEACHBAR_URL: undefined,
      BEACHBAR_TOKEN: undefined,
    });
  }

  const board = await chosenBoard(session, boardFlag, backend);

  if (!board) {
    // Nothing configured, but the agent's own board is in the environment.
    if (env.BEACHBAR_URL && env.BEACHBAR_TOKEN)
      return await runBeachbar(session, beachbarArguments(args, json), env);

    throw new CliError(
      "UNAUTHENTICATED",
      "No board is chosen here",
      "inside a sandbox, set BEACHBAR_URL and BEACHBAR_TOKEN; otherwise pass --board <name>, run `beachside board use <name>`, or `beachside login` for your org's boards",
    );
  }

  const saved = await savedBoard(session, backend, board);

  return await runBeachbar(
    session,
    beachbarArguments(args, json),
    {
      ...env,
      BEACHBAR_URL: saved.url,
      BEACHBAR_TOKEN: await ownerToken(session, saved),
      BEACHBAR_BOARD: undefined,
    },
    savedScope(saved),
  );
}

/** The server a command on `name` goes to: the chosen one, else the one the board is saved on. */
async function boardServer(
  session: Session,
  backend: Extract<Backend, { kind: "server" }>,
  name: string,
  command: string,
): Promise<BoardServer> {
  if (!backend.server) {
    const local = await selfHosted(session);
    const home = local.servers.get(local.saved.get(name)?.server ?? "");

    if (home) return home;
  }

  return needSelfHostedServer(backend, command);
}

function needSelfHostedServer(
  backend: Extract<Backend, { kind: "server" }>,
  command: string,
): BoardServer {
  if (!backend.server)
    throw new CliError(
      "UNAUTHENTICATED",
      `\`beachside board ${command}\` needs Beachside Cloud or a self-hosted beachbar server, and neither is set up`,
      "run `beachside login`, or `beachside board server add <name> --url <origin> --admin-key <ref|->`",
    );

  return backend.server;
}

/** beachbar's words with no org board equivalent, and why. */
const unsupportedWords = new Map([
  ["token renew", "Beachside Cloud has no API to renew a token; mint a new one and revoke the old"],
]);

const guardModes = ["off", "report", "enforce"] as const;

const guardChecks = new Set(["secret", "injection"]);

/** `--stale 30m`, `--stale 30` or `--stale off`, in whole minutes as the board keeps them. */
function staleMinutes(value: string): number {
  if (value === "off") return 0;

  const minutes = Math.round(
    parseDuration(/^\d+$/.test(value) ? `${value}m` : value, "stale") / 60,
  );

  if (minutes < 1 || minutes > 10_080) throw usage("--stale takes 1m to 7d, or off");

  return minutes;
}

function settingsLines(board: string, settings: CloudBoardSettings): string {
  const { guard } = settings;

  return [
    `${board} settings`,
    `takeover of stale tasks: ${settings.staleMinutes ? `after ${settings.staleMinutes} min` : "off"}`,
    `workers may add tasks: ${settings.workerTasks ? "yes" : "no"}`,
    `content guard: ${guard.mode}${guard.mode === "off" ? "" : ` (${guard.checks.join(", ")}, threshold ${guard.threshold}, on error ${guard.onError})`}`,
  ].join("\n");
}

function needBoard(board: string | undefined, command: string): string {
  if (!board)
    throw usage(
      `\`beachside board ${command}\` needs a board`,
      "name one with --board <name> or `beachside board use <name>` (see `beachside board ls`)",
    );

  if (!boardName.test(board) && !/^b_[a-z0-9]+$/.test(board))
    throw usage(`${board} is not a board name: 1-48 lowercase letters, digits or '-'`);

  return board;
}

/** The command's own flags, strictly: a self-hosted flag is an error, not ignored. */
function parse<const T extends Record<string, { type: "string" | "boolean" }>>(
  args: readonly string[],
  command: string,
  options: T,
) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
  } catch (cause) {
    const known = Object.keys(options).map((flag) => `--${flag}`);

    throw usage(
      `${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)} (\`beachside board ${command}\` on an org board)`,
      known.length ? `it accepts ${known.join(" ")}` : "it takes no flags",
    );
  }
}

function time(ms: number | null): string {
  return ms === null ? "never" : new Date(ms).toISOString();
}

function tokenRows(tokens: CloudBoardToken[]): string {
  if (!tokens.length) return "no tokens";

  return renderRows([
    ["ID", "AGENT", "ROLE", "EXPIRES", "STATE"],
    ...tokens.map((token) => [
      token.id,
      token.agent,
      token.role,
      time(token.expiresAt),
      token.revokedAt !== null
        ? "revoked"
        : token.expiresAt !== null && token.expiresAt <= Date.now()
          ? "expired"
          : "live",
    ]),
  ]);
}

function limit(used: number, max: number | null | undefined): string {
  return max === null || max === undefined ? `${used}` : `${used} of ${max}`;
}

/** An agent token request from `--role` and `--ttl`, checked here so a refusal is a usage error. */
function agentMint(
  agent: string | undefined,
  role: string | undefined,
  ttl: string | undefined,
): Extract<CloudMintRequest, { kind: "agent" }> {
  if (!agent || !agentName.test(agent) || agent.startsWith("u."))
    throw usage(
      "give an agent name: 1-48 lowercase letters, digits, '.', '_' or '-', not starting with u.",
    );
  const chosen = role ?? "worker";

  if (!boardRoles.some((entry) => entry === chosen))
    throw usage(`--role ${chosen} is not an agent role`, `use one of ${boardRoles.join(", ")}`);

  if (ttl === "never")
    throw usage("org board tokens always expire", "pick a duration from 60s to 366d");
  const ttlSeconds = ttl === undefined ? undefined : parseDuration(ttl, "ttl");

  if (ttlSeconds !== undefined && (ttlSeconds < minTtlSeconds || ttlSeconds > maxTtlSeconds))
    throw usage("--ttl must be between 60s and 366d for a board token");

  return { kind: "agent", agent, role: chosen, ...(ttlSeconds !== undefined && { ttlSeconds }) };
}

/**
 * `beachside board ...` on the org's hosted boards. Management words go to the cloud API; `tui`
 * and beachbar's agent commands run as the signed-in person with a short session token that is
 * revoked when the command ends. `mcp <agent>` mints that agent a token and prints its config.
 */
export async function orgBoardCommand(
  session: Session,
  auth: CloudBoardAuth,
  args: readonly string[],
  boardFlag?: string,
): Promise<number> {
  const { out } = session.ctx;
  const index = wordIndex(args);
  const word = args[index];
  const second = args[index + 1];
  const pair = word === "token" && second !== undefined ? `token ${second}` : word;
  const backend: Backend = { kind: "cloud", auth };
  const defaultBoard = await chosenBoard(session, boardFlag, backend);

  const why = unsupportedWords.get(pair ?? "");

  if (why)
    throw new CliError(
      "UNSUPPORTED",
      `\`beachside board ${pair}\` has no equivalent for Beachside Cloud org boards: ${why}`,
      "pass --server <name> to use a self-hosted beachbar board",
    );

  // The words after the command word (and `token`'s action), with any flags before it.
  const rest = [...args.slice(0, index), ...args.slice(index + (word === "token" ? 2 : 1))];

  switch (pair) {
    case "usage": {
      parse(rest, "usage", {});
      const summary = await cloudBoardsUsage(session, auth);
      const totals = summary.usage?.totals ?? { messages: 0, reads: 0, guardChecks: 0 };
      const period = summary.usage?.period;

      out.success(
        summary,
        [
          `plan         ${summary.tier ?? "custom"}`,
          `messages     ${limit(totals.messages, summary.plan?.messages)}`,
          `reads        ${limit(totals.reads, summary.plan?.reads)}`,
          `guard checks ${limit(totals.guardChecks, summary.plan?.guardChecks)}`,
          ...(period ? [`period       ${time(period.startsAt)} to ${time(period.endsAt)}`] : []),
        ].join("\n"),
      );

      return 0;
    }

    case "create":
    case "show":
    case "archive":
    case "rm": {
      const parsed = parse(rest, pair, pair === "rm" ? { yes: { type: "boolean" } } : {});

      const board = needBoard(
        parsed.positionals[0] ?? (pair === "create" ? boardFlag : defaultBoard),
        pair,
      );

      if (pair === "create") {
        const created = await createCloudBoard(session, auth, board);

        out.success(
          created,
          `created board ${created.name} (${created.id}) in your org\nnext: beachside create --board ${created.name}\n      beachside board tui ${created.name}`,
        );
      } else if (pair === "show") {
        const detail = await showCloudBoard(session, auth, board);

        out.success(
          detail,
          [
            `${detail.board.name} · ${detail.board.id}${detail.board.archivedAt === null ? "" : " · archived"}`,
            `url    ${detail.url}`,
            `you    ${detail.me.name} (${detail.me.role})`,
            ...(detail.people.length
              ? [`people ${detail.people.map((person) => person.name).join(", ")}`]
              : []),
          ].join("\n"),
        );
      } else if (pair === "archive") {
        const archived = await archiveCloudBoard(session, auth, board);

        out.success(archived, `archived ${archived.name}`);
      } else {
        if (!parsed.values.yes)
          throw usage(`this deletes ${board} and everything on it for good; add --yes to confirm`);
        await deleteCloudBoard(session, auth, board);
        out.success({ deleted: board }, `deleted ${board}`);
      }

      return 0;
    }

    case "set": {
      const parsed = parse(rest, pair, {
        stale: { type: "string" },
        "worker-tasks": { type: "string" },
      });

      const board = needBoard(defaultBoard, pair);
      const stale = parsed.values.stale;
      const workerTasks = parsed.values["worker-tasks"];

      if (stale === undefined && workerTasks === undefined)
        throw usage("board set needs --stale <minutes>m|off or --worker-tasks on|off");

      if (workerTasks !== undefined && workerTasks !== "on" && workerTasks !== "off")
        throw usage("--worker-tasks takes on or off");

      const saved = await saveCloudBoardSettings(session, auth, board, {
        ...(stale !== undefined && { staleMinutes: staleMinutes(stale) }),
        ...(workerTasks !== undefined && { workerTasks: workerTasks === "on" }),
      });

      out.success(saved, settingsLines(board, saved));

      return 0;
    }

    case "guard": {
      const parsed = parse(rest, pair, {
        checks: { type: "string" },
        threshold: { type: "string" },
        "on-error": { type: "string" },
      });

      const board = needBoard(defaultBoard, pair);
      const mode = guardModes.find((entry) => entry === parsed.positionals[0]);

      if (parsed.positionals[0] !== undefined && !mode)
        throw usage("board guard takes off, report or enforce");

      const checks = parsed.values.checks?.split(",").map((entry) => entry.trim());

      if (checks && (!checks.length || checks.some((entry) => !guardChecks.has(entry))))
        throw usage("--checks takes secret, injection or both, comma-separated");

      const threshold =
        parsed.values.threshold === undefined ? undefined : Number(parsed.values.threshold);

      if (threshold !== undefined && !(threshold >= 0.01 && threshold <= 1))
        throw usage("--threshold takes a number from 0.01 to 1");

      const onError = parsed.values["on-error"];

      if (onError !== undefined && onError !== "allow" && onError !== "block")
        throw usage("--on-error takes allow or block");

      const saved = await saveCloudBoardSettings(session, auth, board, {
        guard: {
          ...(mode && { mode }),
          ...(checks && { checks: z.array(z.enum(["secret", "injection"])).parse(checks) }),
          ...(threshold !== undefined && { threshold }),
          ...(onError && { onError }),
        },
      });

      out.success(saved.guard, settingsLines(board, saved));

      return 0;
    }

    case "token ls": {
      parse(rest, pair, {});
      const board = needBoard(defaultBoard, pair);
      const tokens = await listCloudBoardTokens(session, auth, board);

      out.success(tokens, tokenRows(tokens));

      return 0;
    }

    case "token revoke": {
      const parsed = parse(rest, pair, {});
      const board = needBoard(defaultBoard, pair);
      const id = parsed.positionals[0];

      if (!id)
        throw usage(
          "give a token id",
          `list them with \`beachside board token ls --board ${board}\``,
        );
      const revoked = await revokeCloudBoardToken(session, auth, board, id);

      if (!revoked)
        throw new CliError(
          "NOT_FOUND",
          `board ${board} has no token ${id}`,
          `list them with \`beachside board token ls --board ${board}\``,
        );
      out.success(revoked, `revoked ${revoked.id} (${revoked.agent})`);

      return 0;
    }

    case "token mint": {
      const parsed = parse(rest, pair, { role: { type: "string" }, ttl: { type: "string" } });
      const board = needBoard(defaultBoard, pair);

      const request = agentMint(parsed.positionals[0], parsed.values.role, parsed.values.ttl);
      const minted = await mintCloudBoardToken(session, auth, board, request, { printed: true });

      // Shown once, on purpose: this is the command that hands a token out.
      out.success(
        minted,
        [
          `# ${minted.agent} (${minted.role}), token ${minted.id}, expires ${time(minted.expiresAt)}. Shown once; give it to that agent only.`,
          `export BEACHBAR_URL=${minted.url}`,
          `export BEACHBAR_TOKEN=${minted.token}`,
        ].join("\n"),
      );

      return 0;
    }

    case "mcp": {
      const parsed = parse(rest, pair, { role: { type: "string" }, ttl: { type: "string" } });
      const board = needBoard(defaultBoard, pair);
      const lib = await beachbar();
      const agent = parsed.positionals[0];

      if (agent === undefined) {
        if (parsed.values.role !== undefined || parsed.values.ttl !== undefined)
          throw usage(
            "--role and --ttl need an agent name",
            "beachside board mcp <agent> --role worker",
          );

        const setup = lib.mcpSetup((await showCloudBoard(session, auth, board)).url, null);

        out.success(
          setup,
          `${lib.mcpText(setup)}\nnext: beachside board mcp <agent> --board ${board}   (mint a token for one agent and print its config)`,
        );

        return 0;
      }

      const request = agentMint(agent, parsed.values.role, parsed.values.ttl);
      const minted = await mintCloudBoardToken(session, auth, board, request, { printed: true });
      const role = lib.ROLES.find((entry) => entry === minted.role) ?? "worker";
      const setup = lib.mcpSetup(minted.url, { ...minted, role });

      // Shown once, on purpose, like `token mint`: the config carries the agent's token.
      out.success(
        setup,
        `${lib.mcpText(setup)}\nnext: beachside board token revoke ${minted.id} --board ${board}   (when the agent is done)`,
      );

      return 0;
    }

    default:
      return await asPerson(session, auth, args, index, defaultBoard);
  }
}

/**
 * beachbar's agent commands and `tui` on an org board, as the signed-in person: a 12-hour session
 * token from Beachside Cloud goes to beachbar in its environment only, and is revoked when the
 * command ends. Under Node the interactive tui restarts with `--experimental-ffi` first, so the
 * token is minted once, in the process that uses it.
 */
async function asPerson(
  session: Session,
  auth: CloudBoardAuth,
  args: readonly string[],
  index: number,
  named: string | undefined,
): Promise<number> {
  const word = args[index] ?? "";
  const tui = word === "tui";
  const { env } = session.ctx;
  const board = needBoard(named, word);

  if (!auth.person)
    throw new CliError(
      "FORBIDDEN",
      `\`beachside board ${word}\` acts on board ${board} as you, and BEACHSIDE_TOKEN or a GitHub Actions workflow is not a person`,
      `mint an agent token with \`beachside board token mint <agent> --board ${board}\` and set BEACHBAR_URL and BEACHBAR_TOKEN, or sign in with \`beachside login\``,
    );

  if (tui && interactiveTui(session, args)) {
    const lib = await beachbar();
    const relaunched = await lib.relaunchForFfi(env);

    if (relaunched !== null) return relaunched;
  }

  const human = await mintCloudBoardToken(session, auth, board, { kind: "human" });

  try {
    return await runBeachbar(
      session,
      session.ctx.out.json ? ["--json", ...args] : [...args],
      { ...env, BEACHBAR_URL: human.url, BEACHBAR_TOKEN: human.token, BEACHBAR_BOARD: undefined },
      `cloud:${human.agent}`,
    );
  } finally {
    await revokeCloudBoardToken(session, auth, board, human.id, { detached: true }).catch((cause) =>
      session.ctx.out.note(
        `could not revoke your board session token ${human.id} (${cause instanceof Error ? cause.message : String(cause)}); it expires ${time(human.expiresAt)}`,
      ),
    );
  }
}
