import { z } from "zod";

const sha = z.string().regex(/^[0-9a-f]{40}$/);

const name = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/[\w.-]+$/)
  .refine((value) => !/\/\.{1,2}$/.test(value));

const integration = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const branch = z.object({ sha, ref: z.string(), repo: z.object({ full_name: name }).nullable() });

const pull = z.object({
  number: z.int().positive(),
  draft: z.boolean(),
  state: z.string(),
  author_association: z.string(),
  head: branch,
  base: branch,
});

const event = z.object({
  action: z.enum(["opened", "ready_for_review", "synchronize"]),
  repository: z.object({ full_name: name, default_branch: z.string().min(1) }),
  pull_request: pull,
});

const settings = z.object({
  GITHUB_REPOSITORY: name,
  GITHUB_EVENT_NAME: z.literal("pull_request_target"),
  GITHUB_RUN_ATTEMPT: z
    .string()
    .regex(/^[1-9]\d*$/)
    .default("1"),
  REVIEW_OUTPUT_LIMIT_RETRY: z.enum(["true", "false"]).default("false"),
  REVIEW_GITHUB: integration,
  REVIEW_OPENROUTER: integration,
  REVIEW_LOGIN: z.string().regex(/^[\w-]+(\[bot\])?$/),
  REVIEW_MODEL: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]+$/),
});

export function targetFor(payload: string, env: NodeJS.ProcessEnv) {
  const input = event.parse(JSON.parse(payload));
  const config = settings.parse(env);
  const pr = input.pull_request;

  if (
    input.repository.full_name !== config.GITHUB_REPOSITORY ||
    config.REVIEW_GITHUB === config.REVIEW_OPENROUTER
  )
    throw new Error("Invalid review configuration");

  const target = {
    repository: config.GITHUB_REPOSITORY,
    number: pr.number,
    base: pr.base.sha,
    branch: input.repository.default_branch,
    head: pr.head.sha,
    github: config.REVIEW_GITHUB,
    openrouter: config.REVIEW_OPENROUTER,
    login: config.REVIEW_LOGIN,
    model: config.REVIEW_MODEL,
    recoverOutputLimit:
      config.REVIEW_OUTPUT_LIMIT_RETRY === "true" && config.GITHUB_RUN_ATTEMPT !== "1",
  };

  return eligible(target, pr) ? target : null;
}

export type Target = NonNullable<ReturnType<typeof targetFor>>;

function eligible(
  target: { number: number; repository: string; branch: string; head: string },
  pr: z.infer<typeof pull>,
): boolean {
  return (
    pr.number === target.number &&
    pr.state === "open" &&
    !pr.draft &&
    ["OWNER", "MEMBER", "COLLABORATOR"].includes(pr.author_association) &&
    pr.head.repo?.full_name === target.repository &&
    pr.head.sha === target.head &&
    pr.base.repo?.full_name === target.repository &&
    pr.base.ref === target.branch
  );
}

const text = z
  .string()
  .trim()
  .min(1)
  .max(10_000)
  .refine(
    (value) =>
      !/<!--\s*beachside:|\b(?:bsg_|bsi_|bsw_|bst_|gh[pousr]_|github_pat_|sk-)[\w-]{8,}/i.test(
        value,
      ),
  );

const finding = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(1024)
    .refine(
      (path) => !path.startsWith("/") && !path.split("/").includes("..") && !/\p{Cc}/u.test(path),
    ),
  line: z.int().positive(),
  body: text,
});

const draft = z.strictObject({ body: text, comments: z.array(finding).max(30) });

const review = z.object({
  id: z.int().positive(),
  user: z.object({ login: z.string() }).nullable(),
  commit_id: sha.nullable(),
  body: z.string().nullable(),
  state: z.string(),
  submitted_at: z.string().nullable().optional(),
});

type Request = (path: string, init: RequestInit) => Promise<Response>;

export class UnknownPublication extends Error {}

export function reviewer(target: Target, transport: Request, signal: AbortSignal) {
  const path = `/api/v3/repos/${target.repository}/pulls/${target.number}`;
  const marker = `<!-- beachside:pr-review:${target.number}:${target.head} -->`;

  function request(url: string, init: RequestInit & { signal: AbortSignal }) {
    return transport(url, {
      ...init,
      signal: AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]),
    });
  }

  async function get<T>(url: string, schema: z.ZodType<T>, scope: AbortSignal) {
    const response = await request(url, { signal: scope });

    if (response.status !== 200) throw new Error("Could not verify GitHub state");

    return schema.parse(await response.json());
  }

  async function current(scope = signal) {
    return eligible(target, await get(path, pull, scope));
  }

  async function find(scope = signal) {
    for (let page = 1; page <= 50; page++) {
      const reviews = await get(
        `${path}/reviews?per_page=100&page=${page}`,
        z.array(review),
        scope,
      );

      const found = reviews.find(
        (entry) =>
          entry.user?.login.toLowerCase() === target.login.toLowerCase() &&
          entry.body?.trimEnd().endsWith(marker) &&
          entry.commit_id === target.head &&
          entry.state === "COMMENTED" &&
          entry.submitted_at,
      );

      if (found)
        return {
          id: found.id,
          sha: target.head,
          url: `https://github.com/${target.repository}/pull/${target.number}#pullrequestreview-${found.id}`,
        };

      if (reviews.length < 100) return null;
    }

    throw new Error("Could not check every review");
  }

  async function run(produce: () => Promise<string>) {
    if (!(await current())) return { status: "superseded" };

    const prior = await find();

    if (prior) return { status: "existing", ...prior };

    const output = await produce();
    signal.throwIfAborted();
    const result = draft.parse(JSON.parse(output));
    const duplicate = await find();

    if (duplicate) return { status: "existing", ...duplicate };

    if (!(await current())) return { status: "superseded" };

    signal.throwIfAborted();

    // A lost acknowledgement can still mean GitHub accepted the review. Never repeat the POST.
    const response = await request(`${path}/reviews`, {
      method: "POST",
      signal,
      body: JSON.stringify({
        commit_id: target.head,
        event: "COMMENT",
        body: `${result.body}\n\n${marker}`,
        comments: result.comments.map((comment) => ({ ...comment, side: "RIGHT" })),
      }),
    }).catch(() => null);

    if (response && response.status >= 400 && response.status < 500 && response.status !== 408)
      throw new Error(`GitHub rejected the review (${response.status})`);

    const receipt = response?.ok
      ? z.object({ id: z.int().positive() }).safeParse(await response.json().catch(() => null)).data
      : undefined;

    const confirmed = await find(AbortSignal.timeout(15_000)).catch(() => null);

    if (!confirmed || (receipt && confirmed.id !== receipt.id))
      throw new UnknownPublication("Publication unknown. Inspect GitHub before rerunning.");

    return { status: "verified", ...confirmed };
  }

  return { current, run };
}
