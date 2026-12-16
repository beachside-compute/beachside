import { createHash } from "node:crypto";
import { z } from "zod";
import { GitHub, repo, RequestFailure, settings, UnknownWrite } from "./github";
import type { Transport } from "./github";
import { investigate, ticket } from "./research";

const positive = z.int().positive();

const event = z.object({
  action: z.string(),
  label: z.object({ name: z.string() }).nullish(),
  repository: repo,
  issue: z.object({ id: positive, number: positive, pull_request: z.object({}).optional() }),
});

const comment = z.object({
  id: positive,
  issue_url: z.string(),
  user: z.object({ login: z.string(), type: z.string() }).nullable(),
  body: z.string().nullish(),
});

const issue = ticket.extend({
  id: positive,
  locked: z.boolean(),
  labels: z.array(
    z.union([z.string(), z.object({ name: z.string() }).transform((item) => item.name)]),
  ),
});

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const normalize = (text: string) => text.replaceAll("\r\n", "\n");

class CommentConflict extends Error {}

class CommentLimit extends Error {}

export function diagnostic(error: Error | undefined) {
  if (error instanceof RequestFailure) {
    if (error.status === 429)
      return "GitHub rate limited this request. Check the quota before retrying.";

    if (error.status === 401 || error.status === 403)
      return "GitHub denied the request. Check token permissions and rate limits.";
  }

  if (error instanceof CommentConflict)
    return "Inspect the edited or duplicate research comments before continuing.";

  if (error instanceof CommentLimit)
    return "Comment history exceeds the safe scan limit. Inspect the issue manually.";

  return "Research comment not confirmed. Check the issue and existing bot comments before rerunning.";
}

async function existing(github: GitHub, number: number, prefix: string) {
  const path = `/issues/${number}`;
  let prior: { id: number; body: string; fingerprint: string } | undefined;

  for (let page = 1; page <= 5; page++) {
    const entries = await github.get(
      `${path}/comments?per_page=100&page=${page}`,
      z.array(comment),
    );

    for (const entry of entries) {
      if (entry.issue_url !== `https://api.github.com${github.api}${path}`)
        throw new Error("Unexpected issue");

      if (
        entry.user?.login !== "github-actions[bot]" ||
        entry.user.type !== "Bot" ||
        !entry.body?.includes(prefix)
      )
        continue;

      if (!entry.body.startsWith(prefix)) throw new CommentConflict();
      const body = normalize(entry.body);

      const parts = /^([a-f0-9]{64}):([a-f0-9]{64}) -->\n([\s\S]+)$/.exec(
        body.slice(prefix.length),
      );

      if (prior || !parts || digest(parts[3]) !== parts[2]) throw new CommentConflict();
      prior = { id: entry.id, body, fingerprint: parts[1] };
    }

    if (entries.length < 100) return prior;
  }

  // A new comment can fill the fifth page. Confirm there is no sixth page before accepting it.
  if (prior) {
    const more = await github.get(`${path}/comments?per_page=100&page=6`, z.array(comment));

    if (!more.length) return prior;
  }

  throw new CommentLimit();
}

async function publish(github: GitHub, number: number, prefix: string, body: string, id?: number) {
  const path = id ? `/issues/comments/${id}` : `/issues/${number}/comments`;

  const result = await github
    .write(path, { body }, z.object({ id: positive }), id ? "PATCH" : "POST")
    .catch((error) => {
      if (error instanceof UnknownWrite) return null;
      throw error;
    });

  const readback = await existing(github, number, prefix).catch(() => undefined);

  if (
    !readback ||
    readback.body !== body ||
    (result && result.id !== readback.id) ||
    (id && id !== readback.id)
  )
    throw new UnknownWrite();

  return { status: "verified", url: `${github.web}/issues/${number}#issuecomment-${readback.id}` };
}

export async function triage(
  env: NodeJS.ProcessEnv,
  input: z.infer<typeof event>,
  transport?: Transport,
) {
  if (env.GITHUB_EVENT_NAME !== "issues") return { status: "ignored" };

  const label = z
    .string()
    .min(1)
    .max(50)
    .parse(env.ISSUE_TRIAGER_LABEL || "research")
    .toLowerCase();

  if (
    input.action !== "labeled" ||
    input.issue.pull_request ||
    input.label?.name.toLowerCase() !== label
  )
    return { status: "ignored" };
  const config = settings.parse(env);

  if (
    config.GITHUB_REPOSITORY !== input.repository.full_name ||
    config.GITHUB_REPOSITORY_ID !== String(input.repository.id)
  )
    throw new Error("Unexpected repository");
  const github = await GitHub.open(config, transport);
  const { id, number } = input.issue;
  const prefix = `<!-- beachside:issue-triager:v1:${github.id}:${id}:`;

  const read = async () => {
    const current = await github.get(`/issues/${number}`, issue);

    if (
      current.id !== id ||
      current.number !== number ||
      current.repository_url !== `https://api.github.com${github.api}` ||
      current.pull_request
    )
      throw new Error("Unexpected issue");

    if (
      current.state !== "open" ||
      current.locked ||
      !current.labels.some((item) => item.toLowerCase() === label)
    )
      return;

    const fingerprint = digest(
      JSON.stringify([github.id, id, label, current.title, current.body, github.sha]),
    );

    return { current, fingerprint };
  };

  const initial = await read();

  if (!initial || !(await github.current())) return { status: "superseded" };
  const prior = await existing(github, number, prefix);

  if (prior?.fingerprint === initial.fingerprint)
    return { status: "existing", url: `${github.web}/issues/${number}#issuecomment-${prior.id}` };
  const report = await investigate(github, initial.current);
  const body = `${prefix}${initial.fingerprint}:${digest(report)} -->\n${report}`;
  const latest = await existing(github, number, prefix);

  if (
    latest?.id !== prior?.id ||
    latest?.body !== prior?.body ||
    (await read())?.fingerprint !== initial.fingerprint ||
    !(await github.current())
  )
    return { status: "superseded" };

  return publish(github, number, prefix, body, prior?.id);
}

if (import.meta.main) {
  try {
    const path = z.string().min(1).parse(process.env.GITHUB_EVENT_PATH);
    const payload: unknown = await Bun.file(path).json();
    const result = await triage(process.env, event.parse(payload));

    if (result.status === "verified") console.log("verified");
    else if (result.status === "existing") console.log("existing");
    else if (result.status === "superseded") console.log("superseded");
    else console.log("ignored");
  } catch (error) {
    console.error(diagnostic(error instanceof Error ? error : undefined));
    process.exitCode = 1;
  }
}
