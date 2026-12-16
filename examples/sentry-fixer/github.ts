import { createHash } from "node:crypto";
import { z } from "zod";
import { identity, type Incident } from "./delivery";
import type { Settings, Transport } from "./investigate";
import { AccessDenied, type Outcome } from "./queue";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const object = z.object({ sha });
const ref = z.object({ ref: z.string(), object });
const commit = object.extend({ tree: object, parents: z.array(object) });

const repository = z.object({
  id: z.int().positive(),
  full_name: z.string(),
  default_branch: z
    .string()
    .regex(/^[\w.-]+$/)
    .refine((value) => value !== "." && value !== ".."),
});

const side = z.object({
  ref: z.string(),
  sha,
  repo: z.object({ id: z.int().positive() }).nullable(),
});

const pull = z.object({
  number: z.int().positive(),
  user: z.object({ login: z.string() }).nullable(),
  body: z.string().nullable(),
  draft: z.boolean(),
  state: z.string(),
  head: side,
  base: side,
});

const tree = object.extend({
  truncated: z.boolean(),
  tree: z.array(
    object.extend({
      path: z.string(),
      mode: z.string(),
      type: z.string(),
      size: z.int().nonnegative().optional(),
    }),
  ),
});

type Mutation =
  | { base_tree: string; tree: { path: string; mode: string; type: string; content: string }[] }
  | { message: string; tree: string; parents: string[] }
  | { ref: string; sha: string }
  | { title: string; head: string; base: string; draft: true; body: string };

export type Project = {
  base: string;
  tree: string;
  files: Record<string, string>;
  tests: string[];
  regression: string;
};

export async function github(
  config: Settings,
  event: Incident,
  transport: Transport,
  signal: AbortSignal,
) {
  const name = config.GITHUB_REPOSITORY;
  const root = `https://api.github.com/repos/${name}`;
  const [owner] = name.split("/");
  const key = identity(event);
  const prefix = `beachside/sentry-${event.issue}-`;
  const branch = prefix + key.slice(0, 24);
  const marker = `<!-- beachside:sentry:${key} -->`;

  async function request(path: string, body?: Mutation) {
    const response = await transport(new URL(root + path), {
      redirect: "error",
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${config.GITHUB_TOKEN}`,
        "user-agent": "beachside-sentry-fixer",
        "content-type": "application/json",
        accept: "application/vnd.github+json",
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      ...(body && { body: JSON.stringify(body) }),
    });

    if ([401, 403].includes(response.status)) throw new AccessDenied();

    return response;
  }

  async function read<T>(path: string, schema: z.ZodType<T>, body?: Mutation) {
    const response = await request(path, body);

    if (response.status !== (body ? 201 : 200)) throw new Error("Unconfirmed GitHub operation");

    return schema.parse(await response.json());
  }

  async function target() {
    const repo = await read("", repository);

    if (repo.full_name !== name || String(repo.id) !== event.repositoryId)
      throw new Error("Repository differs");

    return repo;
  }

  const repo = await target();
  const base = repo.default_branch;

  async function head() {
    const result = await read(`/git/ref/heads/${base}`, ref);

    if (result.ref !== `refs/heads/${base}`) throw new Error("Base ref differs");

    return result.object.sha;
  }

  function matches(pr: z.infer<typeof pull>) {
    return (
      pr.head.repo?.id === repo.id &&
      pr.base.repo?.id === repo.id &&
      pr.user?.login.toLowerCase() === config.GITHUB_LOGIN.toLowerCase() &&
      pr.base.ref === base &&
      pr.head.ref === branch &&
      pr.body?.endsWith(marker)
    );
  }

  function url(number: number) {
    return `https://github.com/${name}/pull/${number}`;
  }

  async function related() {
    const query = new URLSearchParams({
      state: "all",
      head: `${owner}:${branch}`,
      per_page: "100",
    });

    return read(`/pulls?${query}`, z.array(pull));
  }

  async function existing(): Promise<Outcome | null> {
    const previous = await related();

    if (previous.length) {
      const pr = previous[0]!;

      return previous.length === 1 && matches(pr)
        ? { state: "existing", url: url(pr.number) }
        : { state: "needs-review" };
    }

    for (let page = 1; page <= 5; page++) {
      const prs = await read(`/pulls?state=open&per_page=100&page=${page}`, z.array(pull));

      const prior = prs.find(
        (pr) => pr.head.repo?.id === repo.id && pr.head.ref.startsWith(prefix),
      );

      if (prior) return { state: "needs-review" };

      if (prs.length < 100) break;

      if (page === 5) throw new Error("Could not check open fixes");
    }

    const occupied = await request(`/git/ref/heads/${branch}`);

    if (occupied.status === 200) return { state: "unknown" };

    if (occupied.status !== 404) throw new Error("Could not check branch");

    return null;
  }

  async function checkout(): Promise<Project | null> {
    const baseSha = await head();
    const parent = await read(`/git/commits/${baseSha}`, commit);

    if (parent.sha !== baseSha) throw new Error("Base commit differs");
    const fileset = await read(`/git/trees/${parent.tree.sha}?recursive=1`, tree);

    if (fileset.truncated || fileset.sha !== parent.tree.sha) return null;
    const regression = `test/beachside-${key.slice(0, 12)}.test.mjs`;

    const blobs = fileset.tree.filter(
      (item) => item.type !== "tree" && /^(src\/|test\/|package\.json$)/.test(item.path),
    );

    const tests = blobs
      .map((file) => file.path)
      .filter((file) => file.startsWith("test/") && /\.test\.m?js$/.test(file));

    if (!tests.length || blobs.length > 24 || blobs.some((file) => file.path === regression))
      return null;

    const files: Record<string, string> = {};
    let size = 0;

    for (const file of blobs) {
      if (
        file.type !== "blob" ||
        file.mode !== "100644" ||
        file.size === undefined ||
        !/^(?:package\.json|(?:src|test)\/(?:[\w-]+\/)*[\w.-]+\.m?js)$/.test(file.path)
      )
        return null;
      size += file.size;

      if (size > 96 * 1024) return null;

      const data = await read(
        `/git/blobs/${file.sha}`,
        object.extend({ encoding: z.literal("base64"), content: z.string() }),
      );

      const bytes = Buffer.from(data.content, "base64");

      const digest = createHash("sha1")
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex");

      if (data.sha !== file.sha || digest !== file.sha || bytes.length !== file.size)
        throw new Error("Blob mismatch");
      files[file.path] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    }

    return { base: baseSha, tree: fileset.sha, files, tests, regression };
  }

  async function publish(
    project: Project,
    change: Record<string, string>,
    beforePublish: () => void,
  ): Promise<Outcome> {
    const previous = await existing();

    if (previous) return previous;

    if ((await target()).default_branch !== base || (await head()) !== project.base)
      return { state: "needs-review" };

    beforePublish();

    const next = await read("/git/trees", object, {
      base_tree: project.tree,
      tree: Object.entries(change).map(([path, content]) => ({
        path,
        mode: "100644",
        type: "blob",
        content,
      })),
    });

    const title = `Fix Sentry issue ${event.issue}`;

    const result = await read("/git/commits", commit, {
      message: title,
      tree: next.sha,
      parents: [project.base],
    });

    if (
      result.tree.sha !== next.sha ||
      result.parents.length !== 1 ||
      result.parents[0]?.sha !== project.base
    )
      throw new Error("Commit differs");

    const reference = `refs/heads/${branch}`;
    const created = await read("/git/refs", ref, { ref: reference, sha: result.sha });

    if (created.ref !== reference || created.object.sha !== result.sha)
      throw new Error("Branch differs");

    const posted = await read("/pulls", z.object({ number: z.int().positive() }), {
      title,
      head: branch,
      base,
      draft: true,
      body: `Regression test failed on ${project.base}. The new test and ${project.tests.length} existing test files passed on the proposed change. Review the reproduction, patch and coverage before merging.\n\n${marker}`,
    }).catch(() => null);

    const found = await related();
    const pr = found[0];

    if (
      found.length !== 1 ||
      !pr ||
      !matches(pr) ||
      pr.head.sha !== result.sha ||
      pr.base.sha !== project.base ||
      !pr.draft ||
      pr.state !== "open" ||
      (posted && pr.number !== posted.number)
    )
      return { state: "unknown" };

    return { state: "verified", url: url(pr.number) };
  }

  return { existing, checkout, publish };
}
