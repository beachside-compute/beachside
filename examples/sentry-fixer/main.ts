import { Database, SQLiteError } from "bun:sqlite";
import { z } from "zod";
import { mapping, maxBytes, receiver, sentry, type Mapping, type Verify } from "./delivery";
import { inbox, subscriptionId, webhookKey } from "./inbox";
import { investigator, settings } from "./investigate";
import { openQueueDb, queue } from "./queue";

function serverFor(fetch: ReturnType<typeof receiver>, port = 3000, hostname = "0.0.0.0") {
  return Bun.serve({
    hostname,
    port,
    reusePort: false,
    maxRequestBodySize: maxBytes,
    development: false,
    fetch,
    error: () => new Response(null, { status: 503 }),
  });
}

export function listen(
  source: Mapping,
  verify: Verify,
  worker: ReturnType<typeof investigator>,
  { port = 3000, hostname = "0.0.0.0", dbPath = "jobs.sqlite" } = {},
) {
  const db = openQueueDb(dbPath);
  let bound: Bun.Server<undefined> | undefined;

  try {
    const work = queue(db, source);
    let active: Promise<void> | undefined;
    let stopping: Promise<void> | undefined;

    function schedule() {
      if (active) return;

      active = new Promise<void>((resolve) => setImmediate(resolve))
        .then(() => work.drain(worker.investigate, worker.lookup))
        .finally(() => {
          active = undefined;
        });
      void active.catch(() => process.exit(1));
    }

    const server = serverFor(
      receiver(
        verify,
        (event) => {
          work.accept(event);
          schedule();
        },
        work.record,
      ),
      port,
      hostname,
    );

    bound = server;

    work.recoverAfterRestart();
    schedule();

    async function shutdown() {
      await server.stop();
      await active;
      db.close();
    }

    return { port: server.port, stop: () => (stopping ??= shutdown()) };
  } catch (error) {
    void bound?.stop(true);
    db.close();
    throw error;
  }
}

const startup = settings
  .extend({
    SENTRY_INSTALLATION: mapping.shape.installation,
    SENTRY_PROJECT_ID: mapping.shape.project,
    GITHUB_REPOSITORY_ID: mapping.shape.repositoryId,
    SENTRY_CLIENT_SECRET: z.string().trim().min(1).optional(),
    BEACHSIDE_WEBHOOK_SECRET: webhookKey.optional(),
    BEACHSIDE_SUBSCRIPTION_ID: subscriptionId.optional(),
  })
  .refine(
    (env) =>
      env.SENTRY_CLIENT_SECRET
        ? !env.BEACHSIDE_WEBHOOK_SECRET && !env.BEACHSIDE_SUBSCRIPTION_ID
        : Boolean(env.BEACHSIDE_WEBHOOK_SECRET && env.BEACHSIDE_SUBSCRIPTION_ID),
    {
      path: ["SENTRY_CLIENT_SECRET or both BEACHSIDE_WEBHOOK_SECRET and BEACHSIDE_SUBSCRIPTION_ID"],
    },
  );

const verifyOnly = z.object({
  BEACHSIDE_VERIFY_ONLY: z.literal("1"),
  BEACHSIDE_WEBHOOK_SECRET: webhookKey,
  SENTRY_CLIENT_SECRET: z.never().optional(),
  BEACHSIDE_SUBSCRIPTION_ID: z.never().optional(),
});

function start(check: boolean) {
  if (process.env.BEACHSIDE_VERIFY_ONLY !== undefined) {
    const env = verifyOnly.parse(process.env);

    if (check) return;

    const server = serverFor(
      receiver(inbox(env.BEACHSIDE_WEBHOOK_SECRET), () => {
        throw new Error("Verification only");
      }),
    );

    shutdown(() => server.stop());

    return;
  }

  const env = startup.parse(process.env);

  const source: Mapping = {
    installation: env.SENTRY_INSTALLATION,
    project: env.SENTRY_PROJECT_ID,
    repositoryId: env.GITHUB_REPOSITORY_ID,
    environment: "production",
  };

  if (check) return;

  process.umask(0o077);

  const verify =
    env.BEACHSIDE_WEBHOOK_SECRET && env.BEACHSIDE_SUBSCRIPTION_ID
      ? inbox(env.BEACHSIDE_WEBHOOK_SECRET, { source, subscription: env.BEACHSIDE_SUBSCRIPTION_ID })
      : sentry(source, env.SENTRY_CLIENT_SECRET ?? "");

  const listener = listen(source, verify, investigator(env));
  shutdown(listener.stop);
}

function shutdown(close: () => Promise<void>) {
  const stop = () => {
    void close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };

  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

function status(notices: boolean) {
  const db = new Database("jobs.sqlite", { readonly: true });

  try {
    if (
      notices &&
      !db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='delivery_notices'").get()
    ) {
      console.log("[]");

      return;
    }

    const rows = notices
      ? db
          .query(
            "SELECT kind, message, subscription, code, updated FROM delivery_notices ORDER BY updated DESC",
          )
          .all()
      : db
          .query(
            `SELECT id, json_extract(payload, '$.issue') AS issue, state, url, updated,
       json_extract(payload,'$.eventId') AS eventId, json_extract(payload,'$.messageId') AS messageId
     FROM jobs ORDER BY updated DESC LIMIT 50`,
          )
          .all();

    console.log(
      JSON.stringify(rows, (_key, value) =>
        value === null && (_key === "eventId" || _key === "messageId") ? undefined : value,
      ),
    );
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    if (process.argv[2] === "--status" || process.argv[2] === "--notices")
      status(process.argv[2] === "--notices");
    else if (process.argv[2] === "--check" || process.argv.length === 2)
      start(process.argv[2] === "--check");
    else {
      console.error("Run main.ts with --check, --status, --notices or no arguments.");
      process.exit(1);
    }
  } catch (error) {
    if (error instanceof SQLiteError) {
      console.error("Could not access jobs.sqlite. Check the listener directory and permissions.");
      process.exit(74);
    }

    if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") {
      console.error("Listener port 3000 is already in use.");
      process.exit(75);
    }

    if (error instanceof z.ZodError)
      console.error(
        "Check these settings",
        [...new Set(error.issues.map((issue) => issue.path[0]))].join(", "),
      );
    else console.error("Could not start the fixer. Check the installation and listener settings.");
    process.exit(1);
  }
}
