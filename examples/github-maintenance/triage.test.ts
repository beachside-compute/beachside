import { createHash } from "node:crypto";
import { test, expect } from "bun:test";
import { z } from "zod";
import { triage } from "./triage";
import type { Transport } from "./github";

const sha = "a".repeat(40);
const tree = "b".repeat(40);
const repo = { id: 14, full_name: "acme/web" };
const root = "https://api.github.com/repos/acme/web";

const event = {
  action: "labeled",
  label: { name: "Research" },
  repository: repo,
  issue: { id: 8801, number: 17 },
};

const env = {
  GITHUB_EVENT_NAME: "issues",
  GITHUB_REF: "refs/heads/main",
  GITHUB_SHA: sha,
  GITHUB_REPOSITORY: "acme/web",
  GITHUB_REPOSITORY_ID: "14",
  GITHUB_TOKEN: "fixture",
};

const source = "export function refreshSession() {\n  return refreshToken();\n}\n";

const spec =
  'import {refreshSession} from "./session";\ntest("refresh session",()=> refreshSession());';

function entry(path: string, text: string) {
  const bytes = Buffer.from(text);

  return {
    path,
    type: "blob",
    mode: "100644",
    size: bytes.length,
    sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
  };
}

const file = entry("src/session.ts", source);
const hook = "export async function verifyWebhook(\n signature: string\n){return true}";
const hookFile = entry("apps/web/worker/github/app.ts", hook);
const testFile = entry("tests/session.test.ts", spec);

const current = {
  ...event.issue,
  repository_url: root,
  state: "open",
  locked: false,
  labels: [event.label],
  title: "Refresh session failures",
  body: "See src/session.ts, #8 and #999. Expected HTTP 200. Actual HTTP 401.\n@pwn <script> PRIVATE_TEXT $(do-not-execute) https://elsewhere.test/issue/3",
};

const human = {
  id: 91,
  issue_url: root + "/issues/17",
  user: { type: "User", login: "riley" },
  body: "hello",
};

const actor = { type: "Bot", login: "github-actions[bot]" };

type Comment = typeof human;

function fixture(
  options: {
    lost?: boolean;
    noWrite?: boolean;
    changed?: boolean;
    unlabel?: boolean;
    moved?: boolean;
    alternative?: boolean;
    staleRead?: boolean;
    foreign?: boolean;
  } = {},
) {
  const comments: Comment[] = [];
  const writes: string[] = [];
  let scans = 0;
  let reads = 0;
  const issue = structuredClone(current);

  if (options.alternative) issue.labels = [{ name: "investigate" }];

  const transport: Transport = async (url, init) => {
    if (!url.href.startsWith(root) || init.redirect !== "error")
      throw new Error("Unexpected request origin");
    const path = url.pathname.slice("/repos/acme/web".length);

    if (init.method === "POST" || init.method === "PATCH") {
      writes.push(`${init.method} ${path}`);
      const payload: unknown = JSON.parse(String(init.body));
      const { body } = z.strictObject({ body: z.string() }).parse(payload);
      const created = { ...human, id: 77, user: actor, body };

      if (!options.noWrite) {
        if (init.method === "PATCH") {
          const index = comments.findIndex((item) => item.id === 77);

          if (index < 0 || path !== "/issues/comments/77") throw new Error("Unexpected patch");
          comments[index] = created;
        } else if (path === "/issues/17/comments") comments.push(created);
      }

      if (options.lost) throw new Error("Lost response including a private token");

      return Response.json(created, { status: init.method === "POST" ? 201 : 200 });
    }

    if (!path) return Response.json({ ...repo, default_branch: "main" });

    if (path === "/git/ref/heads/main")
      return Response.json({
        ref: "refs/heads/main",
        object: { type: "commit", sha: options.moved && reads > 1 ? tree : sha },
      });

    if (path === "/issues/17") {
      reads++;

      if (reads > 1 && options.unlabel) issue.labels = [];

      if (reads > 1 && options.changed) issue.title = "changed";

      return Response.json({
        ...issue,
        repository_url: options.foreign ? "https://foreign.test" : root,
      });
    }

    if (path === "/issues/17/comments") {
      const page = Number(url.searchParams.get("page"));

      if (options.staleRead && writes.length) return Response.json([]);

      return Response.json(comments.slice((page - 1) * 100, page * 100));
    }

    if (path === "/issues") {
      scans++;

      return Response.json([
        current,
        {
          ...current,
          number: 18,
          title: "Refresh session in background",
          pull_request: { merged_at: null },
        },
        { ...current, number: 19, title: "Unrelated gardening" },
        {
          ...current,
          number: 20,
          title: "Implementation",
          body: "https://github.com/acme/web/issues/17#comment",
          pull_request: { merged_at: null },
        },
      ]);
    }

    if (path === "/pulls/20/files") return Response.json([]);

    if (path === "/pulls/18/files")
      return Response.json([
        { filename: "src/session.ts", patch: "PRIVATE_CODE" },
        { filename: "foreign-path" },
      ]);

    if (path === "/issues/8")
      return Response.json({
        ...current,
        number: 8,
        title: "Earlier authorization fix",
        state: "closed",
      });

    if (path === "/issues/999") return new Response(null, { status: 404 });

    if (path === "/git/commits/" + sha) return Response.json({ sha, tree: { sha: tree } });

    if (path === "/git/trees/" + tree)
      return Response.json({ sha: tree, truncated: false, tree: [file, testFile, hookFile] });

    for (const [item, content] of [
      [file, source],
      [testFile, spec],
      [hookFile, hook],
    ] as const) {
      if (path === "/git/blobs/" + item.sha)
        return Response.json({
          sha: item.sha,
          encoding: "base64",
          content: Buffer.from(content).toString("base64"),
        });
    }

    throw new Error("Unexpected read");
  };

  return {
    issue,
    comments,
    writes,
    scans: () => scans,
    transport,
    run: () => triage(env, event, transport),
  };
}

test("read back exactly one research comment with code, relevant tickets and an unexecuted reproduction plan", async () => {
  const api = fixture({ lost: true });
  const result = await api.run();
  expect(result).toEqual({
    status: "verified",
    url: "https://github.com/acme/web/issues/17#issuecomment-77",
  });
  const comment = api.comments[0].body;

  for (const evidence of [
    "/issues/8",
    "/pull/18",
    "Its diff touches `src/session.ts`",
    `/blob/${sha}/src/session.ts#L1`,
    "tests/session.test.ts",
    "HTTP 200",
    "HTTP 401",
    "Reproduction plan",
    "Exercise the `refreshSession` function",
    "Open questions",
    "Proposed acceptance criteria",
    "No code ran",
  ])
    expect(comment).toContain(evidence);

  for (const raw of [
    "@pwn",
    "<script>",
    "PRIVATE_TEXT",
    "PRIVATE_CODE",
    "foreign-path",
    "$(do-not-execute)",
    "elsewhere.test",
    "/issues/19",
    "/issues/999",
  ])
    expect(comment).not.toContain(raw);
  expect((await api.run()).status).toBe("existing");
  expect(api.scans()).toBe(1);
  expect(api.writes).toEqual(["POST /issues/17/comments"]);
  api.issue.body = "Expected HTTP 204. Actual HTTP 401.";
  expect(await api.run()).toEqual(result);
  expect(api.comments).toHaveLength(1);
  expect(api.comments[0].body).toContain("HTTP 204");
  expect(api.writes).toEqual(["POST /issues/17/comments", "PATCH /issues/comments/77"]);
});

test("distinguish HTTP status evidence from counts and keep sparse reports inconclusive", async () => {
  const api = fixture();
  api.issue.title = "Badge alignment";
  api.issue.body = "Expected 200 pixels. Actual 401 pixels. other/repo#8";
  await api.run();
  const body = api.comments[0].body;
  expect(body).toContain("No strong code match");
  expect(body).toContain("What observable result");
  expect(body).not.toContain("HTTP");
  expect(body).not.toContain("/issues/8");
  expect(body).not.toContain("refreshSession");
});

test("prefer abbreviated paths and grouped filenames in a long report, and find PR backlinks", async () => {
  const api = fixture();
  api.issue.title = "Recover a missed event";
  api.issue.body =
    "Inspect src/{helper,session}.ts and worker/github/app.ts for a signature check.";
  await api.run();
  const body = api.comments[0].body;
  expect(body).toContain("apps/web/worker/github/app.ts#L2");
  expect(body).toContain("src/session.ts#L1");
  expect(body).toContain("/pull/20");
  expect(body).toContain("links to this issue");
});

test("only the chosen label on issues can trigger a read or write", async () => {
  let reads = 0;

  const reject: Transport = async () => {
    reads++;
    throw new Error("unneeded");
  };

  for (const payload of [
    { ...event, label: { name: "bug" } },
    { ...event, action: "unlabeled" },
    { ...event, issue: { ...event.issue, pull_request: {} } },
  ]) {
    expect(await triage(env, payload, reject)).toEqual({ status: "ignored" });
  }

  expect(await triage({ ...env, GITHUB_EVENT_NAME: "issue_comment" }, event, reject)).toEqual({
    status: "ignored",
  });
  await expect(triage({ ...env, GITHUB_REPOSITORY_ID: "15" }, event, reject)).rejects.toThrow();
  expect(reads).toBe(0);
  const alternative = fixture({ alternative: true });
  expect(
    (
      await triage(
        { ...env, ISSUE_TRIAGER_LABEL: "Investigate" },
        { ...event, label: { name: "investigate" } },
        alternative.transport,
      )
    ).status,
  ).toBe("verified");
});

test("stop if the issue, label, default branch or scope changed before publication", async () => {
  for (const options of [{ unlabel: true }, { changed: true }, { moved: true }]) {
    const api = fixture(options);
    expect((await api.run()).status).toBe("superseded");
    expect(api.writes).toHaveLength(0);
  }

  const foreign = fixture({ foreign: true });
  await expect(foreign.run()).rejects.toThrow();
  expect(foreign.writes).toHaveLength(0);
});

test("leave human copies alone, scan past page one, and preserve manually edited drafts", async () => {
  const api = fixture();
  await api.run();
  const bot = api.comments[0];
  api.comments.unshift(
    ...Array.from({ length: 100 }, (_, i) => ({ ...human, id: 100 + i, body: bot.body })),
  );
  expect((await api.run()).status).toBe("existing");
  api.issue.title = "A revised report";
  api.comments.push({ ...bot, id: 801, user: actor });
  await expect(api.run()).rejects.toThrow();
  api.comments.pop();
  bot.body += "\nA maintainer's update";
  await expect(api.run()).rejects.toThrow();
  expect(api.writes).toHaveLength(1);
});

test("an uncertain write needs inspection, never a blind second attempt", async () => {
  for (const options of [{ lost: true, noWrite: true }, { staleRead: true }]) {
    const api = fixture(options);
    await expect(api.run()).rejects.toThrow();
    expect(api.writes).toEqual(["POST /issues/17/comments"]);
  }
});
