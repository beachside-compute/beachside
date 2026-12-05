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
  type CloudBoardDetail,
  type CloudBoardToken,
} from "./board-cloud";
import { cloudBoardAuth, type CloudBoardAuth } from "./cloud";
import type { Flags } from "./commands";
import { CliError, registerSecret, usage } from "./output";
import { renderRows } from "./profiles";
import type { Session } from "./session";
import type { SandboxBoardRecord, SandboxRecord } from "./store";
import { parseDuration } from "./units";

/**
 * `beachside board ...` and `create --board` have two homes. Signed in to Beachside Cloud, they use
 * the org's hosted boards through the cloud API, with nothing saved to disk. Signed out, they use
 * beachbar's library, which reads the owner's beachbar config, so self-hosted boards and owner
 * tokens stay in one place: `~/.config/beachbar/config.json`.
 */

/** beachbar's board-management words; `beachside board create x` is `beachbar board create x`. */
const boardActions = ["create", "ls", "show", "use", "archive", "rm", "set", "guard"] as const;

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
};

/** `--board`, `--board-role`, `--board-agent`, `--board-ttl` from create, or null without --board. */
export function boardRequest(
  flags: Flags,
  lifetimeSeconds: number | undefined,
): BoardRequest | null {
  const board = flags.string("board");
  const related = ["board-role", "board-agent", "board-ttl"].find((name) => flags.has(name));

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
  };
}

type Beachbar = typeof import("@beachside/beachbar");

type BoardFailure = InstanceType<Beachbar["BoardError"]>;

/** beachbar's library, loaded only by the commands that use a board. */
async function beachbar(): Promise<Beachbar> {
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
function failed(lib: Beachbar, cause: unknown, what: string): CliError {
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

/**
 * True when the board answered with an error, so the write did not happen. beachbar reports
 * anything without a clear answer (unreachable, a garbled reply, a dropped socket) as UNAVAILABLE.
 */
function rejected(lib: Beachbar, cause: unknown): cause is BoardFailure {
  return cause instanceof lib.BoardError && cause.code !== "UNAVAILABLE";
}

export type AcquiredBoardToken = {
  env: Record<(typeof boardEnv)[number], string>;
  record: SandboxBoardRecord;
};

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

  const auth = await cloudBoardAuth(session);

  if (auth) return await mintOrgBoardToken(session, auth, request, agent);

  const lib = await beachbar();
  const what = `minting a token on board ${request.board}`;

  let opened: ReturnType<Beachbar["openSavedBoard"]>;

  try {
    opened = lib.openSavedBoard(session.ctx.env, request.board);
  } catch (cause) {
    throw failed(lib, cause, what);
  }

  let minted: Awaited<ReturnType<typeof opened.client.mint>>;

  try {
    minted = await opened.client.mint(agent, request.role, request.ttlSeconds);
  } catch (cause) {
    if (rejected(lib, cause)) throw failed(lib, cause, what);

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

  const url = opened.saved.url;

  return {
    env: { BEACHBAR_URL: url, BEACHBAR_TOKEN: minted.token },
    record: {
      board: request.board,
      url,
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

  const minted = await mintCloudBoardToken(session, auth, request.board, {
    kind: "agent",
    agent,
    role: request.role,
    ttlSeconds: request.ttlSeconds,
  });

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
 * in another org, or while signed in, is never revoked through beachbar's config.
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
  let opened: ReturnType<Beachbar["openSavedBoard"]>;

  try {
    opened = lib.openSavedBoard(session.ctx.env, record.board);
  } catch (cause) {
    throw failed(lib, cause, `finding board ${record.board}`);
  }

  if (opened.saved.url.replace(/\/+$/, "") !== record.url.replace(/\/+$/, ""))
    throw new CliError(
      "CONFLICT",
      `the saved board ${record.board} is not the board at ${record.url} that issued token ${record.tokenId}`,
    );

  try {
    await opened.client.revoke(record.tokenId);
  } catch (cause) {
    if (cause instanceof lib.BoardError && cause.reason === "token_not_found") return;

    throw failed(lib, cause, `revoking token ${record.tokenId} on board ${record.board}`);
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

/**
 * `tui [<board>]` is beachbar's `watch`, the board's terminal UI; a board named after it becomes
 * `--board <board>`.
 */
function tuiArguments(args: readonly string[], index: number): string[] {
  const named = args[index + 1];
  const board = named !== undefined && !named.startsWith("-") ? named : undefined;

  return [
    ...args.slice(0, index),
    "watch",
    ...(board === undefined ? [] : ["--board", board]),
    ...args.slice(index + (board === undefined ? 1 : 2)),
  ];
}

/** beachbar's arguments for `beachside board <args>`. */
export function beachbarArguments(args: readonly string[], json: boolean): string[] {
  const index = wordIndex(args);
  const first = args[index];

  const words =
    first === "tui"
      ? tuiArguments(args, index)
      : first !== undefined && boardActions.some((action) => action === first)
        ? [...args.slice(0, index), "board", ...args.slice(index)]
        : [...args];

  return json ? ["--json", ...words] : words;
}

/** beachbar's CLI in this process, with `env` as its environment. */
async function runBeachbar(
  session: Session,
  args: string[],
  env: Session["ctx"]["env"],
): Promise<number> {
  const lib = await beachbar();

  return await lib.run(args, env, {
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
    stdin: async () => {
      const parts: Uint8Array[] = [];

      for await (const chunk of session.ctx.stdin()) parts.push(chunk);

      return Buffer.concat(parts).toString("utf8");
    },
  });
}

/**
 * `beachside board ...`. Signed in to Beachside Cloud, it works on the org's boards (see
 * `orgBoardCommand`). Signed out, it runs beachbar's own CLI in this process with the same
 * arguments, so the board's commands, help and `watch` work unchanged. Board management words
 * (`create`, `ls`, `guard`, ...) are `beachbar board <word>`, `tui` is `watch`, and everything else
 * is passed as it is.
 */
export async function boardCommand(session: Session, flags: Flags): Promise<number> {
  if (!flags.positionals.length) return await runBeachbar(session, ["help"], session.ctx.env);

  // Help and the other words that need no board work whether or not the sign-in resolves.
  if (localWords.has(flags.positionals[wordIndex(flags.positionals)] ?? ""))
    return await runBeachbar(
      session,
      beachbarArguments(flags.positionals, session.ctx.out.json),
      session.ctx.env,
    );

  const auth = await cloudBoardAuth(session);

  if (auth) return await orgBoardCommand(session, auth, flags.positionals);

  if (flags.positionals[wordIndex(flags.positionals)] === "usage")
    throw new CliError(
      "UNSUPPORTED",
      "`beachside board usage` reports a Beachside Cloud org's board usage, and this CLI is not signed in",
      "run `beachside login` to use your org's boards",
    );

  return await runBeachbar(
    session,
    beachbarArguments(flags.positionals, session.ctx.out.json),
    session.ctx.env,
  );
}

/** beachbar's words that need no board, run as they are. */
const localWords = new Set(["help", "guide", "version", "schema"]);

/** beachbar's words with no org board equivalent, and why. */
const unsupportedWords = new Map([
  [
    "use",
    "org boards are not saved on this machine; name one with --board <name> or BEACHBAR_BOARD",
  ],
  ["login", "org boards use your Beachside Cloud sign-in, not a beachbar server's admin key"],
  [
    "mcp",
    "it would save a board token on this machine; mint one with `beachside board token mint`",
  ],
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

/** The org board a command names: `--board`, else BEACHBAR_BOARD. */
function namedBoard(session: Session, flag: string | undefined): string | undefined {
  return flag || session.ctx.env.BEACHBAR_BOARD || undefined;
}

function needBoard(board: string | undefined, command: string): string {
  if (!board)
    throw usage(
      `\`beachside board ${command}\` needs a board`,
      "name one of your org's boards with --board <name> (see `beachside board ls`)",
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

/**
 * `beachside board ...` signed in: the org's hosted boards. Management words go to the cloud API;
 * `tui` and beachbar's agent commands run as the signed-in person with a short session token that
 * is revoked when the command ends. Words with no hosted equivalent fail and say so.
 */
export async function orgBoardCommand(
  session: Session,
  auth: CloudBoardAuth,
  args: readonly string[],
): Promise<number> {
  const { out } = session.ctx;
  const index = wordIndex(args);
  const word = args[index];
  const second = args[index + 1];
  const pair = word === "token" && second !== undefined ? `token ${second}` : word;

  if (word === undefined || localWords.has(word))
    return await runBeachbar(session, beachbarArguments(args, out.json), session.ctx.env);

  const why = unsupportedWords.get(pair ?? "") ?? unsupportedWords.get(word);

  if (why)
    throw new CliError(
      "UNSUPPORTED",
      `\`beachside board ${pair}\` has no equivalent for Beachside Cloud org boards: ${why}`,
      "run `beachside logout` to use self-hosted beachbar boards from your beachbar config",
    );

  // The words after the command word (and `token`'s action), with any flags before it.
  const rest = [...args.slice(0, index), ...args.slice(index + (word === "token" ? 2 : 1))];

  switch (pair) {
    case "ls": {
      parse(rest, "ls", {});
      const overview = await listCloudBoards(session, auth);

      out.success(
        overview,
        overview.boards.length
          ? renderRows([
              ["NAME", "ID", "STATE", "MESSAGES", "READS"],
              ...overview.boards.map((board) => [
                board.name,
                board.id,
                board.archivedAt === null ? "active" : "archived",
                String(board.messages),
                String(board.reads),
              ]),
            ])
          : "no boards in this org; create one with `beachside board create <name>`",
      );

      return 0;
    }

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
      const parsed = parse(
        rest,
        pair,
        pair === "rm"
          ? { board: { type: "string" }, yes: { type: "boolean" } }
          : { board: { type: "string" } },
      );

      const board = needBoard(
        parsed.positionals[0] ??
          namedBoard(session, z.string().optional().parse(parsed.values.board)),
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
        board: { type: "string" },
        stale: { type: "string" },
        "worker-tasks": { type: "string" },
      });

      const board = needBoard(namedBoard(session, parsed.values.board), pair);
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
        board: { type: "string" },
        checks: { type: "string" },
        threshold: { type: "string" },
        "on-error": { type: "string" },
      });

      const board = needBoard(namedBoard(session, parsed.values.board), pair);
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
      const parsed = parse(rest, pair, { board: { type: "string" } });
      const board = needBoard(namedBoard(session, parsed.values.board), pair);
      const tokens = await listCloudBoardTokens(session, auth, board);

      out.success(tokens, tokenRows(tokens));

      return 0;
    }

    case "token revoke": {
      const parsed = parse(rest, pair, { board: { type: "string" } });
      const board = needBoard(namedBoard(session, parsed.values.board), pair);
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
      const parsed = parse(rest, pair, {
        board: { type: "string" },
        role: { type: "string" },
        ttl: { type: "string" },
      });

      const board = needBoard(namedBoard(session, parsed.values.board), pair);
      const agent = parsed.positionals[0];

      if (!agent || !agentName.test(agent) || agent.startsWith("u."))
        throw usage(
          "give an agent name: 1-48 lowercase letters, digits, '.', '_' or '-', not starting with u.",
        );
      const role = parsed.values.role ?? "worker";

      if (!boardRoles.some((entry) => entry === role))
        throw usage(`--role ${role} is not an agent role`, `use one of ${boardRoles.join(", ")}`);
      const ttl = parsed.values.ttl;

      if (ttl === "never")
        throw usage("org board tokens always expire", "pick a duration from 60s to 366d");
      const ttlSeconds = ttl === undefined ? undefined : parseDuration(ttl, "ttl");

      if (ttlSeconds !== undefined && (ttlSeconds < minTtlSeconds || ttlSeconds > maxTtlSeconds))
        throw usage("--ttl must be between 60s and 366d for a board token");

      const minted = await mintCloudBoardToken(
        session,
        auth,
        board,
        {
          kind: "agent",
          agent,
          role,
          ...(ttlSeconds !== undefined && { ttlSeconds }),
        },
        { printed: true },
      );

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

    default:
      return await asPerson(session, auth, args, index);
  }
}

/** Splits beachbar's `--board <name>` (or `--board=<name>`) out of the arguments. */
function withoutBoardFlag(args: readonly string[]): { board?: string; args: string[] } {
  const kept: string[] = [];
  let board: string | undefined;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;

    if (arg === "--board") {
      board = args[++index];

      if (board === undefined) throw usage("--board needs a board name");
    } else if (arg.startsWith("--board=")) board = arg.slice("--board=".length);
    else kept.push(arg);
  }

  return board === undefined ? { args: kept } : { board, args: kept };
}

/**
 * beachbar's agent commands (and `tui`, its `watch`) on an org board, as the signed-in person: a
 * 12-hour session token from Beachside Cloud goes to beachbar in its environment only, and is
 * revoked when the command ends.
 */
async function asPerson(
  session: Session,
  auth: CloudBoardAuth,
  args: readonly string[],
  index: number,
): Promise<number> {
  const tui = args[index] === "tui";
  const words = tui ? tuiArguments(args, index) : [...args];
  const split = withoutBoardFlag(words);
  const { env } = session.ctx;

  // Inside a sandbox, the board in BEACHBAR_URL and BEACHBAR_TOKEN is the one to use.
  if (!split.board && !env.BEACHBAR_BOARD && env.BEACHBAR_URL && env.BEACHBAR_TOKEN)
    return await runBeachbar(session, beachbarArguments(words, session.ctx.out.json), env);

  const command = tui ? "tui" : (args[index] ?? "");
  const board = needBoard(namedBoard(session, split.board), command);

  if (!auth.person)
    throw new CliError(
      "FORBIDDEN",
      `\`beachside board ${command}\` acts on board ${board} as you, and BEACHSIDE_TOKEN or a GitHub Actions workflow is not a person`,
      `sign in with \`beachside login\`, or mint an agent token with \`beachside board token mint <agent> --board ${board}\` and set BEACHBAR_URL and BEACHBAR_TOKEN`,
    );

  const human = await mintCloudBoardToken(session, auth, board, { kind: "human" });

  try {
    return await runBeachbar(
      session,
      session.ctx.out.json ? ["--json", ...split.args] : split.args,
      { ...env, BEACHBAR_URL: human.url, BEACHBAR_TOKEN: human.token, BEACHBAR_BOARD: undefined },
    );
  } finally {
    await revokeCloudBoardToken(session, auth, board, human.id, { detached: true }).catch((cause) =>
      session.ctx.out.note(
        `could not revoke your board session token ${human.id} (${cause instanceof Error ? cause.message : String(cause)}); it expires ${time(human.expiresAt)}`,
      ),
    );
  }
}
