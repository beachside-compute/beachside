import { createHash, randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  beachside,
  command,
  decode,
  inboxName,
  inspect,
  publicBase,
  SetupError,
  subId,
} from "./operator";
import type { Cli, Inbox } from "./operator";

const sandboxName = z
  .string()
  .min(1)
  .refine((s) => !s.startsWith("-"));

export const connection = z.object({
  inbox: inboxName,
  sandbox: sandboxName,
  url: publicBase.optional(),
  instructions: z.string().trim().min(1).optional(),
  "dry-run": z.boolean().default(false),
});

export type Options = z.infer<typeof connection>;

const idle = z.object({
  status: z.string(),
  value: z.object({ wakesOnRequest: z.boolean().optional() }).nullish(),
});

const sandbox = z.object({
  name: z.string(),
  id: sandboxName,
  info: z.object({ idleStop: idle }),
});

const preview = z.object({
  access: z.enum(["public", "protected"]),
  url: z.string(),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
});

const reader = z.string().regex(/^hermes-[a-f0-9]{24}$/);

const probe = z.object({
  key: z.string().regex(/^mcp-[a-z0-9-]+$/),
  reader: reader.nullable(),
  id: subId.nullable(),
  url: publicBase.nullable(),
  port: z.int().min(1).max(65535),
  enabled: z.boolean(),
  base: z.string().nullable(),
});

const executed = z.object({
  exitCode: z.literal(0),
  truncated: z.literal(false),
  stdout: z.string(),
});

const failures = {
  version: "Hermes with MCP Events support is required in the selected interpreter.",
  unknown:
    "Could not confirm the Hermes operation. Inspect the route and Cloud subscription before retrying.",
  discovery: "Hermes could not discover this event and webhook capability on the inbox.",
  credential: "Hermes could not confirm its scoped reader credential.",
  mcp: "Cloud rejected the MCP Events request. Inspect the grant, callback limit and cursor.",
  ttl: "Cloud did not confirm a no-expiry subscription.",
  changed: "The selected Hermes route or credential changed. Check the current subscription.",
  challenge: "Cloud could not verify the signed challenge at the Hermes webhook URL.",
  gateway:
    "Hermes could not start the webhook listener. Check the gateway service and active sessions.",
};

const failure = z.object({
  error: z.enum([
    "version",
    "unknown",
    "discovery",
    "credential",
    "mcp",
    "ttl",
    "changed",
    "challenge",
    "gateway",
  ]),
});

// Only the program is in argv. Reader credentials and settings travel over stdin.
const launcher = [
  "set -e",
  'python="$HERMES_PYTHON"',
  'if [ -z "$python" ]; then',
  '  python="$HOME/.hermes/hermes-agent/venv/bin/python"',
  '  if [ ! -x "$python" ]; then',
  '    python="$HOME/.hermes/hermes-agent/.venv/bin/python"',
  '    if [ ! -x "$python" ] && command -v hermes >/dev/null; then python="$(dirname "$(command -v hermes)")/python"; fi',
  '    if [ ! -x "$python" ]; then python=python3; fi',
  "  fi",
  "fi",
  'exec "$python" -P -c "$1"',
].join("\n");

type Request = Pick<Inbox, "mcp" | "subscription"> & { inbox: string } & (
    | { action: "probe" }
    | ({ port: number; base: string; key: string; reader: string | null } & (
        | { action: "prepare"; instructions?: string; token?: string; script?: string }
        | { action: "subscribe" }
      ))
  );

export async function execute<T>(
  cli: Cli,
  id: string,
  file: "receiver.py" | "install.py",
  input: string,
  schema: z.ZodType<T>,
  invalid: string,
) {
  const program = await Bun.file(new URL(file, import.meta.url)).text();

  const output = await command(
    cli,
    [
      "exec",
      id,
      "--no-trace",
      "--timeout",
      "2m",
      "--stdin",
      "--",
      "sh",
      "-c",
      launcher,
      "hermes",
      program,
    ],
    executed,
    input,
  );

  return decode(schema, output.stdout, invalid);
}

function remote<T>(cli: Cli, id: string, data: Request, schema: z.ZodType<T>) {
  return execute(
    cli,
    id,
    "receiver.py",
    JSON.stringify(data),
    z.union([
      failure.transform(({ error }) => {
        throw new SetupError(failures[error]);
      }),
      schema,
    ]),
    failures.unknown,
  );
}

function active(item: Inbox, id: string | null, host: string) {
  return item.destinations.some(
    (d) =>
      d.id === id && d.host === host && d.mode === "mcp" && d.expiresAt === null && d.status.active,
  );
}

type Install = (
  sandbox: string,
  route: string,
) => Promise<{ script: string; instructions: string }>;

export async function connect(cli: Cli, options: Options, item: Inbox, install?: Install) {
  const target = await command(cli, ["inspect", options.sandbox, "--no-trace"], sandbox);

  if (
    target.name !== options.sandbox &&
    target.id !== options.sandbox &&
    !options.sandbox.startsWith("@")
  )
    throw new SetupError("Sandbox identity mismatch.");
  const id = options.sandbox.startsWith("@") ? options.sandbox : target.id;
  const shared = { mcp: item.mcp, subscription: item.subscription, inbox: item.name };
  const state = await remote(cli, id, { ...shared, action: "probe" }, probe);
  let candidate = options.url ?? state.base;
  let expiresAt;

  if (!candidate) {
    const found = await command(cli, ["preview", id, String(state.port), "--no-trace"], preview);

    if (found.access === "protected")
      throw new SetupError(
        "This preview requires provider headers. Use the sandbox's public HTTPS endpoint with --url.",
      );
    candidate = found.url;
    expiresAt = found.expiresAt;
  }

  const parsed = publicBase.safeParse(candidate);

  if (!parsed.success)
    throw new SetupError(
      "The selected callback base is invalid. Supply a public HTTPS address with --url.",
    );
  const base = parsed.data;
  const url = base + "/webhooks/" + state.key;
  const host = new URL(url).host;

  if (state.id && state.url !== url && item.destinations.some((d) => d.id === state.id))
    throw new SetupError(
      "The existing subscription uses a different URL. Inspect it before replacing it.",
    );
  const enrolled = item.readers.some((r) => r.label === state.reader && r.webhook);
  const current = enrolled && state.url === url && active(item, state.id, host);

  const report = {
    org: item.org,
    inbox: item.name,
    inboxId: item.inboxId,
    event: item.subscription.name,
    sandbox: target.name,
    host,
    route: state.key,
    wakesOnRequest: target.info.idleStop.value?.wakesOnRequest ?? null,
    previewExpiresAt: expiresAt,
  };

  if (options["dry-run"])
    return {
      ...report,
      dryRun: true,
      enableListener: !state.enabled,
      grantReader: !enrolled,
      subscribe: !current,
    };

  const token = enrolled ? undefined : "bci_" + randomBytes(32).toString("base64url");

  const label = token
    ? "hermes-" + createHash("sha256").update(token).digest("hex").slice(0, 24)
    : state.reader;

  const request = { ...shared, port: state.port, base, key: state.key };

  const filter = await install?.(id, state.key);

  const ready = await remote(
    cli,
    id,
    {
      ...request,
      action: "prepare",
      reader: state.reader,
      token,
      instructions: filter?.instructions ?? options.instructions,
      script: filter?.script,
    },
    z.object({ reader }),
  );

  if (ready.reader !== label) throw new SetupError(failures.credential);

  if (token) {
    await command(
      cli,
      ["inbox", "grant", item.name, "--label", ready.reader, "--webhook", "--secret-stdin"],
      z.object({
        action: z.literal("grant"),
        orgId: z.literal(item.orgId),
        inboxId: z.literal(item.inboxId),
      }),
      token,
    );
  }

  const subscription = current
    ? state.id
    : (
        await remote(
          cli,
          id,
          {
            ...request,
            action: "subscribe",
            reader: ready.reader,
          },
          z.object({ id: subId }),
        )
      ).id;

  const confirmed = await inspect(cli, item.name);

  if (
    !subscription ||
    confirmed?.inboxId !== item.inboxId ||
    confirmed.mcp !== item.mcp ||
    confirmed.orgId !== item.orgId ||
    confirmed.subscription.name !== item.subscription.name ||
    !confirmed.readers.some((r) => r.webhook && r.label === ready.reader) ||
    !active(confirmed, subscription, host)
  )
    throw new SetupError(
      "Cloud could not confirm an active subscription. Inspect the inbox and Hermes route.",
    );

  return { ...report, reader: ready.reader, subscription, refreshBefore: null, active: true };
}

export async function run<T>(task: () => Promise<T>) {
  try {
    console.log(JSON.stringify(await task()));
  } catch (error) {
    console.error(
      JSON.stringify({
        error:
          error instanceof SetupError
            ? error.message
            : "Could not confirm setup. Check the options, CLI and current inbox state.",
      }),
    );
    process.exitCode = 1;
  }
}

if (import.meta.main)
  await run(async () => {
    const { values } = parseArgs({
      options: {
        sandbox: { type: "string" },
        inbox: { type: "string" },
        url: { type: "string" },
        instructions: { type: "string" },
        "dry-run": { type: "boolean" },
      },
    });

    const parsed = connection.safeParse(values);

    if (!parsed.success)
      throw new SetupError(
        "Supply --inbox and --sandbox, optionally --url, --instructions and --dry-run.",
      );
    const args = parsed.data;
    const item = await inspect(beachside, args.inbox);

    if (!item) throw new SetupError("The named inbox is unavailable.");

    return connect(beachside, args, item);
  });
