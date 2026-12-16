import { createHash } from "node:crypto";
import { test, expect } from "bun:test";
import { z } from "zod";
import { diagnostic, triage } from "./triage";
import { GitHub, settings } from "./github";
import { ticket } from "./research";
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
    referenceStatus?: number;
    patchId?: number;
  } = {},
) {
  const comments: Comment[] = [];
  const writes: string[] = [];
  let scans = 0;
  let reads = 0;
  const issue = structuredClone(current);
  const inspected: string[] = [];

  if (options.alternative) issue.labels = [{ name: "investigate" }];

  const transport: Transport = async (url, init) => {
    const path = url.pathname.slice("/repos/acme/web".length);
    const optionalReference = /^\/issues\/\d+$/.test(path) && path !== "/issues/17";

    if (optionalReference) inspected.push(path);

    if (!url.href.startsWith(root) || init.redirect !== (optionalReference ? "manual" : "error"))
      throw new Error("Unexpected request origin or redirect policy");

    if (init.method === "POST" || init.method === "PATCH") {
      writes.push(`${init.method} ${path}`);
      const payload: unknown = JSON.parse(String(init.body));
      const { body } = z.strictObject({ body: z.string() }).parse(payload);
      const created = { ...human, id: 77, user: actor, body };

      if (!options.noWrite) {
        if (init.method === "PATCH") {
          const index = comments.findIndex((item) => item.id === 77);

          if (index < 0 || path !== "/issues/comments/77") throw new Error("Unexpected patch");
          comments[index] = { ...created, id: options.patchId ?? created.id };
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
        { ...current, number: 8, repository_url: "https://api.github.com/repos/other/web" },
        { ...current, number: 21, repository_url: "https://api.github.com/repos/other/web" },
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
          body: "#1 #2 #3 #4 #5 https://github.com/acme/web/issues/17#comment",
          state: "closed",
          pull_request: { merged_at: "2026-12-01T00:00:00Z" },
        },
      ]);
    }

    if (path === "/pulls/20/files")
      return Response.json(
        Array.from({ length: 100 }, (_, index) => ({ filename: "other/" + index })),
      );

    if (path === "/pulls/18/files")
      return Response.json([
        { filename: "src/session.ts", patch: "PRIVATE_CODE" },
        { filename: "foreign-path" },
      ]);

    if (path === "/issues/8" && options.referenceStatus) {
      return new Response(null, {
        status: options.referenceStatus,
        headers: { location: "https://elsewhere.test/issues/8" },
      });
    }

    if (path === "/issues/8")
      return Response.json({
        ...current,
        number: 8,
        title: "Earlier authorization fix",
        state: "closed",
      });

    if (optionalReference) return new Response(null, { status: 404 });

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
    inspected,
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
    "/issues/8) (closed)",
    "/pull/18) (open)",
    "/pull/20) (closed, merged)",
    "first 100 changed files",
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
    "/issues/21",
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
  expect(await triage({ ...env, ISSUE_TRIAGER_LABEL: " research " }, event, reject)).toEqual({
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
  expect(await api.run().catch(diagnostic)).toContain("edited or duplicate");
  expect(api.writes).toHaveLength(1);
});

test("skip unavailable local references without hiding operational errors", async () => {
  for (const status of [301, 404, 410]) {
    const api = fixture({ referenceStatus: status });
    expect((await api.run()).status).toBe("verified");
    expect(api.comments[0].body).not.toContain("/issues/8");
    expect(api.comments[0].body).toContain("/pull/20");
  }

  for (const [status, message] of [
    [403, "permissions"],
    [429, "rate limited"],
    [503, "not confirmed"],
  ] as const) {
    const api = fixture({ referenceStatus: status });
    const result = await api.run().catch(diagnostic);
    expect(result).toContain(message);
    expect(api.writes).toEqual([]);
  }

  expect(diagnostic(new Error("private upstream details"))).not.toContain("private");
});

test("verify and edit comment 500, stopping before an incomplete scan or a 501st comment", async () => {
  const api = fixture({ lost: true });
  const previous = Array.from({ length: 499 }, (_, i) => ({ ...human, id: i + 1000 }));
  api.comments.push(...previous);
  expect((await api.run()).status).toBe("verified");
  expect((await api.run()).status).toBe("existing");
  api.issue.title = "Updated report";
  expect((await api.run()).status).toBe("verified");
  expect(api.comments).toHaveLength(500);
  api.comments.push(human);
  expect(await api.run().catch(diagnostic)).toContain("scan limit");
  expect(api.writes).toEqual(["POST /issues/17/comments", "PATCH /issues/comments/77"]);
  const full = fixture();
  full.comments.push(...previous, human);
  expect(await full.run().catch(diagnostic)).toContain("scan limit");
  expect(full.writes).toEqual([]);
});

test("a lost PATCH response needs both the original comment ID and the updated body", async () => {
  for (const mutation of [{ noWrite: true }, { patchId: 888 }]) {
    const options = { lost: false, noWrite: false, patchId: 77 };
    const api = fixture(options);
    await api.run();
    api.issue.title = "Changed after initial publication";
    Object.assign(options, mutation, { lost: true });
    expect(await api.run().catch(diagnostic)).toContain("not confirmed");
    expect(api.writes).toEqual(["POST /issues/17/comments", "PATCH /issues/comments/77"]);
  }
});

test("an uncertain write needs inspection, never a blind second attempt", async () => {
  for (const options of [{ lost: true, noWrite: true }, { staleRead: true }]) {
    const api = fixture(options);
    await expect(api.run()).rejects.toThrow();
    expect(api.writes).toEqual(["POST /issues/17/comments"]);
  }
});

test("only five distinct report references can make additional requests", async () => {
  const api = fixture();
  api.issue.body = "#17 #100 #100 #101 #102 #103 #104 #105 https://github.com/acme/web/pull/106";
  await api.run();
  expect(api.inspected).toEqual([
    "/issues/100",
    "/issues/101",
    "/issues/102",
    "/issues/103",
    "/issues/104",
  ]);
});

test("GitHub refusals preserve status and distinguish reads from writes", async () => {
  const github = await GitHub.open(settings.parse(env), async (url, init) => {
    if (url.href === root) return Response.json({ ...repo, default_branch: "main" });

    return new Response("private details", { status: init.method === "POST" ? 403 : 429 });
  });

  await expect(github.get("/issues/17", ticket)).rejects.toMatchObject({
    status: 429,
    message: "GitHub read failed (429)",
  });
  await expect(
    github.write("/issues/17/comments", { body: "fixture" }, ticket),
  ).rejects.toMatchObject({ status: 403, message: "GitHub write failed (403)" });
});
