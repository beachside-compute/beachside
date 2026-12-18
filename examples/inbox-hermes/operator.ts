import { z } from "zod";

export class SetupError extends Error {}

class MissingInbox extends SetupError {}

export function decode<T>(schema: z.ZodType<T>, text: string, message: string): T {
  try {
    return schema.parse(JSON.parse(text));
  } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError(message);
  }
}

export type Cli = (args: string[], stdin?: string) => Promise<{ output: string; code: number }>;

// The sandbox profile and the organization inbox key can belong to different CLI sessions.
export function environment(inbox: boolean, env: NodeJS.ProcessEnv) {
  const child = { ...env };

  for (const name of Object.keys(child)) {
    if (name.startsWith("SENTRY_") || name.startsWith("BEACHSIDE_INBOX_")) delete child[name];
  }

  delete child.BEACHSIDE_SANDBOX_TOKEN;

  if (!inbox) {
    delete child.BEACHSIDE_TOKEN;

    if (env.BEACHSIDE_SANDBOX_TOKEN) child.BEACHSIDE_TOKEN = env.BEACHSIDE_SANDBOX_TOKEN;
  }

  return child;
}

export const beachside: Cli = async (args, stdin) => {
  const inbox = args[0] === "inbox";

  const child = Bun.spawn(["beachside", "--json", ...args], {
    env: environment(inbox, process.env),
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "ignore",
  });

  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);

  return { output, code };
};

export async function command<T>(cli: Cli, args: string[], schema: z.ZodType<T>, stdin?: string) {
  const { output, code } = await cli(args, stdin);
  const inbox = args[0] === "inbox";
  const verb = inbox ? args[1] : args[0];

  const unknown =
    "Could not confirm " + verb + ". Inspect the named inbox and sandbox before repeating setup.";

  const result = decode(
    z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), data: schema }),
      z.object({ ok: z.literal(false), error: z.object({ code: z.string() }) }),
    ]),
    output,
    unknown,
  );

  if (!result.ok) {
    if (inbox && verb === "inspect" && result.error.code === "NOT_FOUND") throw new MissingInbox();

    switch (result.error.code) {
      case "UNAUTHENTICATED":
      case "FORBIDDEN":
        throw new SetupError(
          inbox
            ? "Check the inboxes:manage key."
            : "Check sandbox access and the provider profile.",
        );
      case "CONFLICT":
        throw new SetupError(
          "Inbox conflict. Inspect the current source, readers and destinations.",
        );
      default:
        throw new SetupError(unknown);
    }
  }

  if (code !== 0) throw new SetupError(unknown);

  return result.data;
}

export const inboxName = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const subId = z.string().regex(/^sub_[a-f0-9]{48}$/);

export const publicBase = z
  .url({ protocol: /^https$/ })
  .refine((value) => {
    const u = new URL(value);

    return !u.username && !u.password && !u.search && !u.hash;
  })
  .transform((value) => new URL(value).href.replace(/\/+$/, ""));

const inbox = z.object({
  name: inboxName,
  inboxId: z.uuid(),
  orgId: z.string().min(1),
  org: z.string().min(1),
  state: z.enum(["running", "paused"]),
  mcp: publicBase,
  endpoint: publicBase,
  source: z.object({
    kind: z.string(),
    installation: z.uuid().optional(),
    project: z.string().optional(),
  }),
  subscription: z.object({
    name: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/),
    arguments: z.object({ inboxId: z.uuid() }),
  }),
  readers: z.array(z.object({ label: inboxName, webhook: z.boolean() })),
  destinations: z.array(
    z.object({
      id: subId,
      mode: z.enum(["managed", "mcp"]),
      host: z.string(),
      expiresAt: z.number().nullable(),
      status: z.object({ active: z.boolean() }),
    }),
  ),
});

export type Inbox = z.infer<typeof inbox>;

export async function inspect(cli: Cli, name: string) {
  let item;

  try {
    item = await command(cli, ["inbox", "inspect", name], inbox);
  } catch (error) {
    if (error instanceof MissingInbox) return null;
    throw error;
  }

  const mcp = new URL(item.mcp);
  const hook = new URL(item.endpoint);

  if (
    item.name !== name ||
    item.inboxId !== item.subscription.arguments.inboxId ||
    mcp.pathname !== "/api/inboxes/" + item.inboxId + "/mcp" ||
    mcp.origin !== hook.origin ||
    !hook.pathname.startsWith("/api/hooks/inboxes/") ||
    !z.uuid().safeParse(hook.pathname.slice("/api/hooks/inboxes/".length)).success
  ) {
    throw new SetupError("Cloud returned a different inbox or endpoint.");
  }

  return item;
}
