import { z } from "zod";
import { branch, GitHub, owner, ref, settings, sha, UnknownWrite } from "./github";
import type { Transport } from "./github";
import { candidates, remove } from "./prune";

const head = "beachside/code-gardener";
const marker = "<!-- beachside:code-gardener:v1 -->";
const login = "github-actions[bot]";

const pull = z.object({
  number: z.int().positive(),
  user: owner,
  state: z.string(),
  draft: z.boolean(),
  body: z.string().nullable(),
  base: branch,
  head: branch,
});

async function existing(github: GitHub) {
  const [account] = github.name.split("/");
  const query = new URLSearchParams({ state: "open", head: `${account}:${head}`, per_page: "100" });
  const pulls = await github.get(`/pulls?${query}`, z.array(pull));

  if (pulls.length === 0) return;
  const [pr] = pulls;
  const lines = pr.body?.split(/\r?\n/) ?? [];
  const end = lines.indexOf(marker);

  if (
    pulls.length !== 1 ||
    pr.head.repo?.id !== github.id ||
    pr.base.repo?.id !== github.id ||
    pr.head.ref !== head ||
    pr.base.ref !== github.base ||
    pr.user.login !== login ||
    end < 0 ||
    end !== lines.lastIndexOf(marker) ||
    pr.state !== "open"
  )
    throw new Error("Inspect the cleanup branch before continuing");

  // Repository apps may append a footer after the exact generated proposal.
  return { ...pr, body: lines.slice(0, end + 1).join("\n") };
}

function merged(github: GitHub) {
  const checks = new Map<number, boolean>();

  return async (pr: number) => {
    if (checks.has(pr)) return checks.get(pr) === true;

    if (checks.size >= 4) return false;

    const result = await github.reference(
      `/pulls/${pr}`,
      z.object({
        number: z.literal(pr),
        merged: z.boolean(),
        base: branch,
        merge_commit_sha: sha.nullable(),
      }),
    );

    let found = false;

    if (
      result?.merged &&
      result.base.repo?.id === github.id &&
      result.base.ref === github.base &&
      result.merge_commit_sha
    ) {
      const compare = await github.reference(
        `/compare/${result.merge_commit_sha}...${github.sha}?per_page=1`,
        z.object({ merge_base_commit: z.object({ sha }) }),
      );

      found = compare?.merge_base_commit.sha === result.merge_commit_sha;
    }

    checks.set(pr, found);

    return found;
  };
}

async function propose(github: GitHub, day: number) {
  const tree = await github.files();
  const changes = [];
  const reasons: string[] = [];
  const verified = merged(github);
  const files = tree.files.sort((a, b) => a.path.localeCompare(b.path, "en"));

  for (let i = 0; i < Math.min(24, files.length); i++) {
    const file = files[(day * 24 + i) % files.length];
    const source = await github.blob(file.sha);

    if (source === undefined) continue;
    const edits = (await candidates(file.path, source, verified)).slice(0, 5 - reasons.length);

    if (!edits.length) continue;
    const content = remove(source, edits);

    if (content === undefined) continue;
    const link = `${github.web}/blob/${github.sha}/${file.path}`;

    for (const { line, evidence } of edits) {
      const why =
        "retained" in evidence
          ? `The active [test on line ${evidence.retained}](${link}#L${evidence.retained}) keeps the identical assertion callback.`
          : `The cleanup comment expired when [PR ${evidence.merged}](${github.web}/pull/${evidence.merged}) merged into this branch. No executable code changes.`;

      reasons.push(`- [${file.path} at line ${line}](${link}#L${line}) — ${why}`);
    }

    changes.push({ path: file.path, mode: "100644", type: "blob", content });

    if (changes.length === 3 || reasons.length === 5) break;
  }

  return { tree: { base_tree: tree.base, tree: changes }, reasons };
}

async function publish(github: GitHub, plan: Awaited<ReturnType<typeof propose>>) {
  const body = [
    "## Cleanup candidates",
    "",
    ...plan.reasons,
    "",
    "Static inspection only. Run the project checks and verify the remaining coverage before merging.",
    "",
    marker,
  ].join("\n");

  const created = await github.write("/git/trees", plan.tree, z.object({ sha }));

  const commit = await github.write(
    "/git/commits",
    {
      message: "chore: remove verified cleanup candidates",
      tree: created.sha,
      parents: [github.sha],
    },
    z.object({ sha, tree: z.object({ sha }), parents: z.array(z.object({ sha })) }),
  );

  if (
    commit.tree.sha !== created.sha ||
    commit.parents.length !== 1 ||
    commit.parents[0].sha !== github.sha
  )
    throw new UnknownWrite();

  if (!(await github.current())) return { status: "superseded" };
  const reference = `refs/heads/${head}`;
  const branch = await github.write("/git/refs", { ref: reference, sha: commit.sha }, ref);

  if (branch.ref !== reference || branch.object.sha !== commit.sha) throw new UnknownWrite();
  const title = "chore: remove verified cleanup candidates";

  const posted = await github
    .write(
      "/pulls",
      { head, base: github.base, title, body, draft: true },
      z.object({ number: z.int().positive() }),
    )
    .catch((error) => {
      if (error instanceof UnknownWrite) return null;
      throw error;
    });

  const pr = await existing(github).catch(() => undefined);

  if (
    !pr ||
    !pr.draft ||
    pr.head.sha !== commit.sha ||
    pr.base.sha !== github.sha ||
    pr.body !== body ||
    (posted && pr.number !== posted.number)
  )
    throw new UnknownWrite();

  return { status: "verified", sha: commit.sha, url: `${github.web}/pull/${pr.number}` };
}

const config = settings.extend({ GITHUB_EVENT_NAME: z.enum(["schedule", "workflow_dispatch"]) });

export async function garden(
  env: NodeJS.ProcessEnv,
  transport?: Transport,
  day = Math.floor(Date.now() / 86_400_000),
) {
  const github = await GitHub.open(config.parse(env), transport);
  const prior = await existing(github);

  if (prior) return { status: "existing", url: `${github.web}/pull/${prior.number}` };

  if (!(await github.current())) return { status: "superseded" };
  const refs = await github.get(`/git/matching-refs/heads/${head}`, z.array(ref));

  if (refs.some((item) => item.ref === `refs/heads/${head}`))
    throw new Error("Inspect the existing cleanup branch");
  const plan = await propose(github, day);

  if (!plan.reasons.length) return { status: "quiet" };

  if (!(await github.current())) return { status: "superseded" };

  return publish(github, plan);
}

if (import.meta.main) {
  try {
    const result = await garden(process.env);

    if (result.status === "verified") console.log("verified");
    else if (result.status === "existing") console.log("existing");
    else if (result.status === "superseded") console.log("superseded");
    else console.log("quiet");
  } catch {
    console.error(
      "Cleanup not confirmed. Inspect the beachside/code-gardener branch and open pull requests before rerunning.",
    );
    process.exitCode = 1;
  }
}
