import { Database } from "bun:sqlite";
import { mapping, maxBytes, receiver, sentry, type Mapping, type Verify } from "./delivery";
import { investigator, settings } from "./investigate";
import { queue } from "./queue";

export function listen(source: Mapping, verify: Verify, worker: ReturnType<typeof investigator>) {
  process.umask(0o077);
  const work = queue(new Database("jobs.sqlite", { create: true }), source);

  function schedule() {
    setImmediate(() => {
      void work.drain(worker.investigate, worker.lookup).catch(() => process.exit(1));
    });
  }

  const server = Bun.serve({
    hostname: "0.0.0.0",
    port: 3000,
    maxRequestBodySize: maxBytes,
    development: false,
    fetch: receiver(verify, (event) => {
      work.accept(event);
      schedule();
    }),
    error: () => new Response(null, { status: 503 }),
  });

  schedule();

  return server;
}

function start() {
  const env = process.env;

  const source = mapping.parse({
    installation: env.SENTRY_INSTALLATION,
    project: env.SENTRY_PROJECT_ID,
    repositoryId: env.GITHUB_REPOSITORY_ID,
    environment: "production",
  });

  listen(source, sentry(source, env.SENTRY_CLIENT_SECRET ?? ""), investigator(settings.parse(env)));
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
    else if (process.argv.length === 2) start();
    else throw new Error();
  } catch {
    console.error("Check the fixer configuration, listener, and local job database.");
    process.exit(1);
  }
}
