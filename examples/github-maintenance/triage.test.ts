import { createHash } from "node:crypto";
import { test, expect } from "bun:test";
import { GitHub, settings } from "./github";
import { investigate, ticket } from "./research";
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

function fixture() {
  const issue = structuredClone(current);

  const transport: Transport = async (url, init) => {
    const path = url.pathname.slice("/repos/acme/web".length);
    const optionalReference = path === "/issues/8" || path === "/issues/999";

    if (!url.href.startsWith(root) || init.redirect !== (optionalReference ? "manual" : "error"))
      throw new Error("Unexpected request origin or redirect policy");

    if (init.method && init.method !== "GET") throw new Error("Unexpected write");

    if (!path) return Response.json({ ...repo, default_branch: "main" });

    if (path === "/issues") {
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
          body: "#1 #2 #3 #4 #5 https://github.com/acme/web/issues/17#comment",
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
    run: async () =>
      investigate(await GitHub.open(settings.parse(env), transport), ticket.parse(issue)),
  };
}

test("ground the report in source and related work without quoting untrusted content", async () => {
  const comment = await fixture().run();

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
});

test("distinguish HTTP status evidence from counts and keep sparse reports inconclusive", async () => {
  const api = fixture();
  api.issue.title = "Badge alignment";
  api.issue.body = "Expected 200 pixels. Actual 401 pixels. other/repo#8";
  const body = await api.run();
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
  const body = await api.run();
  expect(body).toContain("apps/web/worker/github/app.ts#L2");
  expect(body).toContain("src/session.ts#L1");
  expect(body).toContain("/pull/20");
  expect(body).toContain("links to this issue");
});
