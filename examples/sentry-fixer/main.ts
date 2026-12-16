import { Database, SQLiteError } from "bun:sqlite";
import { z } from "zod";
import { mapping, maxBytes, receiver, sentry, type Mapping, type Verify } from "./delivery";
import { investigator, settings } from "./investigate";
import { openQueueDb, queue } from "./queue";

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

    const server = Bun.serve({
      hostname,
      port,
      reusePort: false,
      maxRequestBodySize: maxBytes,
      development: false,
      fetch: receiver(verify, (event) => {
        work.accept(event);
        schedule();
      }),
      error: () => new Response(null, { status: 503 }),
    });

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

const startup = settings.extend({
  SENTRY_INSTALLATION: mapping.shape.installation,
  SENTRY_PROJECT_ID: mapping.shape.project,
  GITHUB_REPOSITORY_ID: mapping.shape.repositoryId,
  SENTRY_CLIENT_SECRET: z.string().trim().min(1),
});

function start(check: boolean) {
  const env = startup.parse(process.env);

  const source: Mapping = {
    installation: env.SENTRY_INSTALLATION,
    project: env.SENTRY_PROJECT_ID,
    repositoryId: env.GITHUB_REPOSITORY_ID,
    environment: "production",
  };

  if (check) return;

  process.umask(0o077);
  const listener = listen(source, sentry(source, env.SENTRY_CLIENT_SECRET), investigator(env));

  const stop = () => {
    void listener.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };

  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

function status() {
  const db = new Database("jobs.sqlite", { readonly: true });

  const rows = db
    .query(
      `SELECT id, json_extract(payload, '$.issue') AS issue, state, url, updated
     FROM jobs ORDER BY updated DESC LIMIT 50`,
    )
    .all();

  db.close();
  console.log(JSON.stringify(rows));
}

if (import.meta.main) {
  try {
    if (process.argv[2] === "--status") status();
    else if (process.argv[2] === "--check" || process.argv.length === 2)
      start(process.argv[2] === "--check");
    else {
      console.error("Run main.ts with --check, --status or no arguments.");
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
