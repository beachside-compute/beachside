import { Database } from "bun:sqlite";
import { identity, incident, type Incident, type Mapping } from "./delivery";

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

export function queue(db: Database, source: Mapping) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      state TEXT NOT NULL,
      url TEXT,
      updated INTEGER NOT NULL
    );
  `);

  function recoverAfterRestart() {
    if (running) throw new Error("Recovery requires an idle worker");
    db.exec(`
      UPDATE jobs SET state = 'interrupted' WHERE state = 'investigating';
      UPDATE jobs SET state = 'checking' WHERE state = 'publishing';
    `);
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

  function accept(event: Incident) {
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

  return { accept, drain, recoverAfterRestart };
}
