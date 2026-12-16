import { Database } from "bun:sqlite";
import {
  identity,
  incident,
  type Incident,
  type Mapping,
  type Receipt,
  type Notice,
} from "./delivery";

export type Outcome =
  | { state: "verified" | "existing"; url: string }
  | { state: "unknown" | "unconfirmed-event" | "not-reproduced" | "tests-failed" | "needs-review" };

export class AccessDenied extends Error {}

export type Investigation = (
  event: Incident,
  beforePublish: () => void,
  signal: AbortSignal,
) => Promise<Outcome>;

export type Lookup = (event: Incident, signal: AbortSignal) => Promise<Outcome>;

type Job = { id: string; payload: string; state: string };

export function openQueueDb(path: string) {
  const db = new Database(path, { create: true });

  try {
    db.exec("PRAGMA busy_timeout = 250; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");

    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function queue(db: Database, source: Mapping) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      state TEXT NOT NULL,
      url TEXT,
      updated INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS delivery_notices (
      kind TEXT PRIMARY KEY,
      message TEXT NOT NULL,
      subscription TEXT NOT NULL,
      code INTEGER,
      updated INTEGER NOT NULL
    );
  `);

  function recoverAfterRestart() {
    if (running) throw new Error("Recovery requires an idle worker");
    db.run(
      `UPDATE jobs SET updated = ?, state = CASE state
      WHEN 'investigating' THEN 'interrupted' ELSE 'checking' END
      WHERE state IN ('investigating', 'publishing')`,
      [Date.now()],
    );
  }

  const insert = db.query(
    "INSERT INTO jobs (id, payload, state, updated) VALUES (?, ?, 'queued', ?) ON CONFLICT(id) DO NOTHING",
  );

  const next = db.query<Job, []>(
    "SELECT id, payload, state FROM jobs WHERE state IN ('queued', 'checking') ORDER BY rowid LIMIT 1",
  );

  const update = db.query("UPDATE jobs SET state = ?, url = ?, updated = ? WHERE id = ?");
  let running = false;

  function check(event: Incident) {
    if (
      source.installation !== event.installation ||
      source.project !== event.project ||
      source.environment !== event.environment ||
      source.repositoryId !== event.repositoryId
    )
      throw new Error("Source mapping differs");
  }

  function record({ notice, messageId, subscription, code }: Notice) {
    db.run(
      `INSERT INTO delivery_notices (kind,message,subscription,code,updated) VALUES (?,?,?,?,?) ON CONFLICT(kind) DO UPDATE SET
       message=excluded.message, subscription=excluded.subscription, code=excluded.code, updated=excluded.updated
       WHERE delivery_notices.message<>excluded.message OR delivery_notices.subscription<>excluded.subscription`,
      [notice, messageId, subscription, code, Date.now()],
    );
  }

  function accept(event: Receipt) {
    check(event);
    insert.run(identity(event), JSON.stringify(event), Date.now());
  }

  async function processJob(job: Job, investigate: Investigation, lookup: Lookup) {
    const { id, payload, state } = job;
    let publishing = state === "checking";

    try {
      const event = incident.parse(JSON.parse(payload));
      check(event);

      if (identity(event) !== id) throw new Error("Job identity differs");

      const signal = AbortSignal.timeout(180_000);

      function beforePublish() {
        signal.throwIfAborted();

        if (publishing) throw new Error("Only one publication attempt is allowed");

        update.run("publishing", null, Date.now(), id);
        publishing = true;
      }

      if (!publishing) update.run("investigating", null, Date.now(), id);

      const outcome = publishing
        ? await lookup(event, signal)
        : await investigate(event, beforePublish, signal);

      update.run(outcome.state, "url" in outcome ? outcome.url : null, Date.now(), id);
    } catch (error) {
      const failure = error instanceof AccessDenied ? "access-denied" : "failed";
      update.run(publishing ? "unknown" : failure, null, Date.now(), id);
    }
  }

  async function drain(investigate: Investigation, lookup: Lookup) {
    if (running) return;

    running = true;

    try {
      for (let job = next.get(); job; job = next.get()) await processJob(job, investigate, lookup);
    } finally {
      running = false;
    }
  }

  return { accept, record, drain, recoverAfterRestart };
}
